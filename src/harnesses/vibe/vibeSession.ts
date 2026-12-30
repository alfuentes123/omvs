import type {
	HarnessAction,
	HarnessNotice,
	HarnessUiState,
	HarnessUiStatus,
} from '../../protocol';
import type {
	HarnessCreateSessionOptions,
	HarnessDefinition,
	HarnessDisposable,
	HarnessSession,
} from '../types';
import {
	VibeAppServerClient,
	VibeRpcError,
	type VibeAppServerClientOptions,
} from './appServerClient';
import { applyJsonPatch } from './jsonPatch';
import { isInteractiveVibeInvocation, parseVibeArgs, type ParsedVibeArgs } from './vibeArgs';
import type {
	AccountReadResponse,
	AgentStatsSnapshot,
	CommandSummary,
	ConfigWriteResponse,
	JsonPatchOperation,
	PublicCallbackEntry,
	PublicHistoryEntry,
	PublicRetryState,
	PublicSession,
	PublicSessionState,
	PublicTurn,
	RuntimeMutationResponse,
	RuntimeReadResponse,
	RuntimeSnapshot,
	SessionListResponse,
	SessionLogSummary,
	WorkspaceTrustDetails,
	WorkspaceTrustStatusResponse,
} from './wireTypes';

const EMIT_COALESCE_MS = 32;
const COMPACT_TIMEOUT_MS = 120_000;

export interface VibeSessionOptions extends HarnessCreateSessionOptions {
	readonly createClient?: (options: VibeAppServerClientOptions) => VibeAppServerClient;
}

interface SessionOpenResponse {
	state: PublicSessionState;
}

interface TurnStartResponse {
	turn: PublicTurn;
}

interface SessionHandoffResponse {
	state: PublicSessionState;
	sessionLog?: SessionLogSummary;
}

interface CommandsListResponse {
	commands: CommandSummary[];
}

export class VibeSession implements HarnessSession {
	public readonly id = 'vibe' as const;

	private readonly parsedArgs: ParsedVibeArgs;
	private readonly listeners = new Set<(state: HarnessUiState) => void>();
	private client: VibeAppServerClient | undefined;
	private clientUnsubscribers: Array<() => void> = [];

	private status: HarnessUiStatus = 'connecting';
	private sessionState: PublicSessionState | undefined;
	private sessionId: string | undefined;
	private runtime: RuntimeSnapshot | undefined;
	private sessionLog: SessionLogSummary | undefined;
	private commands: CommandSummary[] = [];
	private statsOverride: AgentStatsSnapshot | undefined;
	private contextWindowOverride: number | undefined;
	private activeCallbacks: PublicCallbackEntry[] = [];
	private retrying: PublicRetryState | undefined;
	private activeTurnId: string | undefined;
	private isRunning = false;
	private canRetry = false;
	private lastTurnError: string | undefined;
	private notices: HarnessNotice[] = [];
	private noticeSeq = 0;
	private trustDetails: WorkspaceTrustDetails | undefined;
	private sessionList: PublicSession[] | undefined;
	private errorMessage: string | undefined;

	private emitTimer: ReturnType<typeof setTimeout> | undefined;
	private resyncTimer: ReturnType<typeof setTimeout> | undefined;
	private disposed = false;

	constructor(private readonly options: VibeSessionOptions) {
		this.parsedArgs = parseVibeArgs(options.args, options.cwd);
	}

	public onStateChange(listener: (state: HarnessUiState) => void): HarnessDisposable {
		this.listeners.add(listener);
		listener(this.buildUiState());
		return {
			dispose: () => {
				this.listeners.delete(listener);
			},
		};
	}

	public async start(): Promise<void> {
		await this.connectAndOpen({
			mode: this.parsedArgs.mode,
			resumeSessionId: this.parsedArgs.resumeSessionId,
			includeInitialPrompt: true,
		});
	}

	public async handleAction(action: HarnessAction): Promise<void> {
		if (this.disposed) {
			return;
		}

		switch (action.type) {
			case 'sendPrompt': {
				await this.handleSendPrompt(action.text);
				return;
			}
			case 'interruptTurn': {
				await this.handleInterruptTurn();
				return;
			}
			case 'retryTurn': {
				await this.handleRetryTurn();
				return;
			}
			case 'setModel': {
				await this.handleSetModel(action.modelAlias, action.reasoningEffort, action.sessionOnly);
				return;
			}
			case 'setApprovalPolicy': {
				await this.handleSetApprovalPolicy(action.policyName);
				return;
			}
			case 'setAgent': {
				await this.handleSetAgent(action.agentName);
				return;
			}
			case 'answerApproval': {
				await this.handleAnswerApproval(action);
				return;
			}
			case 'answerQuestion': {
				await this.handleAnswerQuestion(action);
				return;
			}
			case 'listSessions': {
				await this.handleListSessions();
				return;
			}
			case 'resumeSession': {
				await this.connectAndOpen({
					mode: 'resume',
					resumeSessionId: action.sessionId,
					includeInitialPrompt: false,
				});
				return;
			}
			case 'newSession': {
				await this.connectAndOpen({
					mode: 'new',
					includeInitialPrompt: false,
				});
				return;
			}
			case 'compactSession': {
				await this.handleCompactSession(action.extraInstructions ?? '');
				return;
			}
			case 'clearHistory': {
				await this.handleClearHistory();
				return;
			}
			case 'reloadConfig': {
				await this.handleReloadConfig();
				return;
			}
			case 'resolveTrust': {
				await this.handleResolveTrust(action.decision);
				return;
			}
			case 'dismissNotice': {
				this.notices = this.notices.filter((n) => n.id !== action.id);
				this.flushEmit();
				return;
			}
			case 'retryConnect': {
				await this.connectAndOpen({
					mode: this.parsedArgs.mode,
					resumeSessionId: this.parsedArgs.resumeSessionId,
					includeInitialPrompt: !this.sessionId,
				});
				return;
			}
		}
	}

