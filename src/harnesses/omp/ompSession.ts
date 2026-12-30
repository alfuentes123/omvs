import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
	HarnessAction,
	HarnessConfigOption,
	HarnessNotice,
	HarnessPlan,
	HarnessPlanEntry,
	HarnessStatusBadge,
	HarnessUiState,
	HarnessUiStatus,
} from '../../protocol';
import type {
	HarnessCreateSessionOptions,
	HarnessDefinition,
	HarnessDisposable,
	HarnessSession,
} from '../types';
import type {
	AgentStatsSnapshot,
	ApprovalDecisionType,
	ApprovalPolicySummary,
	CommandSummary,
	ContentBlock,
	EffectDiff,
	EffectLocation,
	EffectState,
	ModelConfigView,
	PermissionOptionChoice,
	PublicCallbackEntry,
	PublicCheckpointEntry,
	PublicEffectEntry,
	PublicHistoryEntry,
	PublicMessageEntry,
	PublicReasoningEntry,
	PublicRetryState,
	PublicSession,
} from '../vibe/wireTypes';
import {
	buildOmpRpcSpawnArgs,
	isInteractiveOmpInvocation,
	parseOmpArgs,
	type ParsedOmpArgs,
} from './ompArgs';
import {
	coerceOmpFormSubmission,
	parseOmpFormHtml,
	type ParsedOmpForm,
} from './ompFormParser';
import {
	OmpRpcClient,
	OmpRpcError,
	type OmpRpcClientOptions,
} from './ompRpcClient';
import {
	listOmpSessions,
	toPublicOmpSession,
	type ListOmpSessionsOptions,
	type OmpStoredSession,
} from './ompSessionStore';
import type {
	OmpAssistantMessageEvent,
	OmpAvailableCommand,
	OmpBashResultData,
	OmpContentBlock,
	OmpExtensionUiRequest,
	OmpMessage,
	OmpModelInfo,
	OmpRpcEvent,
	OmpSessionStatsData,
	OmpStateData,
	OmpTodoPhase,
	OmpToolResultPayload,
} from './ompWireTypes';

export interface OmpSessionOptions extends HarnessCreateSessionOptions {
	readonly clientFactory?: (options: OmpRpcClientOptions) => OmpRpcClient;
	readonly sessionLister?: (options: ListOmpSessionsOptions) => OmpStoredSession[];
	readonly env?: NodeJS.ProcessEnv;
}

type PendingUiInteraction =
	| {
			readonly kind: 'approval_select';
			readonly requestId: string;
			readonly toolCallId?: string;
			readonly options: readonly string[];
			readonly callbackEntry: PublicCallbackEntry;
	  }
	| {
			readonly kind: 'confirm';
			readonly requestId: string;
			readonly callbackEntry: PublicCallbackEntry;
	  }
	| {
			readonly kind: 'select';
			readonly requestId: string;
			readonly options: readonly string[];
			readonly callbackEntry: PublicCallbackEntry;
	  }
	| {
			readonly kind: 'input';
			readonly requestId: string;
			readonly callbackEntry: PublicCallbackEntry;
	  }
	| {
			readonly kind: 'form';
			readonly requestId: string;
			readonly parsedForm: ParsedOmpForm;
			readonly callbackEntry: PublicCallbackEntry;
	  };

const BUILTIN_OMP_COMMANDS: readonly CommandSummary[] = [
	{ name: 'new', description: 'Start a new OMP session' },
	{ name: 'clear', description: 'Start a fresh session and clear conversation history' },
	{ name: 'rename', description: 'Rename the current session', inputHint: '<title>' },
	{ name: 'resume', description: 'Browse and resume a saved OMP session' },
	{ name: 'compact', description: 'Compact conversation context', inputHint: '[focus instructions]' },
	{ name: 'plan', description: 'Toggle OMP plan mode', inputHint: '[on|off|prompt]' },
	{ name: 'goal', description: 'Start or manage OMP goal mode', inputHint: '[objective|show|pause|resume|drop]' },
	{ name: 'loop', description: 'Start or stop OMP loop mode', inputHint: '[off] [count|duration] [prompt]' },
	{ name: 'modelpreset', description: 'Switch or manage OMP model presets', inputHint: '[list|save|switch|clear] [name]' },
	{ name: 'advisor', description: 'Toggle OMP advisor runtime', inputHint: '[on|off|status]' },
	{ name: 'followup', description: 'Queue a follow-up prompt after the current turn', inputHint: '<message>' },
	{ name: 'context', description: 'Show detailed context window breakdown' },
	{ name: 'usage', description: 'Show token and cost usage' },
	{ name: 'help', description: 'Show OMP GUI commands and shortcuts' },
];

function formatErrorMessage(err: unknown): string {
	if (err instanceof OmpRpcError) {
		return err.message;
	}
	if (err instanceof Error) {
		return err.message;
	}
	return String(err);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}

function isSpawnNotFoundError(err: unknown): boolean {
	if (!isRecord(err) || !('code' in err)) {
		return false;
	}
	return err.code === 'ENOENT' || err.code === 'EINVAL';
}

function mapToolKind(toolName: string): string {
	const lower = toolName.toLowerCase();
	if (lower === 'read' || lower === 'glob' || lower === 'grep' || lower === 'find' || lower === 'lsp') {
		return 'read';
	}
	if (lower === 'edit' || lower === 'write' || lower === 'ast_edit') {
		return 'edit';
	}
	if (lower === 'bash' || lower === 'eval' || lower === 'debug') {
		return 'execute';
	}
	if (lower === 'web_search' || lower === 'fetch') {
		return 'fetch';
	}
	if (lower === 'task' || lower === 'wait') {
		return 'subagent';
	}
	if (lower === 'todo') {
		return 'plan';
	}
	if (lower === 'ask') {
		return 'ask';
	}
	return 'tool';
}

function formatToolSummary(toolName: string, args?: Record<string, unknown>): string {
	if (!args) {
		return toolName;
	}
	const pathVal =
		typeof args.path === 'string'
			? args.path
			: typeof args.file_path === 'string'
				? args.file_path
				: typeof args.filePath === 'string'
					? args.filePath
					: undefined;
	if (pathVal) {
		return `${toolName} ${pathVal}`;
	}
	if (typeof args.command === 'string' && args.command.trim()) {
		const singleLine = args.command.trim().replace(/\s+/g, ' ');
		const clipped = singleLine.length > 72 ? `${singleLine.slice(0, 72)}…` : singleLine;
		return `${toolName}: ${clipped}`;
	}
	if (typeof args.pattern === 'string' && args.pattern.trim()) {
		return `${toolName} "${args.pattern.trim()}"`;
	}
	if (typeof args.query === 'string' && args.query.trim()) {
		return `${toolName}: ${args.query.trim()}`;
	}
	if (typeof args.op === 'string' && args.op.trim()) {
		return `${toolName} ${args.op.trim()}`;
	}
	if (typeof args.i === 'string' && args.i.trim()) {
		return `${toolName}: ${args.i.trim()}`;
	}
	return toolName;
}

function extractTextFromBlocks(content: string | readonly OmpContentBlock[] | undefined): string {
	if (!content) {
		return '';
	}
	if (typeof content === 'string') {
		return content;
	}
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== 'object') {
			continue;
		}
		if (block.type === 'text' && typeof block.text === 'string') {
			parts.push(block.text);
		} else if (block.type === 'image') {
			parts.push('[image]');
		}
	}
	return parts.join('\n');
}

function extractLocationsFromTool(
	args?: Record<string, unknown>,
	details?: Record<string, unknown>
): EffectLocation[] | undefined {
	const locations: EffectLocation[] = [];
	const seen = new Set<string>();

	const addLoc = (locPath: unknown, line?: unknown) => {
		if (typeof locPath !== 'string' || !locPath.trim()) {
			return;
		}
		const lineNum = typeof line === 'number' && Number.isFinite(line) ? line : null;
		const key = `${locPath}:${String(lineNum)}`;
		if (seen.has(key)) {
			return;
		}
		seen.add(key);
		locations.push({ path: locPath, line: lineNum });
	};

	if (args) {
		addLoc(args.path ?? args.file_path ?? args.filePath, args.line ?? args.startLine);
	}
	if (details) {
		addLoc(details.path ?? details.filePath, details.line ?? details.startLine);
		const meta = details.meta;
		if (isRecord(meta) && isRecord(meta.source) && meta.source.type === 'path') {
			addLoc(meta.source.value);
		}
	}

	return locations.length > 0 ? locations : undefined;
}

function extractDiffsFromTool(
	toolName: string,
	args?: Record<string, unknown>,
	details?: Record<string, unknown>
): EffectDiff[] | undefined {
	const diffs: EffectDiff[] = [];

	if (details && Array.isArray(details.diffs)) {
		for (const item of details.diffs) {
			if (item && typeof item === 'object') {
				const rec = item as Record<string, unknown>;
				if (typeof rec.path === 'string' && typeof rec.newText === 'string') {
					diffs.push({
						path: rec.path,
						oldText: typeof rec.oldText === 'string' ? rec.oldText : null,
						newText: rec.newText,
					});
				}
			}
		}
	}

	if (diffs.length === 0 && details && typeof details.oldText === 'string' && typeof details.newText === 'string') {
		const diffPath =
			(typeof details.path === 'string' && details.path) ||
			(typeof args?.path === 'string' && args.path) ||
			toolName;
		diffs.push({
			path: diffPath,
			oldText: details.oldText,
			newText: details.newText,
		});
	}

	if (diffs.length === 0 && toolName.toLowerCase() === 'write' && args) {
		const filePath = typeof args.path === 'string' ? args.path : undefined;
		const content = typeof args.content === 'string' ? args.content : undefined;
		if (filePath && content !== undefined) {
			diffs.push({
				path: filePath,
				oldText: null,
				newText: content,
			});
		}
	}

	return diffs.length > 0 ? diffs : undefined;
}

function classifyApprovalOptionKind(optionLabel: string): PermissionOptionChoice['kind'] {
	const lower = optionLabel.trim().toLowerCase();
	if (lower.includes('deny') || lower.includes('reject') || lower.includes('cancel') || lower.includes('no')) {
		return lower.includes('always') ? 'reject_always' : 'reject_once';
	}
	if (lower.includes('session') || lower.includes('always') || lower.includes('remember')) {
		return 'allow_always';
	}
	return 'allow_once';
}

function modelKey(provider: string, id: string): string {
	return provider ? `${provider}/${id}` : id;
}

function splitModelKey(alias: string): { provider: string; modelId: string } {
	const slashIndex = alias.indexOf('/');
	if (slashIndex === -1) {
		return { provider: '', modelId: alias };
	}
	return {
		provider: alias.slice(0, slashIndex),
		modelId: alias.slice(slashIndex + 1),
	};
}

function normalizeTodoStatus(status: string): HarnessPlanEntry['status'] {
	if (status === 'completed' || status === 'done' || status === 'abandoned') {
		return 'completed';
	}
	if (status === 'in_progress') {
		return 'in_progress';
	}
	return 'pending';
}

function clipText(text: string, maxLen: number): string {
	const trimmed = text.trim().replace(/\s+/g, ' ');
	if (trimmed.length <= maxLen) {
		return trimmed;
	}
	return `${trimmed.slice(0, maxLen - 1)}…`;
}

export class OmpSession implements HarnessSession {
	public readonly id = 'omp' as const;

	private readonly parsedArgs: ParsedOmpArgs;
	private readonly listeners = new Set<(state: HarnessUiState) => void>();
	private client: OmpRpcClient | undefined;
	private unsubEvent: (() => void) | undefined;
	private unsubExit: (() => void) | undefined;

	private status: HarnessUiStatus = 'connecting';
	private ompState: OmpStateData = {};
	private availableModels: OmpModelInfo[] = [];
	private statsData: OmpSessionStatsData | undefined;
	private commands: CommandSummary[] = [];
	private sessionTitle = '';
	private history: PublicHistoryEntry[] = [];
	private readonly toolCallsById = new Map<string, PublicEffectEntry>();
	private readonly toolCallStartTime = new Map<string, number>();
	private readonly pendingUiById = new Map<string, PendingUiInteraction>();
	private readonly storedSessionsById = new Map<string, OmpStoredSession>();
	private activeCallbacks: PublicCallbackEntry[] = [];
	private sessionList: PublicSession[] | undefined;

	private activeAssistantEntry: PublicMessageEntry | undefined;
	private activeThinkingEntry: PublicReasoningEntry | undefined;
	private activeCompactionEntry: PublicCheckpointEntry | undefined;
	private pendingOptimisticUserText: string | undefined;

	private isRunning = false;
	private canRetry = false;
	private lastUserPrompt: string | undefined;
	private lastTurnError: string | undefined;
	private retrying: PublicRetryState | undefined;
	private notices: HarnessNotice[] = [];
	private errorMessage: string | undefined;
	private disposed = false;
	private nextEntrySeq = 0;
	private nextNoticeSeq = 0;
	private refreshPromise: Promise<void> | undefined;
	private refreshQueued = false;

	constructor(private readonly options: OmpSessionOptions) {
		this.parsedArgs = parseOmpArgs(options.args, options.cwd);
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
		if (this.disposed) {
			return;
		}
		await this.connect();
	}

	public async handleAction(action: HarnessAction): Promise<void> {
		if (this.disposed) {
			return;
		}

		try {
			switch (action.type) {
				case 'sendPrompt':
					await this.sendPrompt(action.text);
					return;
				case 'interruptTurn':
					await this.interruptTurn();
					return;
				case 'retryTurn':
					await this.retryTurn();
					return;
				case 'setModel':
					await this.setModel(action.modelAlias, action.reasoningEffort);
					return;
				case 'setApprovalPolicy':
					await this.setExecutionMode(action.policyName);
					return;
				case 'setAgent':
					return;
				case 'setConfigOption':
					await this.setConfigOption(action.configId, action.value);
					return;
				case 'cycleMode':
					await this.cycleMode();
					return;
				case 'answerApproval':
					await this.answerApproval(action.callbackId, action.decisionType, action.optionId);
					return;
				case 'answerQuestion':
					await this.cancelUiInteraction(action.callbackId);
					return;
				case 'answerElicitation':
					await this.answerElicitation(action.callbackId, action.action, action.content);
					return;
				case 'listSessions':
					this.refreshSessionList();
					return;
				case 'resumeSession':
					await this.resumeSession(action.sessionId);
					return;
				case 'newSession':
					await this.startNewSession();
					return;
				case 'forkSession':
					this.pushNotice('info', 'Session forking is not supported in OMP GUI.');
					return;
				case 'renameSession':
					await this.renameSession(action.title);
					return;
				case 'compactSession':
					await this.compactSession(action.extraInstructions);
					return;
				case 'clearHistory':
					await this.startNewSession();
					return;
				case 'reloadConfig':
					await this.sendSlashCommand('/reload');
					return;
				case 'resolveTrust':
				case 'authenticate':
					return;
				case 'dismissNotice':
					this.notices = this.notices.filter((n) => n.id !== action.id);
					this.emitState();
					return;
				case 'retryConnect':
					await this.reconnect();
					return;
			}
		} catch (err) {
			this.pushNotice('error', formatErrorMessage(err));
		}
	}

	public async dispose(): Promise<void> {
		if (this.disposed) {
			return;
		}
		this.disposed = true;
		this.cancelAllPendingUi('Session closed.');
		await this.teardownClient();
		this.listeners.clear();
	}

	private async connect(): Promise<void> {
		this.status = 'connecting';
		this.errorMessage = undefined;
		this.emitState();

		await this.teardownClient();

		const spawnArgs = buildOmpRpcSpawnArgs(this.parsedArgs, this.options.extraArgs);
		const clientOptions: OmpRpcClientOptions = {
			cwd: this.parsedArgs.cwd,
			executablePath: this.options.executablePath,
			spawnArgs,
			env: this.options.env,
		};

		const client = this.options.clientFactory
			? this.options.clientFactory(clientOptions)
			: new OmpRpcClient(clientOptions);

		this.client = client;
		this.unsubEvent = client.onEvent((event) => {
			this.handleRpcEvent(event);
		});
		this.unsubExit = client.onExit((code, signal) => {
			if (this.disposed || this.client !== client) {
				return;
			}
			this.isRunning = false;
			this.retrying = undefined;
			this.closeStreamingEntries();
			this.cancelAllPendingUi('OMP process exited.');
			const stderr = client.getStderrTail();
			this.status = 'error';
			this.errorMessage = [
				`OMP backend exited unexpectedly (code=${String(code)}, signal=${String(signal)}).`,
				stderr ? `\n${stderr}` : '',
			].join('');
			this.emitState();
		});

		try {
			await client.start();
			if (this.disposed || this.client !== client) {
				return;
			}

			await this.syncInitialSessionState();
			if (this.disposed || this.client !== client) {
				return;
			}

			if (this.parsedArgs.mode === 'pick') {
				this.refreshSessionList(false);
				this.status = 'picking_session';
				this.emitState();
				return;
			}

			this.status = 'ready';
			this.emitState();

			if (this.parsedArgs.goal) {
				await this.sendPrompt(`/goal ${this.parsedArgs.goal}`);
			} else if (this.parsedArgs.initialPrompts.length > 0) {
				await this.sendPrompt(this.parsedArgs.initialPrompts[0]);
				for (const nextPrompt of this.parsedArgs.initialPrompts.slice(1)) {
					if (this.isRunning) {
						await this.sendFollowUp(nextPrompt);
					} else {
						await this.sendPrompt(nextPrompt);
					}
				}
			}
		} catch (err) {
			if (this.disposed || this.client !== client) {
				return;
			}
			await this.teardownClient();
			this.status = 'error';
			this.errorMessage = this.formatStartupError(err, client.getStderrTail());
			this.emitState();
		}
	}

	private async reconnect(): Promise<void> {
		this.resetConversationState();
		await this.connect();
	}

	private async syncInitialSessionState(): Promise<void> {
		const client = this.client;
		if (!client) {
			return;
		}

		const [stateRes, modelsRes, statsRes, messagesRes] = await Promise.allSettled([
			client.sendCommand<OmpStateData>({ type: 'get_state' }),
			client.sendCommand<{ models?: OmpModelInfo[] }>({ type: 'get_available_models' }),
			client.sendCommand<OmpSessionStatsData>({ type: 'get_session_stats' }),
			client.sendCommand<{ messages?: OmpMessage[] }>({ type: 'get_messages' }),
		]);

		if (stateRes.status === 'fulfilled' && stateRes.value) {
			this.applyOmpState(stateRes.value);
		} else if (stateRes.status === 'rejected') {
			throw stateRes.reason;
		}

		if (modelsRes.status === 'fulfilled' && Array.isArray(modelsRes.value?.models)) {
			this.availableModels = modelsRes.value.models;
		}

		if (statsRes.status === 'fulfilled' && statsRes.value) {
			this.statsData = statsRes.value;
		}

		if (messagesRes.status === 'fulfilled' && Array.isArray(messagesRes.value?.messages)) {
			this.rebuildHistoryFromMessages(messagesRes.value.messages);
		}
	}

	private refreshRuntimeState(): Promise<void> {
		const client = this.client;
		if (!client || !client.isAlive || this.disposed) {
			return Promise.resolve();
		}
		if (this.refreshPromise) {
			this.refreshQueued = true;
			return this.refreshPromise;
		}
		const run = async (): Promise<void> => {
			do {
				this.refreshQueued = false;
				const activeClient = this.client;
				if (!activeClient || !activeClient.isAlive || this.disposed) {
					break;
				}
				const [stateRes, statsRes] = await Promise.allSettled([
					activeClient.sendCommand<OmpStateData>({ type: 'get_state' }),
					activeClient.sendCommand<OmpSessionStatsData>({ type: 'get_session_stats' }),
				]);
				if (this.disposed || this.client !== activeClient) {
					break;
				}
				if (stateRes.status === 'fulfilled' && stateRes.value) {
					this.applyOmpState(stateRes.value);
				}
				if (statsRes.status === 'fulfilled' && statsRes.value) {
					this.statsData = statsRes.value;
				}
				this.emitState();
			} while (this.refreshQueued);
		};
		this.refreshPromise = run().finally(() => {
			this.refreshPromise = undefined;
		});
		return this.refreshPromise;
	}

	private applyOmpState(data: OmpStateData): void {
		this.ompState = { ...this.ompState, ...data };
		if (typeof data.isStreaming === 'boolean') {
			this.isRunning = data.isStreaming;
		}
		if (typeof data.sessionName === 'string' && data.sessionName.trim().length > 0) {
			this.sessionTitle = data.sessionName.trim();
		}
	}