	public async dispose(): Promise<void> {
		if (this.disposed) {
			return;
		}
		this.disposed = true;
		this.clearTimers();
		await this.teardownClient();
		this.listeners.clear();
	}

	private async connectAndOpen(openRequest: {
		mode: ParsedVibeArgs['mode'];
		resumeSessionId?: string;
		includeInitialPrompt: boolean;
	}): Promise<void> {
		await this.teardownClient();
		if (this.disposed) {
			return;
		}

		this.status = 'connecting';
		this.errorMessage = undefined;
		this.trustDetails = undefined;
		this.sessionState = undefined;
		this.sessionId = undefined;
		this.activeCallbacks = [];
		this.retrying = undefined;
		this.activeTurnId = undefined;
		this.isRunning = false;
		this.canRetry = false;
		this.lastTurnError = undefined;
		this.flushEmit();

		const clientOptions: VibeAppServerClientOptions = {
			cwd: this.parsedArgs.cwd,
			executablePath: this.options.executablePath,
		};
		const client = this.options.createClient
			? this.options.createClient(clientOptions)
			: new VibeAppServerClient(clientOptions);
		this.client = client;

		// Register server-initiated callback handler BEFORE starting/resuming any session.
		client.setServerRequestHandler(async (_id, method, params) => {
			return this.handleServerRequest(method, params);
		});

		const offNotify = client.onNotification((method, params) => {
			this.handleNotification(method, params);
		});
		const offExit = client.onExit((code, signal) => {
			if (this.disposed || this.client !== client) {
				return;
			}
			const stderr = client.getStderrTail();
			const detail = stderr ? `\n${stderr}` : '';
			this.status = 'error';
			this.isRunning = false;
			this.activeTurnId = undefined;
			this.errorMessage = `Mistral Vibe backend exited unexpectedly (code=${String(code)}, signal=${String(signal)}).${detail}`;
			this.flushEmit();
		});
		this.clientUnsubscribers = [offNotify, offExit];

		try {
			await client.start();
			if (this.disposed || this.client !== client) {
				return;
			}

			await client.request('initialize', {
				clientInfo: {
					name: 'omvs',
					version: this.options.extensionVersion,
					title: 'OMVS',
					entrypoint: 'cli',
				},
				capabilities: {
					callbackKinds: ['approval', 'user_input'],
					turnSteered: true,
				},
			});

			client.notify('initialized', {});

			const trustResponse = await client.request<WorkspaceTrustStatusResponse>(
				'workspace/trust/status',
				{ cwd: this.parsedArgs.cwd }
			);

			if (
				trustResponse.status === 'untrusted' &&
				!this.parsedArgs.trustWorkspace &&
				trustResponse.details &&
				trustResponse.details.availableDecisions.length > 0
			) {
				this.trustDetails = trustResponse.details;
				this.status = 'needs_trust';
				this.pendingOpenAfterTrust = openRequest;
				this.flushEmit();
				return;
			}

			await this.openSessionAfterTrust(client, openRequest);
		} catch (err) {
			if (this.disposed || this.client !== client) {
				return;
			}
			this.status = 'error';
			this.errorMessage = this.formatStartupError(err, client);
			this.flushEmit();
		}
	}

	private pendingOpenAfterTrust:
		| {
				mode: ParsedVibeArgs['mode'];
				resumeSessionId?: string;
				includeInitialPrompt: boolean;
		  }
		| undefined;

	private async openSessionAfterTrust(
		client: VibeAppServerClient,
		openRequest: {
			mode: ParsedVibeArgs['mode'];
			resumeSessionId?: string;
			includeInitialPrompt: boolean;
		}
	): Promise<void> {
		if (openRequest.mode === 'pick') {
			const listResponse = await client.request<SessionListResponse>('session/list', {
				cwd: this.parsedArgs.cwd,
				limit: 30,
			});
			this.sessionList = listResponse.items ?? [];
			this.status = 'picking_session';
			this.flushEmit();
			return;
		}

		const agentConfig = this.buildAgentConfig();
		let openResponse: SessionOpenResponse;

		if (openRequest.mode === 'continue') {
			try {
				openResponse = await client.request<SessionOpenResponse>('session/continue', {
					agentConfig,
				});
			} catch (err) {
				if (err instanceof VibeRpcError && err.code === 'not_found') {
					openResponse = await this.startNewSession(
						client,
						agentConfig,
						openRequest.includeInitialPrompt
					);
				} else {
					throw err;
				}
			}
		} else if (openRequest.mode === 'resume' && openRequest.resumeSessionId) {
			openResponse = await client.request<SessionOpenResponse>('session/resume', {
				sessionId: openRequest.resumeSessionId,
				agentConfig,
			});
		} else {
			openResponse = await this.startNewSession(
				client,
				agentConfig,
				openRequest.includeInitialPrompt
			);
		}

		this.applySessionState(openResponse.state);

		const [runtimeResponse, commandsResponse] = await Promise.all([
			client.request<RuntimeReadResponse>('runtime/read', {
				sessionId: openResponse.state.session.id,
			}),
			client
				.request<CommandsListResponse>('commands/list', {})
				.catch(() => ({ commands: [] as CommandSummary[] })),
		]);

		this.runtime = runtimeResponse.runtime;
		this.sessionLog = runtimeResponse.sessionLog;
		this.commands = commandsResponse.commands ?? [];
		this.statsOverride = undefined;
		this.contextWindowOverride = undefined;
		this.status = 'ready';
		this.errorMessage = undefined;
		this.flushEmit();
	}

	private async startNewSession(
		client: VibeAppServerClient,
		agentConfig: Record<string, unknown>,
		includeInitialPrompt: boolean
	): Promise<SessionOpenResponse> {
		const params: Record<string, unknown> = { agentConfig };
		if (this.parsedArgs.model) {
			params.model = this.parsedArgs.model;
		}
		if (this.parsedArgs.reasoningEffort) {
			params.reasoningEffort = this.parsedArgs.reasoningEffort;
		}
		if (this.parsedArgs.sessionId && includeInitialPrompt) {
			params.sessionId = this.parsedArgs.sessionId;
		}
		if (includeInitialPrompt && this.parsedArgs.initialPrompt) {
			params.firstTurn = {
				message: [{ type: 'text', text: this.parsedArgs.initialPrompt }],
			};
		}
		return client.request<SessionOpenResponse>('session/start', params);
	}

	private buildAgentConfig(): Record<string, unknown> {
		const config: Record<string, unknown> = {
			cwd: this.parsedArgs.cwd,
		};
		if (this.parsedArgs.agent) {
			config.agent = this.parsedArgs.agent;
		}
		if (this.parsedArgs.approvalPolicy) {
			config.approvalPolicy = this.parsedArgs.approvalPolicy;
		}
		if (this.parsedArgs.autoApprove) {
			config.autoApprove = true;
		}
		if (this.parsedArgs.enabledTools.length > 0) {
			config.enabledTools = [...this.parsedArgs.enabledTools];
		}
		if (this.parsedArgs.disabledTools.length > 0) {
			config.disabledTools = [...this.parsedArgs.disabledTools];
		}
		if (this.parsedArgs.addDirs.length > 0) {
			config.accessRoots = [...this.parsedArgs.addDirs];
		}
		if (this.parsedArgs.trustWorkspace) {
			config.trustWorkspace = true;
		}
		if (this.parsedArgs.worktree) {
			config.worktree =
				this.parsedArgs.worktree.mode === 'auto'
					? { kind: 'auto' }
					: {
							kind: 'create',
							name: this.parsedArgs.worktree.name,
							branch: this.parsedArgs.worktree.name,
						};
		}
		return config;
	}

	private async handleServerRequest(method: string, params: unknown): Promise<unknown> {
		if (method === 'callback/call') {
			const payload = params as { callback?: PublicCallbackEntry } | undefined;
			const callback = payload?.callback;
			if (!callback || typeof callback.callbackId !== 'string') {
				throw new Error('Invalid callback/call payload.');
			}

			this.upsertActiveCallback(callback);
			this.flushEmit();

			// Step 1 immediate acknowledgment — never block on user decision!
			return {
				callbackId: callback.callbackId,
				accepted: true,
			};
		}

		throw new Error(`Unsupported server request "${method}".`);
	}