	private handleRpcEvent(event: OmpRpcEvent): void {
		if (this.disposed) {
			return;
		}

		const raw = event as Record<string, unknown>;
		switch (event.type) {
			case 'available_commands_update': {
				if (Array.isArray(raw.commands)) {
					const cmds = raw.commands as OmpAvailableCommand[];
					this.commands = cmds.map((cmd) => ({
						name: cmd.name,
						description: cmd.description,
						inputHint: cmd.input?.hint ?? null,
					}));
					this.emitState();
				}
				return;
			}
			case 'agent_start': {
				this.isRunning = true;
				this.lastTurnError = undefined;
				this.retrying = undefined;
				this.emitState();
				return;
			}
			case 'agent_end': {
				this.isRunning = false;
				this.retrying = undefined;
				this.closeStreamingEntries();
				this.emitState();
				void this.refreshRuntimeState();
				return;
			}
			case 'turn_end': {
				this.closeStreamingEntries();
				this.emitState();
				return;
			}
			case 'message_start': {
				if (isRecord(raw.message) && typeof raw.message.role === 'string') {
					this.handleMessageStart(raw.message as unknown as OmpMessage);
				}
				return;
			}
			case 'message_update': {
				if (
					isRecord(raw.assistantMessageEvent) &&
					typeof raw.assistantMessageEvent.type === 'string'
				) {
					this.handleAssistantMessageEvent(
						raw.assistantMessageEvent as unknown as OmpAssistantMessageEvent
					);
				}
				return;
			}
			case 'message_end': {
				if (isRecord(raw.message) && typeof raw.message.role === 'string') {
					this.handleMessageEnd(raw.message as unknown as OmpMessage);
				}
				return;
			}
			case 'tool_execution_start': {
				if (typeof raw.toolCallId === 'string' && typeof raw.toolName === 'string') {
					this.handleToolStart(
						raw.toolCallId,
						raw.toolName,
						isRecord(raw.args) ? raw.args : undefined
					);
				}
				return;
			}
			case 'tool_execution_update': {
				if (typeof raw.toolCallId === 'string' && typeof raw.toolName === 'string') {
					this.handleToolUpdate(
						raw.toolCallId,
						raw.toolName,
						isRecord(raw.args) ? raw.args : undefined,
						isRecord(raw.partialResult)
							? (raw.partialResult as OmpToolResultPayload)
							: undefined
					);
				}
				return;
			}
			case 'tool_execution_end': {
				if (typeof raw.toolCallId === 'string' && typeof raw.toolName === 'string') {
					this.handleToolEnd(
						raw.toolCallId,
						raw.toolName,
						isRecord(raw.result) ? (raw.result as OmpToolResultPayload) : undefined,
						Boolean(raw.isError)
					);
				}
				return;
			}
			case 'command_output': {
				if (typeof raw.text === 'string' && raw.text.trim().length > 0) {
					this.appendAssistantMessage(raw.text);
					this.emitState();
				}
				void this.refreshRuntimeState();
				return;
			}
			case 'extension_ui_request': {
				if (typeof raw.id === 'string' && typeof raw.method === 'string') {
					this.handleExtensionUiRequest(raw as unknown as OmpExtensionUiRequest);
				}
				return;
			}
			case 'model_changed': {
				if (isRecord(raw.model) && typeof raw.model.id === 'string') {
					this.ompState = {
						...this.ompState,
						model: raw.model as unknown as OmpModelInfo,
					};
					this.emitState();
				}
				void this.refreshRuntimeState();
				return;
			}
			case 'thinking_level_changed': {
				if (typeof raw.thinkingLevel === 'string') {
					this.ompState = { ...this.ompState, thinkingLevel: raw.thinkingLevel };
					this.emitState();
				}
				void this.refreshRuntimeState();
				return;
			}
			case 'auto_compaction_start': {
				this.startCompactionCheckpoint(
					typeof raw.reason === 'string' ? raw.reason : undefined
				);
				return;
			}
			case 'auto_compaction_end': {
				const resultObj = isRecord(raw.result)
					? {
							summary:
								typeof raw.result.summary === 'string'
									? raw.result.summary
									: undefined,
							tokensBefore:
								typeof raw.result.tokensBefore === 'number'
									? raw.result.tokensBefore
									: undefined,
						}
					: null;
				this.finishCompactionCheckpoint({
					result: resultObj,
					aborted: typeof raw.aborted === 'boolean' ? raw.aborted : undefined,
					errorMessage:
						typeof raw.errorMessage === 'string' ? raw.errorMessage : undefined,
				});
				void this.refreshRuntimeState();
				return;
			}
			case 'auto_retry_start': {
				const delayMs =
					typeof raw.delayMs === 'number' && Number.isFinite(raw.delayMs)
						? Math.max(0, raw.delayMs)
						: 0;
				this.retrying = {
					category: 'retry',
					detail:
						typeof raw.errorMessage === 'string'
							? raw.errorMessage
							: 'Retrying request…',
					retryAt: delayMs > 0 ? Date.now() + delayMs : null,
					retryAttempt: typeof raw.attempt === 'number' ? raw.attempt : 1,
				};
				this.emitState();
				return;
			}
			case 'auto_retry_end': {
				this.retrying = undefined;
				if (raw.success === false && typeof raw.finalError === 'string') {
					this.lastTurnError = raw.finalError;
					this.canRetry = true;
				}
				this.emitState();
				return;
			}
			case 'todo_reminder': {
				void this.refreshRuntimeState();
				return;
			}
			case 'session_settled': {
				this.isRunning = false;
				this.closeStreamingEntries();
				this.emitState();
				void this.refreshRuntimeState();
				return;
			}
			case 'extension_error': {
				if (typeof raw.error === 'string' && raw.error) {
					const prefix =
						typeof raw.extensionPath === 'string' && raw.extensionPath
							? `[${path.basename(raw.extensionPath)}] `
							: '';
					this.pushNotice('warning', `${prefix}${raw.error}`);
				}
				return;
			}
		}
	}

	private handleMessageStart(msg: OmpMessage): void {
		if (msg.role === 'user') {
			const text = extractTextFromBlocks(msg.content).trim();
			if (text && this.pendingOptimisticUserText === text) {
				this.pendingOptimisticUserText = undefined;
				return;
			}
			if (text) {
				this.appendUserMessage(text, 'turn_start');
				this.emitState();
			}
			return;
		}

		if (msg.role === 'assistant') {
			this.closeStreamingEntries();
			return;
		}

		if (msg.role === 'bashExecution') {
			this.appendBashMessageAsEffect(msg);
			this.emitState();
			return;
		}

		if (msg.role === 'compactionSummary' || msg.role === 'branchSummary') {
			const summary = msg.summary || extractTextFromBlocks(msg.content);
			this.appendCheckpoint(
				msg.role === 'compactionSummary' ? 'compaction' : 'branch',
				summary || 'Context summarized'
			);
			this.emitState();
		}
	}

	private handleAssistantMessageEvent(evt: OmpAssistantMessageEvent): void {
		switch (evt.type) {
			case 'thinking_start': {
				this.closeAssistantStream();
				this.ensureThinkingEntry();
				this.emitState();
				return;
			}
			case 'thinking_delta': {
				if (typeof evt.delta === 'string' && evt.delta.length > 0) {
					const entry = this.ensureThinkingEntry();
					entry.text += evt.delta;
					entry.updatedAt = Date.now();
					this.emitState();
				}
				return;
			}
			case 'thinking_end': {
				if (typeof evt.content === 'string' && evt.content.length > 0) {
					const entry = this.ensureThinkingEntry();
					entry.text = evt.content;
					entry.updatedAt = Date.now();
				}
				this.closeThinkingStream();
				this.emitState();
				return;
			}
			case 'text_start': {
				this.closeThinkingStream();
				this.ensureAssistantEntry();
				this.emitState();
				return;
			}
			case 'text_delta': {
				if (typeof evt.delta === 'string' && evt.delta.length > 0) {
					const entry = this.ensureAssistantEntry();
					const textBlock = entry.content[0];
					if (textBlock && textBlock.type === 'text') {
						textBlock.text += evt.delta;
					} else {
						entry.content = [{ type: 'text', text: evt.delta }];
					}
					entry.updatedAt = Date.now();
					this.emitState();
				}
				return;
			}
			case 'text_end': {
				if (typeof evt.content === 'string' && evt.content.length > 0) {
					const entry = this.ensureAssistantEntry();
					entry.content = [{ type: 'text', text: evt.content }];
					entry.updatedAt = Date.now();
				}
				this.closeAssistantStream();
				this.emitState();
				return;
			}
			case 'toolcall_end': {
				if (evt.toolCall?.id && evt.toolCall?.name) {
					this.upsertToolCall(
						evt.toolCall.id,
						evt.toolCall.name,
						evt.toolCall.arguments,
						'pending'
					);
					this.emitState();
				}
				return;
			}
			case 'error': {
				const errText =
					typeof evt.error === 'string'
						? evt.error
						: evt.error?.errorMessage || evt.reason || 'Assistant turn failed.';
				this.lastTurnError = errText;
				this.canRetry = true;
				this.closeStreamingEntries();
				this.emitState();
				return;
			}
		}
	}

	private handleMessageEnd(msg: OmpMessage): void {
		if (msg.role === 'assistant') {
			if (Array.isArray(msg.content)) {
				const finalThinkingParts: string[] = [];
				const finalTextParts: string[] = [];
				for (const block of msg.content) {
					if (block.type === 'thinking') {
						const t = typeof block.thinking === 'string' ? block.thinking : typeof block.text === 'string' ? block.text : '';
						if (t) {
							finalThinkingParts.push(t);
						}
					} else if (block.type === 'text' && typeof block.text === 'string' && block.text) {
						finalTextParts.push(block.text);
					} else if (block.type === 'toolCall' && typeof block.id === 'string' && typeof block.name === 'string') {
						if (!this.toolCallsById.has(block.id)) {
							const toolArgs = isRecord(block.arguments) ? block.arguments : undefined;
							this.upsertToolCall(block.id, block.name, toolArgs, 'pending');
						}
					}
				}
				if (finalThinkingParts.length > 0 && this.activeThinkingEntry) {
					this.activeThinkingEntry.text = finalThinkingParts.join('\n');
				}
				if (finalTextParts.length > 0) {
					const combinedText = finalTextParts.join('\n');
					if (this.activeAssistantEntry) {
						this.activeAssistantEntry.content = [{ type: 'text', text: combinedText }];
					} else {
						const last = this.history[this.history.length - 1];
						const alreadyAdded =
							last?.type === 'message' &&
							last.role === 'assistant' &&
							last.content[0]?.type === 'text' &&
							last.content[0].text === combinedText;
						if (!alreadyAdded) {
							this.appendAssistantMessage(combinedText);
						}
					}
				}
			}
			if (msg.stopReason === 'error' || msg.errorMessage) {
				this.lastTurnError = msg.errorMessage || 'Turn ended with an error.';
				this.canRetry = true;
			}
			this.closeStreamingEntries();
			this.emitState();
			return;
		}

		if (msg.role === 'toolResult' && msg.toolCallId && msg.toolName) {
			const existing = this.toolCallsById.get(msg.toolCallId);
			if (!existing || existing.generationStatus !== 'completed') {
				this.handleToolEnd(
					msg.toolCallId,
					msg.toolName,
					{
						content: Array.isArray(msg.content) ? msg.content : undefined,
						details: msg.details,
					},
					Boolean(msg.isError)
				);
			}
		}
	}