	private handleNotification(method: string, rawParams: unknown): void {
		if (this.disposed) {
			return;
		}
		const params = (rawParams ?? {}) as Record<string, unknown>;

		switch (method) {
			case 'session/snapshot': {
				const state = params.state as PublicSessionState | undefined;
				if (state) {
					this.applySessionState(state);
					this.flushEmit();
				}
				return;
			}
			case 'history/entryAdded': {
				const entry = params.entry as PublicHistoryEntry | undefined;
				if (!entry) {
					return;
				}
				this.upsertHistoryEntry(entry);
				if (entry.type === 'callback') {
					this.syncCallbackFromHistoryEntry(entry);
					this.flushEmit();
				} else {
					this.scheduleEmit();
				}
				return;
			}
			case 'history/entryUpdated': {
				const entryId = typeof params.entryId === 'string' ? params.entryId : undefined;
				const patch = Array.isArray(params.patch)
					? (params.patch as JsonPatchOperation[])
					: undefined;
				if (!entryId || !patch) {
					return;
				}
				const history = this.sessionState?.history;
				if (!history) {
					this.scheduleResync();
					return;
				}
				const index = history.findIndex((item) => item.id === entryId);
				if (index === -1) {
					this.scheduleResync();
					return;
				}
				const patched = applyJsonPatch(history[index], patch);
				history[index] = patched;
				if (patched.type === 'callback') {
					this.syncCallbackFromHistoryEntry(patched);
					this.flushEmit();
				} else {
					this.scheduleEmit();
				}
				return;
			}
			case 'session/updated': {
				const patch = Array.isArray(params.patch)
					? (params.patch as JsonPatchOperation[])
					: undefined;
				if (this.sessionState && patch) {
					this.sessionState.session = applyJsonPatch(this.sessionState.session, patch);
					this.deriveTurnStatusFromSession();
					this.scheduleEmit();
				}
				return;
			}
			case 'turn/started': {
				const turn = params.turn as PublicTurn | undefined;
				if (turn) {
					this.upsertTurn(turn);
					this.activeTurnId = turn.id;
					this.isRunning = true;
					this.retrying = undefined;
					this.lastTurnError = undefined;
					this.flushEmit();
				}
				return;
			}
			case 'turn/completed': {
				const turn = params.turn as PublicTurn | undefined;
				if (turn) {
					this.upsertTurn(turn);
					if (this.activeTurnId === turn.id) {
						this.activeTurnId = undefined;
					}
					this.isRunning = false;
					this.retrying = undefined;
					this.canRetry = Boolean(
						turn.retryable ||
							turn.status === 'interrupted' ||
							turn.status === 'failed'
					);
					this.lastTurnError = turn.error?.message;
					this.flushEmit();
				}
				return;
			}
			case 'turn/retrying': {
				const category = typeof params.category === 'string' ? params.category : 'unknown';
				const detail = typeof params.detail === 'string' ? params.detail : 'Retrying…';
				this.retrying = { category, detail };
				this.flushEmit();
				return;
			}
			case 'session/statsUpdated': {
				const stats = params.stats as AgentStatsSnapshot | undefined;
				const contextWindow =
					typeof params.contextWindow === 'number' ? params.contextWindow : undefined;
				if (stats) {
					this.statsOverride = stats;
				}
				if (contextWindow !== undefined) {
					this.contextWindowOverride = contextWindow;
				}
				this.scheduleEmit();
				return;
			}
			case 'runtime/updated': {
				const runtime = params.runtime as RuntimeSnapshot | undefined;
				if (runtime) {
					this.runtime = runtime;
					this.statsOverride = undefined;
					this.contextWindowOverride = undefined;
					this.flushEmit();
				}
				return;
			}
			case 'session/compacted':
			case 'session/contextCleared': {
				const state = params.state as PublicSessionState | undefined;
				const sessionLog = params.sessionLog as SessionLogSummary | undefined;
				if (state) {
					this.applySessionState(state);
					if (sessionLog) {
						this.sessionLog = sessionLog;
					}
					void this.refreshRuntime();
					this.flushEmit();
				}
				return;
			}
			case 'warning': {
				const warning = params.warning as { message?: string } | undefined;
				if (warning?.message) {
					this.pushNotice('warning', warning.message);
				}
				return;
			}
			case 'error': {
				const error = params.error as { message?: string } | undefined;
				if (error?.message) {
					this.pushNotice('error', error.message);
				}
				return;
			}
		}
	}

	private async handleSendPrompt(rawText: string): Promise<void> {
		const text = rawText.trim();
		if (!text || !this.client || !this.sessionId) {
			return;
		}

		// Client-side slash command handling matching Vibe CLI mappings.
		if (text.startsWith('/')) {
			const spaceIdx = text.indexOf(' ');
			const cmd = (spaceIdx === -1 ? text : text.slice(0, spaceIdx)).toLowerCase();
			const rest = spaceIdx === -1 ? '' : text.slice(spaceIdx + 1).trim();

			switch (cmd) {
				case '/compact': {
					await this.handleCompactSession(rest);
					return;
				}
				case '/clear': {
					await this.handleClearHistory();
					return;
				}
				case '/reload': {
					await this.handleReloadConfig();
					return;
				}
				case '/retry': {
					await this.handleRetryTurn();
					return;
				}
				case '/log': {
					const logPath = this.sessionLog?.path;
					this.pushNotice(
						'info',
						logPath ? `Session log: ${logPath}` : 'Session log is not persisted yet.'
					);
					return;
				}
				case '/usage': {
					await this.handleUsageCommand();
					return;
				}
				case '/help': {
					const available = [
						'/compact [instructions] — Compact conversation context',
						'/clear — Clear conversation history',
						'/reload — Reload Vibe configuration',
						'/retry — Retry the last failed/interrupted turn',
						'/log — Show session log file path',
						'/usage — Show account plan and usage',
						...this.commands.map(
							(c) => `/${c.name.replace(/^\//, '')} — ${c.description}`
						),
					];
					this.pushNotice('info', available.join('\n'));
					return;
				}
			}
		}

		try {
			if (this.isRunning && this.activeTurnId) {
				await this.client.request('turn/steer', {
					sessionId: this.sessionId,
					expectedTurnId: this.activeTurnId,
					message: [{ type: 'text', text }],
				});
			} else {
				this.isRunning = true;
				this.lastTurnError = undefined;
				this.flushEmit();
				const response = await this.client.request<TurnStartResponse>('turn/start', {
					sessionId: this.sessionId,
					message: [{ type: 'text', text }],
				});
				if (response?.turn) {
					this.upsertTurn(response.turn);
					this.activeTurnId = response.turn.id;
					this.isRunning = response.turn.status === 'in_progress';
					this.flushEmit();
				}
			}
		} catch (err) {
			if (!this.activeTurnId) {
				this.isRunning = false;
			}
			this.pushNotice('error', err instanceof Error ? err.message : String(err));
		}
	}

	private async handleInterruptTurn(): Promise<void> {
		if (!this.client || !this.sessionId || !this.activeTurnId) {
			return;
		}
		try {
			await this.client.request('turn/interrupt', {
				sessionId: this.sessionId,
				expectedTurnId: this.activeTurnId,
			});
		} catch (err) {
			this.pushNotice('error', err instanceof Error ? err.message : String(err));
		}
	}

	private async handleRetryTurn(): Promise<void> {
		if (!this.client || !this.sessionId) {
			return;
		}
		const turns = this.sessionState?.turns;
		const latestTurn = turns && turns.length > 0 ? turns[turns.length - 1] : undefined;
		const expectedTurnId = latestTurn?.id ?? this.activeTurnId;
		if (!expectedTurnId) {
			this.pushNotice('info', 'No previous turn available to retry.');
			return;
		}
		try {
			const response = await this.client.request<TurnStartResponse>('turn/retry', {
				sessionId: this.sessionId,
				expectedTurnId,
			});
			if (response?.turn) {
				this.upsertTurn(response.turn);
				this.activeTurnId = response.turn.id;
				this.isRunning = response.turn.status === 'in_progress';
				this.lastTurnError = undefined;
				this.flushEmit();
			}
		} catch (err) {
			this.pushNotice('error', err instanceof Error ? err.message : String(err));
		}
	}

	private async handleSetModel(
		modelAlias: string,
		reasoningEffort?: string,
		sessionOnly = false
	): Promise<void> {
		if (!this.client || !this.sessionId) {
			return;
		}
		try {
			const response = await this.client.request<ConfigWriteResponse>('config/model/write', {
				sessionId: this.sessionId,
				modelAlias,
				reasoningEffort: reasoningEffort ?? null,
				sessionOnly,
			});
			if (response.runtime) {
				this.runtime = response.runtime;
			}
			if (response.rejected || (response.failures && response.failures.length > 0)) {
				const reasonParts = [
					...(response.reason ? [response.reason] : []),
					...(response.failures ?? []),
				];
				this.pushNotice(
					'warning',
					reasonParts.length > 0
						? `Model change rejected: ${reasonParts.join('; ')}`
						: 'Model change was rejected by Vibe.'
				);
			} else {
				this.flushEmit();
			}
		} catch (err) {
			this.pushNotice('error', err instanceof Error ? err.message : String(err));
		}
	}

	private async handleSetApprovalPolicy(policyName: string): Promise<void> {
		if (!this.client || !this.sessionId) {
			return;
		}
		try {
			const response = await this.client.request<RuntimeMutationResponse>(
				'session/approvalPolicy/update',
				{
					sessionId: this.sessionId,
					approvalPolicy: policyName,
				}
			);
			if (response.runtime) {
				this.runtime = response.runtime;
				this.flushEmit();
			}
		} catch (err) {
			this.pushNotice('error', err instanceof Error ? err.message : String(err));
		}
	}

	private async handleSetAgent(agentName: string): Promise<void> {
		if (!this.client || !this.sessionId) {
			return;
		}
		try {
			const response = await this.client.request<RuntimeMutationResponse>(
				'session/agent/update',
				{
					sessionId: this.sessionId,
					agentName,
				}
			);
			if (response.runtime) {
				this.runtime = response.runtime;
				this.flushEmit();
			}
		} catch (err) {
			this.pushNotice('error', err instanceof Error ? err.message : String(err));
		}
	}