	private upsertToolCall(
		toolCallId: string,
		toolName: string,
		args: Record<string, unknown> | undefined,
		status: 'pending' | 'running'
	): PublicEffectEntry {
		const now = Date.now();
		let entry = this.toolCallsById.get(toolCallId);
		const summary = formatToolSummary(toolName, args);
		const locations = extractLocationsFromTool(args, undefined);

		if (!entry) {
			this.closeStreamingEntries();
			entry = {
				id: `omp-tool-${toolCallId}`,
				sessionId: this.ompState.sessionId ?? '',
				createdAt: now,
				updatedAt: now,
				generationStatus: 'in_progress',
				type: 'effect',
				title: summary,
				toolCallId,
				detail: {
					kind: mapToolKind(toolName),
					toolName,
					display: {
						summary,
						statusText: status,
					},
					input: args,
					locations,
				},
				state: status === 'running' ? { status: 'running' } : { status: 'pending' },
			};
			this.toolCallsById.set(toolCallId, entry);
			this.toolCallStartTime.set(toolCallId, now);
			this.history.push(entry);
		} else {
			entry.title = summary;
			entry.detail.toolName = toolName;
			entry.detail.kind = mapToolKind(toolName);
			entry.detail.display.summary = summary;
			if (args !== undefined) {
				entry.detail.input = args;
			}
			if (locations) {
				entry.detail.locations = locations;
			}
			if (status === 'running' && entry.state.status === 'pending') {
				entry.detail.display.statusText = 'running';
				entry.state = { status: 'running' };
			}
			entry.updatedAt = now;
		}
		return entry;
	}

	private handleToolStart(
		toolCallId: string,
		toolName: string,
		args?: Record<string, unknown>
	): void {
		this.upsertToolCall(toolCallId, toolName, args, 'running');
		this.emitState();
	}

	private handleToolUpdate(
		toolCallId: string,
		toolName: string,
		args: Record<string, unknown> | undefined,
		partialResult?: OmpToolResultPayload
	): void {
		const entry = this.upsertToolCall(toolCallId, toolName, args, 'running');
		const outputText = extractTextFromBlocks(partialResult?.content);
		if (outputText) {
			if (entry.state.status === 'running' || entry.state.status === 'blocked') {
				entry.state = { ...entry.state, outputText };
			} else {
				entry.state = { status: 'running', outputText };
			}
		}
		const locations = extractLocationsFromTool(args, partialResult?.details);
		if (locations) {
			entry.detail.locations = locations;
		}
		entry.updatedAt = Date.now();
		this.emitState();
	}

	private handleToolEnd(
		toolCallId: string,
		toolName: string,
		result: OmpToolResultPayload | undefined,
		isError: boolean
	): void {
		const entry = this.upsertToolCall(toolCallId, toolName, undefined, 'running');
		const now = Date.now();
		const startedAt = this.toolCallStartTime.get(toolCallId);
		const durationMs = startedAt ? Math.max(0, now - startedAt) : undefined;
		const outputText = extractTextFromBlocks(result?.content);
		const args =
			entry.detail.input && typeof entry.detail.input === 'object'
				? (entry.detail.input as Record<string, unknown>)
				: undefined;

		const locations = extractLocationsFromTool(args, result?.details);
		if (locations) {
			entry.detail.locations = locations;
		}
		const diffs = extractDiffsFromTool(toolName, args, result?.details);
		if (diffs) {
			entry.detail.diffs = diffs;
		}

		// Sync live todo phases whenever OMP's todo tool finishes.
		if (toolName.toLowerCase() === 'todo' && result?.details) {
			const phases = result.details.phases;
			if (Array.isArray(phases)) {
				this.ompState = {
					...this.ompState,
					todoPhases: phases as OmpTodoPhase[],
				};
			}
		}

		entry.generationStatus = 'completed';
		entry.detail.display.statusText = isError ? 'failed' : 'completed';
		entry.state = isError
			? {
					status: 'failed',
					error: { message: outputText || `${toolName} failed.` },
					output: result?.details,
					outputText: outputText || undefined,
					durationMs,
				}
			: {
					status: 'completed',
					output: result?.details,
					outputText: outputText || undefined,
					durationMs,
				};
		entry.updatedAt = now;
		this.emitState();
	}

	private handleExtensionUiRequest(req: OmpExtensionUiRequest): void {
		switch (req.method) {
			case 'notify': {
				const text = (req.message || req.title || '').trim();
				if (text) {
					const level =
						req.notifyType === 'error'
							? 'error'
							: req.notifyType === 'warning'
								? 'warning'
								: 'info';
					this.pushNotice(level, text);
				}
				return;
			}
			case 'setTitle': {
				const nextTitle = (req.title || req.text || '').trim();
				if (nextTitle) {
					this.sessionTitle = nextTitle;
					this.emitState();
				}
				return;
			}
			case 'setStatus':
			case 'setWidget':
			case 'set_editor_text': {
				// Non-blocking UI chrome notifications from OMP extensions.
				return;
			}
			case 'select': {
				const options = Array.isArray(req.options) ? req.options.filter((o) => typeof o === 'string') : [];
				if (req.approval) {
					this.openApprovalSelectCallback(req, options);
				} else {
					this.openSelectCallback(req, options);
				}
				return;
			}
			case 'confirm': {
				this.openConfirmCallback(req);
				return;
			}
			case 'input':
			case 'editor': {
				this.openInputCallback(req);
				return;
			}
			case 'form': {
				this.openFormCallback(req);
				return;
			}
			case 'cancel': {
				this.clearCancelledUiInteraction(req.targetId ?? req.id);
				return;
			}
			default: {
				// Gracefully cancel unknown blocking extension dialogs so OMP never hangs.
				void this.client?.sendExtensionUiResponse({
					type: 'extension_ui_response',
					id: req.id,
					cancelled: true,
				});
				return;
			}
		}
	}

	private openApprovalSelectCallback(
		req: OmpExtensionUiRequest,
		options: readonly string[]
	): void {
		const now = Date.now();
		const toolEntry = req.toolCallId ? this.toolCallsById.get(req.toolCallId) : undefined;
		const title = req.title || toolEntry?.title || 'Tool approval required';

		if (toolEntry && toolEntry.generationStatus !== 'completed') {
			toolEntry.detail.display.statusText = 'awaiting approval';
			toolEntry.state = {
				status: 'blocked',
				callbackId: req.id,
				outputText: 'outputText' in toolEntry.state ? toolEntry.state.outputText : undefined,
			};
			toolEntry.updatedAt = now;
		}

		const permissionOptions: PermissionOptionChoice[] = options.map((opt) => ({
			optionId: opt,
			name: opt,
			kind: classifyApprovalOptionKind(opt),
		}));

		const callbackEntry: PublicCallbackEntry = {
			id: `omp-cb-${req.id}`,
			sessionId: this.ompState.sessionId ?? '',
			createdAt: now,
			updatedAt: now,
			generationStatus: 'in_progress',
			type: 'callback',
			callbackId: req.id,
			title,
			detail: {
				kind: 'approval',
				effect: toolEntry
					? toolEntry.detail
					: {
							kind: 'execute',
							toolName: 'tool',
							display: { summary: title, statusText: 'awaiting approval' },
						},
				choices: ['approve', 'approve_for_session', 'deny'],
				permissionOptions: permissionOptions.length > 0 ? permissionOptions : undefined,
				relatedEntryId: toolEntry?.id ?? null,
				reason: req.message ?? null,
			},
			state: { status: 'open' },
		};

		this.pendingUiById.set(req.id, {
			kind: 'approval_select',
			requestId: req.id,
			toolCallId: req.toolCallId,
			options,
			callbackEntry,
		});
		this.activeCallbacks = [...this.activeCallbacks, callbackEntry];
		this.emitState();
	}

	private openConfirmCallback(req: OmpExtensionUiRequest): void {
		const now = Date.now();
		const title = req.title || 'Confirmation required';
		const callbackEntry: PublicCallbackEntry = {
			id: `omp-cb-${req.id}`,
			sessionId: this.ompState.sessionId ?? '',
			createdAt: now,
			updatedAt: now,
			generationStatus: 'in_progress',
			type: 'callback',
			callbackId: req.id,
			title,
			detail: {
				kind: 'approval',
				effect: {
					kind: 'confirm',
					toolName: 'confirm',
					display: {
						summary: req.message || title,
						statusText: 'awaiting confirmation',
					},
				},
				choices: ['approve', 'deny'],
				permissionOptions: [
					{ optionId: 'confirm', name: 'Confirm', kind: 'allow_once' },
					{ optionId: 'cancel', name: 'Cancel', kind: 'reject_once' },
				],
				reason: req.message ?? null,
			},
			state: { status: 'open' },
		};

		this.pendingUiById.set(req.id, {
			kind: 'confirm',
			requestId: req.id,
			callbackEntry,
		});
		this.activeCallbacks = [...this.activeCallbacks, callbackEntry];
		this.emitState();
	}

	private openSelectCallback(req: OmpExtensionUiRequest, options: readonly string[]): void {
		const now = Date.now();
		const title = req.title || 'Select an option';
		const callbackEntry: PublicCallbackEntry = {
			id: `omp-cb-${req.id}`,
			sessionId: this.ompState.sessionId ?? '',
			createdAt: now,
			updatedAt: now,
			generationStatus: 'in_progress',
			type: 'callback',
			callbackId: req.id,
			title,
			detail: {
				kind: 'elicitation',
				message: req.message || title,
				fields: [
					{
						name: 'selection',
						title: req.title || 'Choice',
						fieldType: 'enum',
						required: true,
						defaultValue: options[0] ?? '',
						options: options.map((opt) => ({ value: opt, label: opt })),
					},
				],
			},
			state: { status: 'open' },
		};

		this.pendingUiById.set(req.id, {
			kind: 'select',
			requestId: req.id,
			options,
			callbackEntry,
		});
		this.activeCallbacks = [...this.activeCallbacks, callbackEntry];
		this.emitState();
	}

	private openInputCallback(req: OmpExtensionUiRequest): void {
		const now = Date.now();
		const title = req.title || 'Input required';
		const callbackEntry: PublicCallbackEntry = {
			id: `omp-cb-${req.id}`,
			sessionId: this.ompState.sessionId ?? '',
			createdAt: now,
			updatedAt: now,
			generationStatus: 'in_progress',
			type: 'callback',
			callbackId: req.id,
			title,
			detail: {
				kind: 'elicitation',
				message: req.message || title,
				fields: [
					{
						name: 'value',
						title: req.title || 'Value',
						description: req.placeholder,
						fieldType: 'string',
						required: false,
						defaultValue: req.prefill ?? '',
					},
				],
			},
			state: { status: 'open' },
		};

		this.pendingUiById.set(req.id, {
			kind: 'input',
			requestId: req.id,
			callbackEntry,
		});
		this.activeCallbacks = [...this.activeCallbacks, callbackEntry];
		this.emitState();
	}

	private openFormCallback(req: OmpExtensionUiRequest): void {
		const now = Date.now();
		const parsedForm = parseOmpFormHtml(req.html ?? '');
		const title = req.title || parsedForm.message || 'OMP question';

		const callbackEntry: PublicCallbackEntry = {
			id: `omp-cb-${req.id}`,
			sessionId: this.ompState.sessionId ?? '',
			createdAt: now,
			updatedAt: now,
			generationStatus: 'in_progress',
			type: 'callback',
			callbackId: req.id,
			title,
			detail: {
				kind: 'elicitation',
				message: parsedForm.message,
				fields: parsedForm.fields,
			},
			state: { status: 'open' },
		};

		this.pendingUiById.set(req.id, {
			kind: 'form',
			requestId: req.id,
			parsedForm,
			callbackEntry,
		});
		this.activeCallbacks = [...this.activeCallbacks, callbackEntry];
		this.emitState();
	}

	private async answerApproval(
		callbackId: string,
		decisionType: ApprovalDecisionType,
		optionId?: string
	): Promise<void> {
		const pending = this.pendingUiById.get(callbackId);
		if (!pending || !this.client) {
			return;
		}
		this.pendingUiById.delete(callbackId);
		this.activeCallbacks = this.activeCallbacks.filter((c) => c.callbackId !== callbackId);

		if (pending.kind === 'confirm') {
			const confirmed =
				optionId === 'confirm' ||
				decisionType === 'approve' ||
				decisionType === 'approve_for_session' ||
				decisionType === 'approve_permanently';
			await this.client.sendExtensionUiResponse({
				type: 'extension_ui_response',
				id: pending.requestId,
				confirmed,
			});
			this.emitState();
			return;
		}

		if (pending.kind === 'approval_select') {
			const chosenOption = this.resolveApprovalOption(pending.options, decisionType, optionId);
			if (pending.toolCallId) {
				const toolEntry = this.toolCallsById.get(pending.toolCallId);
				if (toolEntry && toolEntry.state.status === 'blocked') {
					toolEntry.detail.display.statusText =
						decisionType === 'deny' ? 'denied' : 'running';
					toolEntry.state = {
						status: 'running',
						outputText: toolEntry.state.outputText,
					};
					toolEntry.updatedAt = Date.now();
				}
			}

			if (chosenOption !== undefined) {
				await this.client.sendExtensionUiResponse({
					type: 'extension_ui_response',
					id: pending.requestId,
					value: chosenOption,
				});
			} else {
				await this.client.sendExtensionUiResponse({
					type: 'extension_ui_response',
					id: pending.requestId,
					cancelled: true,
				});
			}
			this.emitState();
		}
	}

	private resolveApprovalOption(
		options: readonly string[],
		decisionType: ApprovalDecisionType,
		optionId?: string
	): string | undefined {
		if (optionId && options.includes(optionId)) {
			return optionId;
		}
		if (decisionType === 'deny' || decisionType === 'cancel_turn') {
			return options.find((opt) => classifyApprovalOptionKind(opt).startsWith('reject'));
		}
		if (decisionType === 'approve_for_session' || decisionType === 'approve_permanently') {
			return (
				options.find((opt) => classifyApprovalOptionKind(opt) === 'allow_always') ??
				options.find((opt) => classifyApprovalOptionKind(opt) === 'allow_once')
			);
		}
		return options.find((opt) => classifyApprovalOptionKind(opt) === 'allow_once') ?? options[0];
	}

	private async answerElicitation(
		callbackId: string,
		action: 'accept' | 'decline' | 'cancel',
		content?: Record<string, unknown>
	): Promise<void> {
		const pending = this.pendingUiById.get(callbackId);
		if (!pending || !this.client) {
			return;
		}
		this.pendingUiById.delete(callbackId);
		this.activeCallbacks = this.activeCallbacks.filter((c) => c.callbackId !== callbackId);

		if (action !== 'accept') {
			await this.client.sendExtensionUiResponse({
				type: 'extension_ui_response',
				id: pending.requestId,
				cancelled: true,
			});
			this.emitState();
			return;
		}

		const raw = content ?? {};
		if (pending.kind === 'form') {
			const data = coerceOmpFormSubmission(pending.parsedForm, raw);
			await this.client.sendExtensionUiResponse({
				type: 'extension_ui_response',
				id: pending.requestId,
				data,
			});
		} else if (pending.kind === 'select') {
			const value =
				typeof raw.selection === 'string' ? raw.selection : pending.options[0] ?? '';
			await this.client.sendExtensionUiResponse({
				type: 'extension_ui_response',
				id: pending.requestId,
				value,
			});
		} else if (pending.kind === 'input') {
			const value = typeof raw.value === 'string' ? raw.value : String(raw.value ?? '');
			await this.client.sendExtensionUiResponse({
				type: 'extension_ui_response',
				id: pending.requestId,
				value,
			});
		}
		this.emitState();
	}

	private clearCancelledUiInteraction(targetId: string): void {
		const pending = this.pendingUiById.get(targetId);
		if (!pending) {
			return;
		}
		this.pendingUiById.delete(targetId);
		this.activeCallbacks = this.activeCallbacks.filter((c) => c.callbackId !== targetId);
		pending.callbackEntry.state = { status: 'cancelled', reason: 'Cancelled by OMP.' };
		pending.callbackEntry.generationStatus = 'completed';

		if (pending.kind === 'approval_select' && pending.toolCallId) {
			const toolEntry = this.toolCallsById.get(pending.toolCallId);
			if (
				toolEntry &&
				toolEntry.state.status === 'blocked' &&
				toolEntry.state.callbackId === targetId
			) {
				toolEntry.detail.display.statusText = 'running';
				toolEntry.state = {
					status: 'running',
					outputText: toolEntry.state.outputText,
				};
				toolEntry.updatedAt = Date.now();
			}
		}

		this.emitState();
	}

	private async cancelUiInteraction(callbackId: string): Promise<void> {
		const pending = this.pendingUiById.get(callbackId);
		if (!pending) {
			return;
		}
		this.pendingUiById.delete(callbackId);
		this.activeCallbacks = this.activeCallbacks.filter((c) => c.callbackId !== callbackId);
		await this.client?.sendExtensionUiResponse({
			type: 'extension_ui_response',
			id: pending.requestId,
			cancelled: true,
		});
		this.emitState();
	}

	private cancelAllPendingUi(reason: string): void {
		for (const pending of this.pendingUiById.values()) {
			pending.callbackEntry.state = { status: 'cancelled', reason };
			pending.callbackEntry.generationStatus = 'completed';
		}
		this.pendingUiById.clear();
		this.activeCallbacks = [];
	}

	private async sendPrompt(rawText: string): Promise<void> {
		const trimmed = rawText.trim();
		if (!trimmed || !this.client) {
			return;
		}

		// Local direct shell shortcut: !command
		if (trimmed.startsWith('!') && trimmed.length > 1 && !this.isRunning) {
			await this.runDirectBash(trimmed.slice(1).trim());
			return;
		}

		// Local slash commands handled natively by OMVS GUI
		if (trimmed.startsWith('/')) {
			const handled = await this.handleLocalSlashCommand(trimmed);
			if (handled) {
				return;
			}
		}

		this.lastTurnError = undefined;
		this.canRetry = false;
		this.lastUserPrompt = trimmed;

		if (this.isRunning) {
			this.appendUserMessage(trimmed, 'turn_steer');
			this.pendingOptimisticUserText = trimmed;
			this.emitState();
			await this.client.sendCommand({ type: 'steer', message: trimmed });
			return;
		}

		if (!trimmed.startsWith('/')) {
			this.appendUserMessage(trimmed, 'turn_start');
			this.pendingOptimisticUserText = trimmed;
			this.emitState();
		}

		const response = await this.client.sendCommand<{ agentInvoked?: boolean }>({
			type: 'prompt',
			message: trimmed,
		});

		if (response && response.agentInvoked === false) {
			this.pendingOptimisticUserText = undefined;
			await this.refreshRuntimeState();
		}
	}

	private async handleLocalSlashCommand(trimmed: string): Promise<boolean> {
		const spaceIdx = trimmed.indexOf(' ');
		const cmd = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
		const arg = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim();

		switch (cmd) {
			case '/new':
			case '/clear':
				await this.startNewSession();
				return true;
			case '/rename':
				if (!arg) {
					// Forward bare `/rename` to OMP so it auto-generates a title!
					return false;
				}
				await this.renameSession(arg);
				return true;
			case '/resume':
				if (arg) {
					await this.resumeSession(arg);
				} else {
					this.refreshSessionList();
					this.status = 'picking_session';
					this.emitState();
				}
				return true;
			case '/compact':
				if (arg && /^(remote|snapcompact|handoff|shake|smolscan|soft)\b/i.test(arg)) {
					// Forward specialized OMP compact modes straight to OMP!
					return false;
				}
				await this.compactSession(arg || undefined);
				return true;
			case '/followup':
				if (!arg) {
					this.pushNotice('info', 'Usage: /followup <message>');
					return true;
				}
				await this.sendFollowUp(arg);
				return true;
			case '/help':
				this.appendAssistantMessage(
					[
						'### OMP GUI Commands & Shortcuts',
						'- **Shift+Tab**: Cycle between Default and Plan mode',
						'- **`!<command>`**: Run a shell command directly via OMP bash',
						'- **`/plan [on|off|prompt]`**: Toggle read-only planning mode',
						'- **`/goal <objective>`**: Start OMP autonomous goal mode (`show`, `pause`, `resume`, `drop`)',
						'- **`/loop [count|duration] [prompt]`**: Run a recurring OMP loop (`/loop off` to stop)',
						'- **`/modelpreset [list|save|switch|clear] [name]`**: Manage saved OMP model presets',
						'- **`/advisor [on|off|status]`**: Toggle the OMP advisor runtime',
						'- **`/followup <message>`**: Queue a follow-up prompt after the active turn',
						'- **`/new`, `/clear`, `/rename <title>`, `/resume`, `/compact`**: Session controls',
						'- Type `/` to search all available OMP built-in, extension, and custom commands.',
					].join('\n')
				);
				this.emitState();
				return true;
			default:
				return false;
		}
	}

	private async sendFollowUp(message: string): Promise<void> {
		if (!this.client) {
			return;
		}
		this.appendUserMessage(message, 'turn_steer');
		this.pendingOptimisticUserText = message;
		this.emitState();
		await this.client.sendCommand({ type: 'follow_up', message });
		await this.refreshRuntimeState();
	}