	private async handleAnswerApproval(
		action: Extract<HarnessAction, { type: 'answerApproval' }>
	): Promise<void> {
		if (!this.client || !this.sessionId) {
			return;
		}
		const decision: Record<string, unknown> = {
			type: action.decisionType,
			pathScope: action.pathScope ?? null,
		};
		if (action.allowOutsideDefaultScope) {
			decision.allowOutsideDefaultScope = true;
		}

		try {
			await this.client.request('callback/result', {
				sessionId: this.sessionId,
				result: {
					callbackId: action.callbackId,
					output: {
						type: 'approval',
						decision,
						feedback: action.feedback ?? null,
					},
					error: null,
				},
			});
			this.activeCallbacks = this.activeCallbacks.filter(
				(cb) => cb.callbackId !== action.callbackId
			);
			this.flushEmit();
		} catch (err) {
			this.pushNotice('error', err instanceof Error ? err.message : String(err));
		}
	}

	private async handleAnswerQuestion(
		action: Extract<HarnessAction, { type: 'answerQuestion' }>
	): Promise<void> {
		if (!this.client || !this.sessionId) {
			return;
		}
		try {
			await this.client.request('callback/result', {
				sessionId: this.sessionId,
				result: {
					callbackId: action.callbackId,
					output: {
						type: 'user_input',
						result: {
							answers: action.answers,
							cancelled: action.cancelled,
						},
					},
					error: null,
				},
			});
			this.activeCallbacks = this.activeCallbacks.filter(
				(cb) => cb.callbackId !== action.callbackId
			);
			this.flushEmit();
		} catch (err) {
			this.pushNotice('error', err instanceof Error ? err.message : String(err));
		}
	}

	private async handleListSessions(): Promise<void> {
		if (!this.client) {
			return;
		}
		try {
			const response = await this.client.request<SessionListResponse>('session/list', {
				cwd: this.parsedArgs.cwd,
				limit: 30,
			});
			this.sessionList = response.items ?? [];
			this.flushEmit();
		} catch (err) {
			this.pushNotice('error', err instanceof Error ? err.message : String(err));
		}
	}

	private async handleCompactSession(extraInstructions: string): Promise<void> {
		if (!this.client || !this.sessionId) {
			return;
		}
		try {
			const response = await this.client.request<SessionHandoffResponse>(
				'session/compact',
				{
					sessionId: this.sessionId,
					extraInstructions,
				},
				COMPACT_TIMEOUT_MS
			);
			if (response.state) {
				this.applySessionState(response.state);
			}
			if (response.sessionLog) {
				this.sessionLog = response.sessionLog;
			}
			await this.refreshRuntime();
			this.pushNotice('info', 'Session context compacted.');
		} catch (err) {
			this.pushNotice('error', err instanceof Error ? err.message : String(err));
		}
	}

	private async handleClearHistory(): Promise<void> {
		if (!this.client || !this.sessionId) {
			return;
		}
		try {
			const response = await this.client.request<SessionHandoffResponse>(
				'session/history/clear',
				{ sessionId: this.sessionId }
			);
			if (response.state) {
				this.applySessionState(response.state);
			}
			if (response.sessionLog) {
				this.sessionLog = response.sessionLog;
			}
			await this.refreshRuntime();
			this.flushEmit();
		} catch (err) {
			this.pushNotice('error', err instanceof Error ? err.message : String(err));
		}
	}

	private async handleReloadConfig(): Promise<void> {
		if (!this.client || !this.sessionId) {
			return;
		}
		try {
			await this.client.request('config/reload', { sessionId: this.sessionId });
			await this.refreshRuntime();
			this.pushNotice('info', 'Configuration reloaded.');
		} catch (err) {
			this.pushNotice('error', err instanceof Error ? err.message : String(err));
		}
	}

	private async handleUsageCommand(): Promise<void> {
		if (!this.client) {
			return;
		}
		try {
			const response = await this.client.request<AccountReadResponse>('account/read', {});
			const account = response.account;
			const parts: string[] = [`Account status: ${account.status}`];
			if (account.plan) {
				parts.push(`Plan: ${account.plan.title ?? account.plan.name}`);
			}
			if (account.budget) {
				parts.push(`Usage: ${account.budget.usagePercentage.toFixed(1)}%`);
			}
			this.pushNotice('info', parts.join(' • '));
		} catch (err) {
			this.pushNotice('error', err instanceof Error ? err.message : String(err));
		}
	}