	private async runDirectBash(command: string): Promise<void> {
		if (!command || !this.client) {
			return;
		}
		const now = Date.now();
		const id = `omp-bash-${++this.nextEntrySeq}`;
		const entry: PublicEffectEntry = {
			id,
			sessionId: this.ompState.sessionId ?? '',
			createdAt: now,
			updatedAt: now,
			generationStatus: 'in_progress',
			type: 'effect',
			title: `! ${clipText(command, 72)}`,
			detail: {
				kind: 'execute',
				toolName: 'bash',
				display: {
					summary: `! ${command}`,
					statusText: 'running',
				},
				input: { command },
			},
			state: { status: 'running' },
		};
		this.history.push(entry);
		this.emitState();

		try {
			const res = await this.client.sendCommand<OmpBashResultData>(
				{ type: 'bash', command },
				0
			);
			const durationMs = Math.max(0, Date.now() - now);
			const exitCode = res?.exitCode ?? 0;
			const outputText = res?.output ?? '';
			entry.generationStatus = 'completed';
			entry.updatedAt = Date.now();
			if (res?.cancelled) {
				entry.detail.display.statusText = 'cancelled';
				entry.state = {
					status: 'cancelled',
					reason: 'Cancelled',
					outputText: outputText || undefined,
					durationMs,
				};
			} else if (exitCode !== 0) {
				entry.detail.display.statusText = `exit ${exitCode}`;
				entry.state = {
					status: 'failed',
					error: { message: `Command exited with status ${exitCode}` },
					output: res,
					outputText: outputText || undefined,
					durationMs,
				};
			} else {
				entry.detail.display.statusText = 'completed';
				entry.state = {
					status: 'completed',
					output: res,
					outputText: outputText || undefined,
					durationMs,
				};
			}
			this.emitState();
			void this.refreshRuntimeState();
		} catch (err) {
			entry.generationStatus = 'completed';
			entry.detail.display.statusText = 'failed';
			entry.state = {
				status: 'failed',
				error: { message: formatErrorMessage(err) },
				durationMs: Math.max(0, Date.now() - now),
			};
			entry.updatedAt = Date.now();
			this.emitState();
		}
	}

	private async interruptTurn(): Promise<void> {
		if (!this.client) {
			return;
		}
		if (this.retrying) {
			await this.client.sendCommand({ type: 'abort_retry' });
		}
		await this.client.sendCommand({ type: 'abort' });
		this.isRunning = false;
		this.retrying = undefined;
		this.closeStreamingEntries();
		this.emitState();
	}

	private async retryTurn(): Promise<void> {
		if (!this.lastUserPrompt || this.isRunning) {
			return;
		}
		await this.sendPrompt(this.lastUserPrompt);
	}

	private async setModel(modelAlias: string, reasoningEffort?: string): Promise<void> {
		if (!this.client) {
			return;
		}
		const currentKey = this.ompState.model
			? modelKey(this.ompState.model.provider, this.ompState.model.id)
			: '';

		if (modelAlias && modelAlias !== currentKey) {
			const { provider, modelId } = splitModelKey(modelAlias);
			await this.client.sendCommand({
				type: 'set_model',
				provider,
				modelId,
			});
		}

		if (reasoningEffort && reasoningEffort !== this.ompState.thinkingLevel) {
			await this.client.sendCommand({
				type: 'set_thinking_level',
				level: reasoningEffort,
			});
		}

		await this.refreshRuntimeState();
	}

	private async setExecutionMode(modeName: string): Promise<void> {
		const wantsPlan = modeName === 'plan';
		if (Boolean(this.ompState.planModeEnabled) === wantsPlan) {
			return;
		}
		await this.sendSlashCommand(wantsPlan ? '/plan on' : '/plan off');
	}

	private async cycleMode(): Promise<void> {
		const nextMode = this.ompState.planModeEnabled ? 'default' : 'plan';
		await this.setExecutionMode(nextMode);
	}

	private async setConfigOption(configId: string, value: string | boolean): Promise<void> {
		if (!this.client) {
			return;
		}

		switch (configId) {
			case 'auto_compaction': {
				const enabled = Boolean(value);
				await this.client.sendCommand({ type: 'set_auto_compaction', enabled });
				this.ompState = { ...this.ompState, autoCompactionEnabled: enabled };
				this.emitState();
				await this.refreshRuntimeState();
				return;
			}
			case 'fast_mode': {
				const enabled = Boolean(value);
				await this.client.sendCommand({ type: 'set_fast_mode', enabled });
				await this.refreshRuntimeState();
				return;
			}
			case 'slow_mode': {
				const enabled = Boolean(value);
				await this.client.sendCommand({ type: 'set_slow_mode', enabled });
				await this.refreshRuntimeState();
				return;
			}
			case 'advisor': {
				await this.sendSlashCommand(value ? '/advisor on' : '/advisor off');
				return;
			}
			case 'extended_context': {
				await this.sendSlashCommand(
					value ? '/extended-context on' : '/extended-context off'
				);
				return;
			}
			case 'model_preset': {
				const presetName = typeof value === 'string' ? value.trim() : '';
				if (!presetName || presetName === '__none__') {
					await this.sendSlashCommand('/modelpreset clear');
				} else {
					await this.sendSlashCommand(`/modelpreset switch ${presetName}`);
				}
				return;
			}
			case 'steering_mode': {
				if (value === 'one-at-a-time' || value === 'all') {
					await this.client.sendCommand({ type: 'set_steering_mode', mode: value });
					await this.refreshRuntimeState();
				}
				return;
			}
		}
	}

	private async sendSlashCommand(command: string): Promise<void> {
		if (!this.client) {
			return;
		}
		await this.client.sendCommand({ type: 'prompt', message: command });
		await this.refreshRuntimeState();
	}

	private refreshSessionList(emit: boolean = true): void {
		const lister = this.options.sessionLister ?? listOmpSessions;
		const sessions = lister({
			cwd: this.parsedArgs.cwd,
			sessionDir: this.parsedArgs.sessionDir,
			profile: this.parsedArgs.profile,
			env: this.options.env,
		});
		this.storedSessionsById.clear();
		for (const item of sessions) {
			this.storedSessionsById.set(item.id, item);
		}
		this.sessionList = sessions.map(toPublicOmpSession);
		if (emit) {
			this.emitState();
		}
	}

	private resolveSessionTarget(
		sessionIdOrPath: string
	): { filePath: string; title?: string | null } | undefined {
		const query = sessionIdOrPath.trim();
		if (!query) {
			return undefined;
		}

		const lookupStored = (): OmpStoredSession | undefined => {
			const exact = this.storedSessionsById.get(query);
			if (exact) {
				return exact;
			}
			const lower = query.toLowerCase();
			for (const candidate of this.storedSessionsById.values()) {
				if (candidate.id.toLowerCase().startsWith(lower)) {
					return candidate;
				}
			}
			return undefined;
		};

		let stored = lookupStored();
		if (!stored) {
			this.refreshSessionList(false);
			stored = lookupStored();
		}
		if (stored) {
			return { filePath: stored.filePath, title: stored.title };
		}

		const candidatePath = path.isAbsolute(query)
			? query
			: path.resolve(this.parsedArgs.cwd, query);
		try {
			if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
				return { filePath: candidatePath };
			}
		} catch {
			// Ignore filesystem errors for non-path queries.
		}