	private async handleResolveTrust(
		decision: Extract<HarnessAction, { type: 'resolveTrust' }>['decision']
	): Promise<void> {
		if (!this.client) {
			return;
		}
		const client = this.client;
		const nextOpen = this.pendingOpenAfterTrust ?? {
			mode: this.parsedArgs.mode,
			resumeSessionId: this.parsedArgs.resumeSessionId,
			includeInitialPrompt: true,
		};
		this.pendingOpenAfterTrust = undefined;
		this.status = 'connecting';
		this.trustDetails = undefined;
		this.flushEmit();

		try {
			await client.request('workspace/trust/decision', {
				decision,
				cwd: this.parsedArgs.cwd,
			});
			await this.openSessionAfterTrust(client, nextOpen);
		} catch (err) {
			if (this.disposed || this.client !== client) {
				return;
			}
			this.status = 'error';
			this.errorMessage = this.formatStartupError(err, client);
			this.flushEmit();
		}
	}

	private async refreshRuntime(): Promise<void> {
		if (!this.client || !this.sessionId) {
			return;
		}
		try {
			const runtimeResponse = await this.client.request<RuntimeReadResponse>('runtime/read', {
				sessionId: this.sessionId,
			});
			this.runtime = runtimeResponse.runtime;
			this.sessionLog = runtimeResponse.sessionLog;
			this.statsOverride = undefined;
			this.contextWindowOverride = undefined;
			this.flushEmit();
		} catch {
			// Best-effort refresh.
		}
	}

	private scheduleResync(): void {
		if (this.resyncTimer || !this.client || !this.sessionId) {
			return;
		}
		this.resyncTimer = setTimeout(() => {
			this.resyncTimer = undefined;
			void this.resyncSession();
		}, 120);
	}

	private async resyncSession(): Promise<void> {
		if (!this.client || !this.sessionId || this.disposed) {
			return;
		}
		try {
			const response = await this.client.request<SessionOpenResponse>('session/read', {
				sessionId: this.sessionId,
			});
			if (response?.state) {
				this.applySessionState(response.state);
				this.flushEmit();
			}
		} catch {
			// Ignore transient resync failure.
		}
	}

	private applySessionState(state: PublicSessionState): void {
		this.sessionState = {
			...state,
			history: state.history ? [...state.history] : [],
			turns: state.turns ? [...state.turns] : [],
			activeCallbacks: state.activeCallbacks ? [...state.activeCallbacks] : [],
		};
		this.sessionId = state.session.id;
		this.retrying = state.retrying ?? undefined;

		// Merge snapshot activeCallbacks with any callbacks already received via callback/call.
		const merged = new Map<string, PublicCallbackEntry>();
		for (const cb of state.activeCallbacks ?? []) {
			if (cb.state.status === 'open') {
				merged.set(cb.callbackId, cb);
			}
		}
		for (const cb of this.activeCallbacks) {
			if (cb.state.status === 'open' && !merged.has(cb.callbackId)) {
				merged.set(cb.callbackId, cb);
			}
		}
		this.activeCallbacks = [...merged.values()];

		this.deriveTurnStatusFromSession();
	}

	private deriveTurnStatusFromSession(): void {
		const sessionStatus = this.sessionState?.session.status;
		if (sessionStatus?.type === 'running' || sessionStatus?.type === 'blocked') {
			this.activeTurnId = sessionStatus.activeTurnId;
			this.isRunning = true;
		} else if (sessionStatus?.type === 'idle' || sessionStatus?.type === 'failed') {
			this.activeTurnId = undefined;
			this.isRunning = false;
		}

		const turns = this.sessionState?.turns;
		const latestTurn = turns && turns.length > 0 ? turns[turns.length - 1] : undefined;
		if (latestTurn) {
			if (latestTurn.status === 'in_progress') {
				this.activeTurnId = latestTurn.id;
				this.isRunning = true;
			}
			this.canRetry = Boolean(
				latestTurn.retryable ||
					latestTurn.status === 'interrupted' ||
					latestTurn.status === 'failed'
			);
			this.lastTurnError = latestTurn.error?.message;
		}
	}

	private upsertHistoryEntry(entry: PublicHistoryEntry): void {
		if (!this.sessionState) {
			return;
		}
		if (!this.sessionState.history) {
			this.sessionState.history = [];
		}
		const index = this.sessionState.history.findIndex((item) => item.id === entry.id);
		if (index === -1) {
			this.sessionState.history.push(entry);
		} else {
			this.sessionState.history[index] = entry;
		}
	}

	private upsertTurn(turn: PublicTurn): void {
		if (!this.sessionState) {
			return;
		}
		if (!this.sessionState.turns) {
			this.sessionState.turns = [];
		}
		const index = this.sessionState.turns.findIndex((item) => item.id === turn.id);
		if (index === -1) {
			this.sessionState.turns.push(turn);
		} else {
			this.sessionState.turns[index] = turn;
		}
	}

	private upsertActiveCallback(callback: PublicCallbackEntry): void {
		if (callback.state.status !== 'open') {
			this.activeCallbacks = this.activeCallbacks.filter(
				(cb) => cb.callbackId !== callback.callbackId
			);
			return;
		}
		const idx = this.activeCallbacks.findIndex((cb) => cb.callbackId === callback.callbackId);
		if (idx === -1) {
			this.activeCallbacks = [...this.activeCallbacks, callback];
		} else {
			const next = [...this.activeCallbacks];
			next[idx] = callback;
			this.activeCallbacks = next;
		}
	}

	private syncCallbackFromHistoryEntry(entry: PublicCallbackEntry): void {
		if (entry.state.status === 'open') {
			this.upsertActiveCallback(entry);
		} else {
			this.activeCallbacks = this.activeCallbacks.filter(
				(cb) => cb.callbackId !== entry.callbackId
			);
		}
	}

	private pushNotice(level: HarnessNotice['level'], message: string): void {
		this.notices = [
			...this.notices,
			{ id: `notice-${++this.noticeSeq}`, level, message },
		];
		this.flushEmit();
	}

	private formatStartupError(err: unknown, client: VibeAppServerClient): string {
		const rawMessage = err instanceof Error ? err.message : String(err);
		const isMissingBinary =
			(err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT') ||
			/ENOENT/i.test(rawMessage);

		const stderr = client.getStderrTail();
		const stderrBlock = stderr ? `\n\nBackend stderr:\n${stderr}` : '';

		if (isMissingBinary) {
			return (
				`Could not find "vibe-app-server" on PATH. ` +
				`Install or upgrade Mistral Vibe, configure "omvs.vibe.executablePath" in Settings, ` +
				`or click "Raw TUI" to launch vibe in the terminal.${stderrBlock}`
			);
		}

		return `Failed to start Mistral Vibe: ${rawMessage}${stderrBlock}`;
	}

	private buildUiState(): HarnessUiState {
		const runtime = this.runtime;
		const title =
			this.sessionState?.session.title?.trim() ||
			this.sessionLog?.title?.trim() ||
			'Mistral Vibe';

		return {
			harnessId: this.id,
			displayName: 'Mistral Vibe',
			settingsQuery: 'omvs.vibe.executablePath',
			composerPlaceholder: 'Ask Mistral Vibe… (type / for commands)',
			status: this.status,
			cwd: this.parsedArgs.cwd,
			sessionId: this.sessionId,
			title,
			history: this.sessionState?.history ? [...this.sessionState.history] : [],
			activeTurnId: this.activeTurnId,
			isRunning: this.isRunning,
			canRetry: this.canRetry,
			lastTurnError: this.lastTurnError,
			retrying: this.retrying,
			activeCallbacks: [...this.activeCallbacks],
			models: runtime?.config.models ?? [],
			activeModel: runtime?.config.activeModel,
			approvalPolicies: runtime?.approvalPolicies ?? [],
			activeApprovalPolicy: runtime?.activeApprovalPolicy,
			agents: runtime?.agents ?? [],
			activeAgent: runtime?.activeAgent,
			commands: this.commands,
			skills: runtime?.skills ?? [],
			stats: this.statsOverride ?? runtime?.stats,
			contextWindow: this.contextWindowOverride ?? runtime?.contextWindow ?? 0,
			capabilities: {
				supportsSteer: true,
			},
			validationWarnings: runtime?.config.validationWarnings ?? [],
			notices: [...this.notices],
			trustDetails: this.trustDetails,
			sessionList: this.sessionList,
			errorMessage: this.errorMessage,
			hasUnderlyingTerminal: this.options.hasUnderlyingTerminal,
		};
	}

	private scheduleEmit(): void {
		if (this.emitTimer || this.disposed) {
			return;
		}
		this.emitTimer = setTimeout(() => {
			this.emitTimer = undefined;
			this.flushEmit();
		}, EMIT_COALESCE_MS);
	}

	private flushEmit(): void {
		if (this.emitTimer) {
			clearTimeout(this.emitTimer);
			this.emitTimer = undefined;
		}
		if (this.disposed) {
			return;
		}
		const snapshot = this.buildUiState();
		for (const listener of this.listeners) {
			try {
				listener(snapshot);
			} catch {
				// Isolate listener failures.
			}
		}
	}

	private clearTimers(): void {
		if (this.emitTimer) {
			clearTimeout(this.emitTimer);
			this.emitTimer = undefined;
		}
		if (this.resyncTimer) {
			clearTimeout(this.resyncTimer);
			this.resyncTimer = undefined;
		}
	}

	private async teardownClient(): Promise<void> {
		for (const unsub of this.clientUnsubscribers) {
			unsub();
		}
		this.clientUnsubscribers = [];

		const client = this.client;
		this.client = undefined;
		if (client) {
			client.setServerRequestHandler(undefined);
			await client.close(this.sessionId);
		}
	}
}

export const vibeHarnessDefinition: HarnessDefinition = {
	id: 'vibe',
	displayName: 'Mistral Vibe',
	commandNames: ['vibe'],
	executablePathSetting: 'vibe.executablePath',
	shouldInterceptArgs: isInteractiveVibeInvocation,
	createSession: (options) => new VibeSession(options),
};