		return undefined;
	}

	private async resumeSession(sessionId: string): Promise<void> {
		if (!this.client) {
			return;
		}
		const resolved = this.resolveSessionTarget(sessionId);
		if (!resolved) {
			this.pushNotice('error', `Could not find a saved OMP session matching "${sessionId.trim()}".`);
			return;
		}

		const result = await this.client.sendCommand<{ cancelled?: boolean }>({
			type: 'switch_session',
			sessionPath: resolved.filePath,
		});
		if (result?.cancelled) {
			return;
		}

		this.resetConversationState();
		if (resolved.title) {
			this.sessionTitle = resolved.title;
		}
		await this.syncInitialSessionState();
		this.status = 'ready';
		this.emitState();
	}

	private async startNewSession(): Promise<void> {
		if (!this.client) {
			return;
		}
		const result = await this.client.sendCommand<{ cancelled?: boolean }>({
			type: 'new_session',
		});
		if (result?.cancelled) {
			return;
		}
		this.resetConversationState();
		this.sessionTitle = '';
		await this.syncInitialSessionState();
		this.status = 'ready';
		this.emitState();
	}

	private async renameSession(title: string): Promise<void> {
		const trimmed = title.trim();
		if (!trimmed || !this.client) {
			return;
		}
		await this.client.sendCommand({ type: 'set_session_name', name: trimmed });
		this.sessionTitle = trimmed;
		this.emitState();
	}

	private async compactSession(extraInstructions?: string): Promise<void> {
		if (!this.client) {
			return;
		}
		this.startCompactionCheckpoint('manual');
		try {
			const res = await this.client.sendCommand<{
				summary?: string;
				tokensBefore?: number;
			}>(
				{
					type: 'compact',
					...(extraInstructions ? { customInstructions: extraInstructions } : {}),
				},
				0
			);
			this.finishCompactionCheckpoint({ result: res });
			await this.refreshRuntimeState();
		} catch (err) {
			this.finishCompactionCheckpoint({ errorMessage: formatErrorMessage(err) });
			throw err;
		}
	}

	private startCompactionCheckpoint(reason?: string): void {
		const now = Date.now();
		const entry: PublicCheckpointEntry = {
			id: `omp-compact-${++this.nextEntrySeq}`,
			sessionId: this.ompState.sessionId ?? '',
			createdAt: now,
			updatedAt: now,
			generationStatus: 'in_progress',
			type: 'checkpoint',
			kind: 'compaction',
			message: reason === 'manual' ? 'Compacting conversation…' : 'Auto-compacting context…',
		};
		this.activeCompactionEntry = entry;
		this.history.push(entry);
		this.emitState();
	}

	private finishCompactionCheckpoint(payload: {
		result?: { summary?: string; tokensBefore?: number } | null;
		aborted?: boolean;
		errorMessage?: string;
	}): void {
		const now = Date.now();
		let entry = this.activeCompactionEntry;
		if (!entry) {
			entry = {
				id: `omp-compact-${++this.nextEntrySeq}`,
				sessionId: this.ompState.sessionId ?? '',
				createdAt: now,
				updatedAt: now,
				generationStatus: 'completed',
				type: 'checkpoint',
				kind: 'compaction',
				message: 'Context compacted',
			};
			this.history.push(entry);
		}
		entry.generationStatus = 'completed';
		entry.updatedAt = now;
		if (payload.errorMessage) {
			entry.message = `Compaction failed: ${payload.errorMessage}`;
		} else if (payload.aborted) {
			entry.message = 'Compaction cancelled';
		} else if (payload.result?.summary) {
			entry.message = payload.result.summary;
		} else {
			entry.message = 'Context compacted';
		}
		this.activeCompactionEntry = undefined;
		this.emitState();
	}

	private rebuildHistoryFromMessages(messages: readonly OmpMessage[]): void {
		this.history = [];
		this.toolCallsById.clear();
		this.toolCallStartTime.clear();
		this.activeAssistantEntry = undefined;
		this.activeThinkingEntry = undefined;

		for (const msg of messages) {
			if (msg.role === 'user') {
				const text = extractTextFromBlocks(msg.content).trim();
				if (text) {
					this.appendUserMessage(text, 'turn_start', msg.timestamp);
				}
			} else if (msg.role === 'assistant') {
				if (Array.isArray(msg.content)) {
					for (const block of msg.content) {
						if (block.type === 'thinking') {
							const t =
								typeof block.thinking === 'string'
									? block.thinking
									: typeof block.text === 'string'
										? block.text
										: '';
							if (t) {
								const ts = msg.timestamp ?? Date.now();
								this.history.push({
									id: `omp-think-${++this.nextEntrySeq}`,
									sessionId: this.ompState.sessionId ?? '',
									createdAt: ts,
									updatedAt: ts,
									generationStatus: 'completed',
									type: 'reasoning',
									text: t,
								});
							}
						} else if (block.type === 'text' && typeof block.text === 'string' && block.text) {
							this.appendAssistantMessage(block.text, msg.timestamp);
						} else if (
							block.type === 'toolCall' &&
							typeof block.id === 'string' &&
							typeof block.name === 'string'
						) {
							const toolArgs = isRecord(block.arguments) ? block.arguments : undefined;
							this.upsertToolCall(block.id, block.name, toolArgs, 'running');
						}
					}
				} else if (typeof msg.content === 'string' && msg.content.trim()) {
					this.appendAssistantMessage(msg.content, msg.timestamp);
				}
			} else if (msg.role === 'toolResult' && msg.toolCallId && msg.toolName) {
				const entry = this.upsertToolCall(msg.toolCallId, msg.toolName, undefined, 'running');
				const outputText = extractTextFromBlocks(msg.content);
				const isError = Boolean(msg.isError);
				const args =
					entry.detail.input && typeof entry.detail.input === 'object'
						? (entry.detail.input as Record<string, unknown>)
						: undefined;
				const locations = extractLocationsFromTool(args, msg.details);
				if (locations) {
					entry.detail.locations = locations;
				}
				const diffs = extractDiffsFromTool(msg.toolName, args, msg.details);
				if (diffs) {
					entry.detail.diffs = diffs;
				}
				entry.generationStatus = 'completed';
				entry.detail.display.statusText = isError ? 'failed' : 'completed';
				entry.state = isError
					? {
							status: 'failed',
							error: { message: outputText || `${msg.toolName} failed.` },
							output: msg.details,
							outputText: outputText || undefined,
						}
					: {
							status: 'completed',
							output: msg.details,
							outputText: outputText || undefined,
						};
			} else if (msg.role === 'bashExecution') {
				this.appendBashMessageAsEffect(msg);
			} else if (msg.role === 'compactionSummary' || msg.role === 'branchSummary') {
				const summary = msg.summary || extractTextFromBlocks(msg.content);
				this.appendCheckpoint(
					msg.role === 'compactionSummary' ? 'compaction' : 'branch',
					summary || 'Context summarized',
					msg.timestamp
				);
			}
		}
	}

	private appendUserMessage(
		text: string,
		source: 'turn_start' | 'turn_steer',
		timestamp: number = Date.now()
	): void {
		this.closeStreamingEntries();
		const content: ContentBlock[] = [{ type: 'text', text }];
		this.history.push({
			id: `omp-user-${++this.nextEntrySeq}`,
			sessionId: this.ompState.sessionId ?? '',
			createdAt: timestamp,
			updatedAt: timestamp,
			generationStatus: 'completed',
			type: 'message',
			role: 'user',
			content,
			source,
		});
	}

	private appendAssistantMessage(text: string, timestamp: number = Date.now()): void {
		this.closeStreamingEntries();
		this.history.push({
			id: `omp-asst-${++this.nextEntrySeq}`,
			sessionId: this.ompState.sessionId ?? '',
			createdAt: timestamp,
			updatedAt: timestamp,
			generationStatus: 'completed',
			type: 'message',
			role: 'assistant',
			content: [{ type: 'text', text }],
		});
	}

	private appendBashMessageAsEffect(msg: OmpMessage): void {
		const ts = msg.timestamp ?? Date.now();
		const command = msg.command || 'bash';
		const outputText = msg.output || extractTextFromBlocks(msg.content);
		const exitCode = msg.exitCode ?? 0;
		const failed = Boolean(msg.isError) || exitCode !== 0;
		const state: EffectState = msg.cancelled
			? { status: 'cancelled', reason: 'Cancelled', outputText: outputText || undefined }
			: failed
				? {
						status: 'failed',
						error: { message: `Exit code ${exitCode}` },
						outputText: outputText || undefined,
					}
				: { status: 'completed', outputText: outputText || undefined };

		this.history.push({
			id: `omp-bash-${++this.nextEntrySeq}`,
			sessionId: this.ompState.sessionId ?? '',
			createdAt: ts,
			updatedAt: ts,
			generationStatus: 'completed',
			type: 'effect',
			title: `! ${clipText(command, 72)}`,
			detail: {
				kind: 'execute',
				toolName: 'bash',
				display: {
					summary: `! ${command}`,
					statusText: msg.cancelled ? 'cancelled' : failed ? `exit ${exitCode}` : 'completed',
				},
				input: { command },
			},
			state,
		});
	}

	private appendCheckpoint(
		kind: string,
		message: string,
		timestamp: number = Date.now()
	): void {
		this.history.push({
			id: `omp-cp-${++this.nextEntrySeq}`,
			sessionId: this.ompState.sessionId ?? '',
			createdAt: timestamp,
			updatedAt: timestamp,
			generationStatus: 'completed',
			type: 'checkpoint',
			kind,
			message,
		});
	}

	private ensureAssistantEntry(): PublicMessageEntry {
		if (!this.activeAssistantEntry) {
			const now = Date.now();
			const entry: PublicMessageEntry = {
				id: `omp-asst-${++this.nextEntrySeq}`,
				sessionId: this.ompState.sessionId ?? '',
				createdAt: now,
				updatedAt: now,
				generationStatus: 'in_progress',
				type: 'message',
				role: 'assistant',
				content: [{ type: 'text', text: '' }],
			};
			this.activeAssistantEntry = entry;
			this.history.push(entry);
		}
		return this.activeAssistantEntry;
	}

	private ensureThinkingEntry(): PublicReasoningEntry {
		if (!this.activeThinkingEntry) {
			const now = Date.now();
			const entry: PublicReasoningEntry = {
				id: `omp-think-${++this.nextEntrySeq}`,
				sessionId: this.ompState.sessionId ?? '',
				createdAt: now,
				updatedAt: now,
				generationStatus: 'in_progress',
				type: 'reasoning',
				text: '',
			};
			this.activeThinkingEntry = entry;
			this.history.push(entry);
		}
		return this.activeThinkingEntry;
	}

	private closeAssistantStream(): void {
		if (this.activeAssistantEntry) {
			this.activeAssistantEntry.generationStatus = 'completed';
			this.activeAssistantEntry.updatedAt = Date.now();
			this.activeAssistantEntry = undefined;
		}
	}

	private closeThinkingStream(): void {
		if (this.activeThinkingEntry) {
			this.activeThinkingEntry.generationStatus = 'completed';
			this.activeThinkingEntry.updatedAt = Date.now();
			this.activeThinkingEntry = undefined;
		}
	}

	private closeStreamingEntries(): void {
		this.closeAssistantStream();
		this.closeThinkingStream();
	}

	private resetConversationState(): void {
		this.history = [];
		this.toolCallsById.clear();
		this.toolCallStartTime.clear();
		this.cancelAllPendingUi('Session switched.');
		this.activeAssistantEntry = undefined;
		this.activeThinkingEntry = undefined;
		this.activeCompactionEntry = undefined;
		this.pendingOptimisticUserText = undefined;
		this.isRunning = false;
		this.canRetry = false;
		this.lastTurnError = undefined;
		this.retrying = undefined;
		this.statsData = undefined;
	}

	private deriveModels(): { models: ModelConfigView[]; activeModel?: ModelConfigView } {
		const active = this.ompState.model;
		const activeAlias = active ? modelKey(active.provider, active.id) : undefined;
		const currentThinking = this.ompState.thinkingLevel ?? '';
		const activeThinkingLevels =
			Array.isArray(this.ompState.thinkingLevels) && this.ompState.thinkingLevels.length > 0
				? [...this.ompState.thinkingLevels]
				: active?.thinking?.efforts
					? [...active.thinking.efforts]
					: [];

		const list: OmpModelInfo[] = [...this.availableModels];
		if (
			active &&
			!list.some((m) => m.provider === active.provider && m.id === active.id)
		) {
			list.unshift(active);
		}

		const models: ModelConfigView[] = list.map((m) => {
			const alias = modelKey(m.provider, m.id);
			const isCurrent = alias === activeAlias;
			const displayName = m.name ? `${m.name} (${m.provider})` : alias;
			const efforts = isCurrent
				? activeThinkingLevels
				: Array.isArray(m.thinking?.efforts)
					? [...m.thinking.efforts]
					: [];
			return {
				name: m.id,
				alias,
				displayName,
				thinking: isCurrent ? currentThinking : m.thinking?.defaultLevel ?? '',
				thinkingLevels: efforts,
				supportsImages: Array.isArray(m.input) ? m.input.includes('image') : false,
			};
		});

		const activeModel = activeAlias
			? models.find((m) => m.alias === activeAlias) ?? models[0]
			: models[0];

		return { models, activeModel };
	}

	private deriveModes(): {
		policies: ApprovalPolicySummary[];
		activePolicy: ApprovalPolicySummary;
	} {
		const policies: ApprovalPolicySummary[] = [
			{
				name: 'default',
				displayName: 'Default',
				description: 'Standard OMP coding mode',
				safety: 'neutral',
			},
			{
				name: 'plan',
				displayName: 'Plan',
				description: 'Read-only planning mode that drafts a plan before editing code',
				safety: 'safe',
			},
		];
		const activePolicy = this.ompState.planModeEnabled ? policies[1] : policies[0];
		return { policies, activePolicy };
	}

	private deriveConfigOptions(): HarnessConfigOption[] {
		const options: HarnessConfigOption[] = [];

		options.push({
			id: 'auto_compaction',
			name: 'Auto-compact',
			description: 'Automatically compact context when approaching the compaction threshold',
			category: 'context',
			type: 'boolean',
			currentValue: Boolean(this.ompState.autoCompactionEnabled),
		});

		const advisorModels = (this.ompState.advisors ?? [])
			.map((a) => (a.model?.id ? `${a.name}: ${a.model.id}` : a.name))
			.join(', ');
		options.push({
			id: 'advisor',
			name: 'Advisor',
			description: advisorModels
				? `Passive turn reviewer (${advisorModels})`
				: 'Enable the OMP advisor runtime to review turns',
			category: 'runtime',
			type: 'boolean',
			currentValue: Boolean(this.ompState.advisorEnabled),
		});

		options.push({
			id: 'extended_context',
			name: 'Extended context',
			description: 'Enable extended context window for supported models',
			category: 'context',
			type: 'boolean',
			currentValue: Boolean(this.ompState.extendedContextEnabled),
		});

		if (this.ompState.fastModeSupported || this.ompState.fastModeEnabled) {
			options.push({
				id: 'fast_mode',
				name: 'Fast',
				description: 'Use priority/fast inference tier',
				category: 'speed',
				type: 'boolean',
				currentValue: Boolean(this.ompState.fastModeEnabled),
			});
		}

		if (this.ompState.slowModeSupported || this.ompState.slowModeEnabled) {
			options.push({
				id: 'slow_mode',
				name: 'Slow',
				description: 'Use flex / low-priority inference tier',
				category: 'speed',
				type: 'boolean',
				currentValue: Boolean(this.ompState.slowModeEnabled),
			});
		}

		const presets = this.ompState.modelPresets;
		if (presets && Array.isArray(presets.names) && presets.names.length > 0) {
			options.push({
				id: 'model_preset',
				name: 'Preset',
				description: 'Switch saved OMP model preset',
				category: 'model',
				type: 'select',
				currentValue: presets.active ?? '__none__',
				options: [
					{ value: '__none__', name: 'None' },
					...presets.names.map((name) => ({ value: name, name })),
				],
			});
		}

		if (this.ompState.steeringMode) {
			options.push({
				id: 'steering_mode',
				name: 'Steering',
				description: 'How queued steering messages are delivered during a turn',
				category: 'runtime',
				type: 'select',
				currentValue:
					this.ompState.steeringMode === 'all' ? 'all' : 'one-at-a-time',
				options: [
					{ value: 'one-at-a-time', name: 'One at a time' },
					{ value: 'all', name: 'All at once' },
				],
			});
		}

		return options;
	}

	private derivePlans(): HarnessPlan[] {
		const phases = this.ompState.todoPhases;
		if (!Array.isArray(phases) || phases.length === 0) {
			return [];
		}

		const multiPhase = phases.length > 1;
		const entries: HarnessPlanEntry[] = [];
		for (const phase of phases) {
			if (!phase || !Array.isArray(phase.tasks)) {
				continue;
			}
			for (const task of phase.tasks) {
				if (!task || typeof task.content !== 'string') {
					continue;
				}
				const content =
					multiPhase && phase.name
						? `[${phase.name}] ${task.content}`
						: task.content;
				entries.push({
					content,
					priority: task.priority,
					status: normalizeTodoStatus(task.status),
				});
			}
		}

		if (entries.length === 0) {
			return [];
		}

		return [
			{
				id: 'omp-todos',
				type: 'items',
				entries,
			},
		];
	}

	private deriveStatusBadges(): HarnessStatusBadge[] {
		const badges: HarnessStatusBadge[] = [];

		if (this.ompState.planModeEnabled) {
			badges.push({
				id: 'plan',
				label: 'Plan',
				tone: 'accent',
				title: 'OMP Plan mode is active (read-only planning)',
			});
		}

		const goal = this.ompState.goal;
		if (goal && typeof goal === 'object') {
			const objective =
				(typeof goal.objective === 'string' && goal.objective) ||
				(typeof goal.title === 'string' && goal.title) ||
				'Active';
			const paused = Boolean(goal.paused) || goal.status === 'paused';
			badges.push({
				id: 'goal',
				label: paused ? `Goal (paused)` : `Goal: ${clipText(objective, 28)}`,
				tone: paused ? 'warning' : 'accent',
				title: `OMP Goal: ${objective}`,
			});
		}

		const loop = this.ompState.loop;
		if (loop && typeof loop === 'object' && loop.active !== false) {
			const iter = typeof loop.iteration === 'number' ? loop.iteration : undefined;
			const maxIter = typeof loop.maxIterations === 'number' ? loop.maxIterations : undefined;
			const label =
				iter !== undefined
					? maxIter !== undefined
						? `Loop ${iter}/${maxIter}`
						: `Loop #${iter}`
					: loop.paused
						? 'Loop (paused)'
						: 'Loop';
			badges.push({
				id: 'loop',
				label,
				tone: loop.paused ? 'warning' : 'accent',
				title: typeof loop.prompt === 'string' ? `OMP Loop: ${loop.prompt}` : 'OMP Loop active',
			});
		}

		if (this.ompState.modelPresets?.active) {
			badges.push({
				id: 'preset',
				label: `Preset: ${this.ompState.modelPresets.active}`,
				tone: 'neutral',
				title: `Active OMP model preset: ${this.ompState.modelPresets.active}`,
			});
		}

		if (this.ompState.fastModeActive) {
			badges.push({
				id: 'fast',
				label: 'Fast',
				tone: 'accent',
				title: 'Fast priority tier active',
			});
		}

		const queuedCount = this.ompState.queuedMessageCount ?? 0;
		if (queuedCount > 0) {
			badges.push({
				id: 'queued',
				label: `Queued: ${queuedCount}`,
				tone: 'warning',
				title: `${queuedCount} queued message(s) waiting to deliver`,
			});
		}

		if (
			typeof this.ompState.tokensPerSecond === 'number' &&
			Number.isFinite(this.ompState.tokensPerSecond) &&
			this.ompState.tokensPerSecond > 0
		) {
			badges.push({
				id: 'tps',
				label: `${Math.round(this.ompState.tokensPerSecond)} tok/s`,
				tone: 'neutral',
				title: 'Recent decode throughput',
			});
		}

		return badges;
	}

	private buildStatsSnapshot(): { stats?: AgentStatsSnapshot; contextWindow: number } {
		const contextUsage = this.ompState.contextUsage ?? this.statsData?.contextUsage;
		const contextWindow =
			contextUsage?.contextWindow ?? this.ompState.model?.contextWindow ?? 0;
		const contextTokens = contextUsage?.tokens ?? 0;
		const tokens = this.statsData?.tokens;

		if (contextWindow <= 0 && contextTokens <= 0 && !tokens) {
			return { stats: undefined, contextWindow: 0 };
		}

		return {
			contextWindow,
			stats: {
				steps: this.statsData?.assistantMessages ?? 0,
				sessionPromptTokens: tokens?.input ?? contextTokens,
				sessionCompletionTokens: tokens?.output ?? 0,
				sessionCachedTokens: tokens?.cacheRead ?? 0,
				toolCallsAgreed: this.statsData?.toolCalls ?? 0,
				toolCallsRejected: 0,
				toolCallsFailed: 0,
				toolCallsSucceeded: this.statsData?.toolResults ?? 0,
				contextTokens,
				lastTurnPromptTokens: 0,
				lastTurnCompletionTokens: 0,
				lastTurnCachedTokens: 0,
				lastTurnDuration: 0,
				tokensPerSecond: this.ompState.tokensPerSecond ?? 0,
			},
		};
	}

	private buildUiState(): HarnessUiState {
		const { models, activeModel } = this.deriveModels();
		const { policies, activePolicy } = this.deriveModes();
		const configOptions = this.deriveConfigOptions();
		const plans = this.derivePlans();
		const statusBadges = this.deriveStatusBadges();
		const { stats, contextWindow } = this.buildStatsSnapshot();
		const costAmount = this.statsData?.cost;
		const usageCost =
			typeof costAmount === 'number' && Number.isFinite(costAmount) && costAmount > 0
				? { amount: costAmount, currency: 'USD' }
				: undefined;

		const title = this.sessionTitle || 'OMP';

		return {
			harnessId: this.id,
			displayName: 'OMP',
			settingsQuery: 'omvs.omp.executablePath',
			composerPlaceholder: 'Ask OMP… (/ for commands, ! for bash, Shift+Tab for Plan mode)',
			modeLabel: 'Mode (Shift+Tab to cycle)',
			status: this.status,
			cwd: this.parsedArgs.cwd,
			sessionId: this.ompState.sessionId,
			title,
			history: [...this.history],
			isRunning: this.isRunning,
			canRetry: this.canRetry,
			lastTurnError: this.lastTurnError,
			retrying: this.retrying,
			activeCallbacks: [...this.activeCallbacks],
			models,
			activeModel,
			approvalPolicies: policies,
			activeApprovalPolicy: activePolicy,
			agents: [],
			commands: this.commands,
			builtinCommands: [...BUILTIN_OMP_COMMANDS],
			skills: [],
			stats,
			contextWindow,
			usageCost,
			statusBadges: statusBadges.length > 0 ? statusBadges : undefined,
			plans: plans.length > 0 ? plans : undefined,
			configOptions: configOptions.length > 0 ? configOptions : undefined,
			capabilities: {
				canForkSession: false,
				canRenameSession: true,
				canCycleMode: true,
				supportsSteer: true,
			},
			validationWarnings: [],
			notices: [...this.notices],
			sessionList: this.sessionList,
			errorMessage: this.errorMessage,
			hasUnderlyingTerminal: this.options.hasUnderlyingTerminal,
		};
	}

	private pushNotice(level: HarnessNotice['level'], message: string): void {
		this.notices = [
			...this.notices,
			{
				id: `omp-notice-${++this.nextNoticeSeq}`,
				level,
				message,
			},
		];
		this.emitState();
	}

	private formatStartupError(err: unknown, stderrTail: string): string {
		if (isSpawnNotFoundError(err)) {
			const configured = this.options.executablePath?.trim();
			const target = configured ? `"${configured}"` : '`omp`';
			return [
				`Could not start ${target}.`,
				'Make sure the OMP CLI (`omp`) is installed and available on your PATH,',
				'or set `omvs.omp.executablePath` in VS Code Settings.',
			].join('\n');
		}

		const base = formatErrorMessage(err);
		return stderrTail ? `${base}\n\n${stderrTail}` : base;
	}

	private emitState(): void {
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

	private async teardownClient(): Promise<void> {
		this.unsubEvent?.();
		this.unsubEvent = undefined;
		this.unsubExit?.();
		this.unsubExit = undefined;

		const client = this.client;
		this.client = undefined;
		if (client) {
			await client.dispose();
		}
	}
}

export const ompHarnessDefinition: HarnessDefinition = {
	id: 'omp',
	displayName: 'OMP',
	commandNames: ['omp'],
	executablePathSetting: 'omp.executablePath',
	extraArgsSetting: 'omp.extraArgs',
	shouldInterceptArgs: isInteractiveOmpInvocation,
	createSession: (options) => new OmpSession(options),
};
