import type {
	HarnessAction,
	HarnessAuthDetails,
	HarnessAuthMethod,
	HarnessConfigOption,
	HarnessConfigSelectChoice,
	HarnessNotice,
	HarnessPlan,
	HarnessUiState,
	HarnessUiStatus,
	HarnessUsageCost,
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
	EffectDiff,
	EffectLocation,
	EffectState,
	ElicitationFieldOption,
	ElicitationFormField,
	ModelConfigView,
	PublicCallbackEntry,
	PublicCheckpointEntry,
	PublicEffectEntry,
	PublicHistoryEntry,
	PublicMessageEntry,
	PublicReasoningEntry,
	PublicSession,
} from '../vibe/wireTypes';
import {
	ACP_ERR_AUTH_REQUIRED,
	AcpClient,
	AcpRpcError,
	type AcpClientOptions,
} from './acpClient';
import type {
	AcpAgentCapabilities,
	AcpAuthMethod,
	AcpAuthStatusResponse,
	AcpAvailableCommand,
	AcpConfigSelectGroup,
	AcpConfigSelectOption,
	AcpContentBlock,
	AcpElicitationCreateParams,
	AcpElicitationCreateResponse,
	AcpElicitationSchema,
	AcpInitializeResponse,
	AcpJsonSchemaProperty,
	AcpPermissionOption,
	AcpPromptResponse,
	AcpRequestPermissionParams,
	AcpRequestPermissionResponse,
	AcpSessionConfigOption,
	AcpSessionForkResponse,
	AcpSessionInfo,
	AcpSessionListResponse,
	AcpSessionModelState,
	AcpSessionModeState,
	AcpSessionNewResponse,
	AcpSessionSetupResponse,
	AcpSessionUpdate,
	AcpSetConfigOptionResponse,
	AcpSetTitleResponse,
	AcpToolCallContentItem,
	AcpToolCallUpdatePayload,
} from './acpWireTypes';
import {
	buildAcpSpawnArgs,
	isInteractiveAntigravityInvocation,
	parseAntigravityArgs,
	type ParsedAntigravityArgs,
} from './antigravityArgs';

const EMIT_COALESCE_MS = 32;
const ACP_PROTOCOL_VERSION = 1;
const MAX_SESSION_LIST_PAGES = 50;

const BUILTIN_ANTIGRAVITY_COMMANDS: readonly CommandSummary[] = [
	{ name: 'new', description: 'Start a new Antigravity session' },
	{ name: 'clear', description: 'Clear conversation and start fresh' },
	{ name: 'fork', description: 'Fork current conversation into a parallel session' },
	{ name: 'rename', description: 'Rename the current session', inputHint: '<title>' },
	{ name: 'resume', description: 'Browse or resume a previous session', inputHint: '[session-id]' },
	{ name: 'usage', description: 'Show session token usage, context, and account quota' },
	{ name: 'help', description: 'Show available commands' },
];

export interface AntigravitySessionOptions extends HarnessCreateSessionOptions {
	readonly createClient?: (options: AcpClientOptions) => AcpClient;
}

interface PendingPermission {
	readonly callbackId: string;
	readonly toolCallId: string;
	readonly options: AcpPermissionOption[];
	readonly resolve: (response: AcpRequestPermissionResponse) => void;
}

interface PendingElicitation {
	readonly callbackId: string;
	readonly resolve: (response: AcpElicitationCreateResponse) => void;
}

interface SessionOpenRequest {
	readonly mode: ParsedAntigravityArgs['mode'];
	readonly resumeSessionId?: string;
	readonly includeInitialPrompt: boolean;
}

function isSelectGroup(
	item: AcpConfigSelectOption | AcpConfigSelectGroup
): item is AcpConfigSelectGroup {
	return 'group' in item && Array.isArray(item.options);
}

function flattenSelectOptions(
	items: ReadonlyArray<AcpConfigSelectOption | AcpConfigSelectGroup>
): HarnessConfigSelectChoice[] {
	const result: HarnessConfigSelectChoice[] = [];
	for (const item of items) {
		if (isSelectGroup(item)) {
			for (const opt of item.options) {
				result.push({
					value: opt.value,
					name: opt.name,
					description: opt.description ?? undefined,
					group: item.name,
				});
			}
		} else {
			result.push({
				value: item.value,
				name: item.name,
				description: item.description ?? undefined,
			});
		}
	}
	return result;
}

function extractContentBlockText(block: AcpContentBlock | undefined | null): string {
	if (!block) {
		return '';
	}
	switch (block.type) {
		case 'text':
			return block.text;
		case 'image':
			return `[Image${block.mimeType ? `: ${block.mimeType}` : ''}]`;
		case 'audio':
			return `[Audio${block.mimeType ? `: ${block.mimeType}` : ''}]`;
		case 'resource_link':
			return `[Resource: ${block.title ?? block.name ?? block.uri}]`;
		case 'resource':
			return block.resource.text ?? `[Resource: ${block.resource.uri}]`;
		default:
			return '';
	}
}

function modeSafety(modeId: string): string {
	const normalized = modeId.toLowerCase();
	if (normalized === 'auto' || normalized === 'accept-edits' || normalized === 'accept_edits') {
		return 'smart';
	}
	if (normalized === 'yolo' || normalized === 'bypass' || normalized === 'dangerously-skip-permissions') {
		return 'yolo';
	}
	return 'neutral';
}

function mapPermissionKindToDecisionType(kind: string): ApprovalDecisionType {
	switch (kind) {
		case 'allow_once':
			return 'approve';
		case 'allow_always':
			return 'approve_permanently';
		case 'reject_once':
		case 'reject_always':
			return 'deny';
		default:
			return 'approve';
	}
}

function formatRawOutput(raw: unknown): string {
	if (raw === undefined || raw === null) {
		return '';
	}
	if (typeof raw === 'string') {
		return raw;
	}
	try {
		return JSON.stringify(raw, null, 2);
	} catch {
		return String(raw);
	}
}

function parseElicitationSchema(schema: AcpElicitationSchema | undefined): ElicitationFormField[] {
	if (!schema || typeof schema !== 'object' || !schema.properties) {
		return [];
	}
	const requiredSet = new Set(Array.isArray(schema.required) ? schema.required : []);
	const fields: ElicitationFormField[] = [];

	for (const [name, prop] of Object.entries(schema.properties)) {
		if (!prop || typeof prop !== 'object') {
			continue;
		}
		fields.push(parseSingleSchemaField(name, prop, requiredSet.has(name)));
	}

	return fields;
}

function parseSingleSchemaField(
	name: string,
	prop: AcpJsonSchemaProperty,
	required: boolean
): ElicitationFormField {
	const title = prop.title?.trim() || name;
	const description = prop.description?.trim() || undefined;

	if (prop.type === 'array' && prop.items) {
		const options = extractEnumOptions(prop.items.enum, undefined, prop.items.anyOf ?? prop.items.oneOf);
		return {
			name,
			title,
			description,
			fieldType: 'multi_enum',
			required,
			defaultValue: prop.default,
			options,
		};
	}

	const enumOptions = extractEnumOptions(prop.enum, prop.enumNames, prop.oneOf);
	if (enumOptions.length > 0) {
		return {
			name,
			title,
			description,
			fieldType: 'enum',
			required,
			defaultValue: prop.default,
			options: enumOptions,
		};
	}

	if (prop.type === 'boolean') {
		return {
			name,
			title,
			description,
			fieldType: 'boolean',
			required,
			defaultValue: prop.default,
		};
	}

	if (prop.type === 'integer' || prop.type === 'number') {
		return {
			name,
			title,
			description,
			fieldType: prop.type,
			required,
			defaultValue: prop.default,
			minimum: prop.minimum,
			maximum: prop.maximum,
		};
	}

	return {
		name,
		title,
		description,
		fieldType: 'string',
		required,
		defaultValue: prop.default,
		minLength: prop.minLength,
		maxLength: prop.maxLength,
		format: prop.format,
	};
}

function extractEnumOptions(
	enumValues: unknown[] | undefined,
	enumNames: string[] | undefined,
	oneOf: Array<{ const: unknown; title?: string }> | undefined
): ElicitationFieldOption[] {
	if (Array.isArray(oneOf) && oneOf.length > 0) {
		return oneOf.map((entry) => {
			const val = String(entry.const);
			return {
				value: val,
				label: entry.title?.trim() || val,
			};
		});
	}
	if (Array.isArray(enumValues) && enumValues.length > 0) {
		return enumValues.map((val, idx) => {
			const strVal = String(val);
			return {
				value: strVal,
				label: enumNames?.[idx]?.trim() || strVal,
			};
		});
	}
	return [];
}

function parseTimestampMs(isoOrNumber: string | number | null | undefined): number {
	if (typeof isoOrNumber === 'number' && Number.isFinite(isoOrNumber)) {
		return isoOrNumber;
	}
	if (typeof isoOrNumber === 'string' && isoOrNumber.trim().length > 0) {
		const parsed = Date.parse(isoOrNumber);
		if (!Number.isNaN(parsed)) {
			return parsed;
		}
	}
	return Date.now();
}

export class AntigravitySession implements HarnessSession {
	public readonly id = 'antigravity' as const;

	private readonly parsedArgs: ParsedAntigravityArgs;
	private readonly listeners = new Set<(state: HarnessUiState) => void>();
	private client: AcpClient | undefined;
	private clientUnsubscribers: Array<() => void> = [];

	private status: HarnessUiStatus = 'connecting';
	private agentCapabilities: AcpAgentCapabilities | undefined;
	private authMethods: AcpAuthMethod[] = [];
	private authDetails: HarnessAuthDetails | undefined;
	private pendingOpenAfterAuth: SessionOpenRequest | undefined;

	private sessionId: string | undefined;
	private sessionTitle: string | undefined;
	private history: PublicHistoryEntry[] = [];
	private entrySeq = 0;
	private activeUserMessageId: string | undefined;
	private activeAssistantMessageId: string | undefined;
	private activeThoughtMessageId: string | undefined;
	private lastLocalUserPrompt: string | undefined;
	private isReplayingHistory = false;

	private readonly toolCallsById = new Map<string, PublicEffectEntry>();
	private readonly toolCallStartTime = new Map<string, number>();
	private readonly plansById = new Map<string, HarnessPlan>();

	private configOptions: AcpSessionConfigOption[] = [];
	private sessionModes: AcpSessionModeState | undefined;
	private sessionModels: AcpSessionModelState | undefined;
	private commands: CommandSummary[] = [];

	private contextUsed = 0;
	private contextWindow = 0;
	private usageCost: HarnessUsageCost | undefined;

	private activePromptCount = 0;
	private isRunning = false;
	private canRetry = false;
	private lastPromptText: string | undefined;
	private lastTurnError: string | undefined;

	private activeCallbacks: PublicCallbackEntry[] = [];
	private readonly pendingPermissions = new Map<string, PendingPermission>();
	private readonly pendingElicitations = new Map<string, PendingElicitation>();
	private callbackSeq = 0;

	private notices: HarnessNotice[] = [];
	private noticeSeq = 0;
	private sessionList: PublicSession[] | undefined;
	private errorMessage: string | undefined;

	private emitTimer: ReturnType<typeof setTimeout> | undefined;
	private disposed = false;

	constructor(private readonly options: AntigravitySessionOptions) {
		this.parsedArgs = parseAntigravityArgs(options.args, options.cwd);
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
				this.handleInterruptTurn();
				return;
			}
			case 'retryTurn': {
				await this.handleRetryTurn();
				return;
			}
			case 'setModel': {
				await this.handleSetModel(action.modelAlias, action.reasoningEffort);
				return;
			}
			case 'setApprovalPolicy': {
				await this.handleSetMode(action.policyName);
				return;
			}
			case 'setConfigOption': {
				await this.handleSetConfigOption(action.configId, action.value);
				return;
			}
			case 'cycleMode': {
				await this.handleCycleMode();
				return;
			}
			case 'answerApproval': {
				this.handleAnswerApproval(action);
				return;
			}
			case 'answerElicitation': {
				this.handleAnswerElicitation(action);
				return;
			}
			case 'listSessions': {
				await this.handleListSessions();
				return;
			}
			case 'resumeSession': {
				await this.switchSession({
					mode: 'resume',
					resumeSessionId: action.sessionId,
					includeInitialPrompt: false,
				});
				return;
			}
			case 'newSession': {
				await this.switchSession({
					mode: 'new',
					includeInitialPrompt: false,
				});
				return;
			}
			case 'forkSession': {
				await this.handleForkSession(action.sessionId);
				return;
			}
			case 'renameSession': {
				await this.handleRenameSession(action.title, action.sessionId);
				return;
			}
			case 'compactSession': {
				const extra = action.extraInstructions?.trim();
				await this.handleSendPrompt(extra ? `/compact ${extra}` : '/compact');
				return;
			}
			case 'clearHistory': {
				await this.switchSession({
					mode: 'new',
					includeInitialPrompt: false,
				});
				return;
			}
			case 'authenticate': {
				await this.handleAuthenticate(action.methodId, action.apiKey);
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
			case 'setAgent':
			case 'answerQuestion':
			case 'reloadConfig':
			case 'resolveTrust':
				return;
		}
	}

	public async dispose(): Promise<void> {
		if (this.disposed) {
			return;
		}
		this.disposed = true;
		this.clearTimers();
		this.cancelAllPendingInteractions();
		await this.teardownClient();
		this.listeners.clear();
	}

	private async connectAndOpen(openRequest: SessionOpenRequest): Promise<void> {
		this.cancelAllPendingInteractions();
		await this.teardownClient();
		if (this.disposed) {
			return;
		}

		this.status = 'connecting';
		this.errorMessage = undefined;
		this.authDetails = undefined;
		this.pendingOpenAfterAuth = undefined;
		this.resetSessionState();
		this.flushEmit();

		const spawnArgs = buildAcpSpawnArgs(this.parsedArgs, this.options.extraArgs);
		const clientOptions: AcpClientOptions = {
			cwd: this.parsedArgs.cwd,
			executablePath: this.options.executablePath,
			spawnArgs,
		};
		const client = this.options.createClient
			? this.options.createClient(clientOptions)
			: new AcpClient(clientOptions);
		this.client = client;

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
			this.cancelAllPendingInteractions();
			const stderr = client.getStderrTail();
			const detail = stderr ? `\n${stderr}` : '';
			this.status = 'error';
			this.isRunning = false;
			this.activePromptCount = 0;
			this.errorMessage = `Antigravity CLI ACP backend exited unexpectedly (code=${String(code)}, signal=${String(signal)}).${detail}`;
			this.flushEmit();
		});
		this.clientUnsubscribers = [offNotify, offExit];

		try {
			await client.start();
			if (this.disposed || this.client !== client) {
				return;
			}

			const initResponse = await client.request<AcpInitializeResponse>('initialize', {
				protocolVersion: ACP_PROTOCOL_VERSION,
				clientInfo: {
					name: 'omvs',
					title: 'OMVS',
					version: this.options.extensionVersion,
				},
				clientCapabilities: {
					elicitation: { form: {} },
					plan: {},
					session: {
						notices: {},
						compaction: {},
						configOptions: { boolean: {} },
					},
				},
			});

			if (this.disposed || this.client !== client) {
				return;
			}

			this.agentCapabilities = initResponse.agentCapabilities;
			this.authMethods = initResponse.authMethods ?? [];

			// Check auth status upfront if supported by the agent.
			if (this.agentCapabilities?.auth?.status) {
				try {
					const authStatus = await client.request<AcpAuthStatusResponse>('auth/status', {});
					if (authStatus.state === 'unauthenticated' && this.authMethods.length > 0) {
						this.enterNeedsAuth(openRequest, 'Sign in to start an Antigravity CLI session.');
						return;
					}
				} catch {
					// Proceed to session setup; if auth is required, -32000 will be caught below.
				}
			}

			await this.openSessionOnClient(client, openRequest);
		} catch (err) {
			if (this.disposed || this.client !== client) {
				return;
			}
			if (this.isAuthRequiredError(err)) {
				this.enterNeedsAuth(
					openRequest,
					err instanceof Error ? err.message : 'Authentication required.'
				);
				return;
			}
			this.status = 'error';
			this.errorMessage = this.formatStartupError(err, client);
			this.flushEmit();
		}
	}

	private async switchSession(openRequest: SessionOpenRequest): Promise<void> {
		if (!this.client || !this.client.isAlive) {
			await this.connectAndOpen(openRequest);
			return;
		}

		const client = this.client;
		const previousSessionId = this.sessionId;
		this.cancelAllPendingInteractions();

		if (previousSessionId && this.agentCapabilities?.sessionCapabilities?.close) {
			try {
				await client.request('session/close', { sessionId: previousSessionId }, 1500);
			} catch {
				// Ignore close errors when switching sessions.
			}
		}

		this.status = 'connecting';
		this.errorMessage = undefined;
		this.resetSessionState();
		this.flushEmit();

		try {
			await this.openSessionOnClient(client, openRequest);
		} catch (err) {
			if (this.disposed || this.client !== client) {
				return;
			}
			if (this.isAuthRequiredError(err)) {
				this.enterNeedsAuth(
					openRequest,
					err instanceof Error ? err.message : 'Authentication required.'
				);
				return;
			}
			this.status = 'error';
			this.errorMessage = this.formatStartupError(err, client);
			this.flushEmit();
		}
	}

	private async openSessionOnClient(
		client: AcpClient,
		openRequest: SessionOpenRequest
	): Promise<void> {
		const setupBaseParams = this.buildSessionSetupBaseParams();

		let targetResumeId: string | undefined = openRequest.resumeSessionId;
		if (openRequest.mode === 'continue' && this.agentCapabilities?.sessionCapabilities?.list) {
			try {
				const sessions = await this.fetchAllSessions(client);
				this.sessionList = sessions.map((s) => this.toPublicSession(s));
				if (sessions.length > 0) {
					targetResumeId = sessions[0].sessionId;
					this.sessionTitle = sessions[0].title?.trim() || undefined;
				}
			} catch (err) {
				if (this.isAuthRequiredError(err)) {
					throw err;
				}
				// Fall back to starting a new session if listing fails.
			}
		}

		let setupResponse: AcpSessionSetupResponse;
		if (targetResumeId) {
			if (this.agentCapabilities?.loadSession) {
				this.sessionId = targetResumeId;
				this.isReplayingHistory = true;
				try {
					setupResponse = await client.request<AcpSessionSetupResponse>(
						'session/load',
						{
							sessionId: targetResumeId,
							...setupBaseParams,
						},
						0
					);
				} finally {
					this.isReplayingHistory = false;
					this.closeStreamingEntries();
				}
			} else if (this.agentCapabilities?.sessionCapabilities?.resume) {
				this.sessionId = targetResumeId;
				setupResponse = await client.request<AcpSessionSetupResponse>(
					'session/resume',
					{
						sessionId: targetResumeId,
						...setupBaseParams,
					}
				);
			} else {
				const created = await client.request<AcpSessionNewResponse>(
					'session/new',
					setupBaseParams
				);
				this.sessionId = created.sessionId;
				setupResponse = created;
			}
		} else {
			const created = await client.request<AcpSessionNewResponse>(
				'session/new',
				setupBaseParams
			);
			this.sessionId = created.sessionId;
			setupResponse = created;
		}

		if (this.disposed || this.client !== client) {
			return;
		}

		this.applySessionSetupState(setupResponse);
		await this.applyInitialCliOverrides(client);

		if (this.disposed || this.client !== client) {
			return;
		}

		this.status = 'ready';
		this.errorMessage = undefined;
		this.authDetails = undefined;
		this.flushEmit();

		if (openRequest.includeInitialPrompt && this.parsedArgs.initialPrompt) {
			void this.handleSendPrompt(this.parsedArgs.initialPrompt);
		}
	}

	private buildSessionSetupBaseParams(): Record<string, unknown> {
		const params: Record<string, unknown> = {
			cwd: this.parsedArgs.cwd,
			mcpServers: [],
		};
		if (
			this.parsedArgs.addDirs.length > 0 &&
			this.agentCapabilities?.sessionCapabilities?.additionalDirectories
		) {
			params.additionalDirectories = [...this.parsedArgs.addDirs];
		}
		return params;
	}

	private applySessionSetupState(response: AcpSessionSetupResponse): void {
		if (response.sessionId) {
			this.sessionId = response.sessionId;
		}
		if (Array.isArray(response.configOptions)) {
			this.configOptions = response.configOptions;
		}
		if (response.modes) {
			this.sessionModes = response.modes;
		}
		if (response.models) {
			this.sessionModels = response.models;
		}
		if (Array.isArray(response.availableCommands)) {
			this.commands = this.mapAvailableCommands(response.availableCommands);
		}
	}

	private async applyInitialCliOverrides(client: AcpClient): Promise<void> {
		if (!this.sessionId) {
			return;
		}
		if (this.parsedArgs.model) {
			const modelOpt = this.findConfigOption('model');
			if (modelOpt && modelOpt.type === 'select') {
				const matched = this.matchSelectValue(modelOpt, this.parsedArgs.model);
				if (matched && matched !== modelOpt.currentValue) {
					await this.sendSetConfigOption(client, modelOpt.id, matched);
				}
			}
		}
		if (this.parsedArgs.effort) {
			const thoughtOpt = this.findConfigOption('thought_level');
			if (thoughtOpt && thoughtOpt.type === 'select') {
				const matched = this.matchSelectValue(thoughtOpt, this.parsedArgs.effort);
				if (matched && matched !== thoughtOpt.currentValue) {
					await this.sendSetConfigOption(client, thoughtOpt.id, matched);
				}
			}
		}
		if (this.parsedArgs.executionMode) {
			const modeOpt = this.findConfigOption('mode');
			if (modeOpt && modeOpt.type === 'select') {
				const matched = this.matchSelectValue(modeOpt, this.parsedArgs.executionMode);
				if (matched && matched !== modeOpt.currentValue) {
					await this.sendSetConfigOption(client, modeOpt.id, matched);
				}
			} else if (this.sessionModes) {
				const matchedMode = this.sessionModes.availableModes.find(
					(m) =>
						m.id.toLowerCase() === this.parsedArgs.executionMode?.toLowerCase() ||
						m.name.toLowerCase() === this.parsedArgs.executionMode?.toLowerCase()
				);
				if (matchedMode && matchedMode.id !== this.sessionModes.currentModeId) {
					try {
						await client.request('session/set_mode', {
							sessionId: this.sessionId,
							modeId: matchedMode.id,
						});
						this.sessionModes = {
							...this.sessionModes,
							currentModeId: matchedMode.id,
						};
					} catch {
						// Best-effort startup mode override.
					}
				}
			}
		}
	}

	private matchSelectValue(
		option: Extract<AcpSessionConfigOption, { type: 'select' }>,
		requested: string
	): string | undefined {
		const lower = requested.trim().toLowerCase();
		const flat = flattenSelectOptions(option.options);
		const exact = flat.find(
			(item) => item.value.toLowerCase() === lower || item.name.toLowerCase() === lower
		);
		if (exact) {
			return exact.value;
		}
		const partial = flat.find(
			(item) =>
				item.value.toLowerCase().includes(lower) || item.name.toLowerCase().includes(lower)
		);
		return partial?.value;
	}

	private async handleAuthenticate(methodId: string, apiKey?: string): Promise<void> {
		if (!this.client || !this.client.isAlive) {
			return;
		}
		const client = this.client;
		const nextOpen = this.pendingOpenAfterAuth ?? {
			mode: this.parsedArgs.mode,
			resumeSessionId: this.parsedArgs.resumeSessionId,
			includeInitialPrompt: true,
		};

		if (this.authDetails) {
			this.authDetails = { ...this.authDetails, isAuthenticating: true };
			this.flushEmit();
		}

		try {
			const params: Record<string, unknown> = { methodId };
			if (apiKey && apiKey.trim().length > 0) {
				params._meta = { apiKey: apiKey.trim() };
			}
			await client.request('authenticate', params, 0);

			if (this.disposed || this.client !== client) {
				return;
			}

			this.pendingOpenAfterAuth = undefined;
			this.authDetails = undefined;
			this.status = 'connecting';
			this.flushEmit();

			await this.openSessionOnClient(client, nextOpen);
		} catch (err) {
			if (this.disposed || this.client !== client) {
				return;
			}
			if (this.authDetails) {
				this.authDetails = { ...this.authDetails, isAuthenticating: false };
			}
			this.pushNotice(
				'error',
				`Authentication failed: ${err instanceof Error ? err.message : String(err)}`
			);
		}
	}

	private enterNeedsAuth(openRequest: SessionOpenRequest, message?: string): void {
		this.pendingOpenAfterAuth = openRequest;
		this.status = 'needs_auth';
		const methods: HarnessAuthMethod[] = this.authMethods.map((m) => ({
			id: m.id,
			name: m.name,
			description: m.description ?? undefined,
			type: m.type,
		}));
		this.authDetails = {
			methods,
			message:
				message ||
				'Sign in to Antigravity CLI to continue. You can also authenticate in a terminal via "agy acp --login".',
			isAuthenticating: false,
		};
		this.flushEmit();
	}

	private async handleServerRequest(method: string, rawParams: unknown): Promise<unknown> {
		if (method === 'session/request_permission') {
			return this.handlePermissionRequest(rawParams as AcpRequestPermissionParams);
		}
		if (method === 'elicitation/create') {
			return this.handleElicitationRequest(rawParams as AcpElicitationCreateParams);
		}
		throw new Error(`Unsupported ACP client request "${method}".`);
	}

	private handlePermissionRequest(
		params: AcpRequestPermissionParams
	): Promise<AcpRequestPermissionResponse> {
		const toolCall = params?.toolCall;
		const options = Array.isArray(params?.options) ? params.options : [];
		if (!toolCall || typeof toolCall.toolCallId !== 'string') {
			return Promise.resolve({ outcome: { outcome: 'cancelled' } });
		}

		// Per ACP spec, apply toolCall update before showing the permission prompt.
		const effectEntry = this.upsertToolCall(toolCall, false);
		const callbackId = `acp-perm-${++this.callbackSeq}`;
		const now = Date.now();

		effectEntry.state = {
			status: 'blocked',
			callbackId,
			outputText: 'outputText' in effectEntry.state ? effectEntry.state.outputText : undefined,
		};
		effectEntry.updatedAt = now;

		const choices: ApprovalDecisionType[] = options.map((opt) =>
			mapPermissionKindToDecisionType(opt.kind)
		);

		const callbackEntry: PublicCallbackEntry = {
			id: `entry-cb-${callbackId}`,
			sessionId: this.sessionId ?? params.sessionId ?? '',
			createdAt: now,
			updatedAt: now,
			generationStatus: 'in_progress',
			type: 'callback',
			callbackId,
			title: effectEntry.title,
			detail: {
				kind: 'approval',
				effect: { ...effectEntry.detail },
				choices,
				permissionOptions: options.map((opt) => ({
					optionId: opt.optionId,
					name: opt.name,
					kind: opt.kind,
				})),
				relatedEntryId: effectEntry.id,
			},
			state: { status: 'open' },
		};

		return new Promise<AcpRequestPermissionResponse>((resolve) => {
			this.pendingPermissions.set(callbackId, {
				callbackId,
				toolCallId: toolCall.toolCallId,
				options,
				resolve,
			});
			this.activeCallbacks = [...this.activeCallbacks, callbackEntry];
			this.flushEmit();
		});
	}

	private handleElicitationRequest(
		params: AcpElicitationCreateParams
	): Promise<AcpElicitationCreateResponse> {
		if (!params || params.mode !== 'form') {
			return Promise.resolve({ action: 'cancel' });
		}

		const callbackId = `acp-elicit-${++this.callbackSeq}`;
		const now = Date.now();
		const fields = parseElicitationSchema(params.requestedSchema);

		const callbackEntry: PublicCallbackEntry = {
			id: `entry-cb-${callbackId}`,
			sessionId: this.sessionId ?? params.sessionId ?? '',
			createdAt: now,
			updatedAt: now,
			generationStatus: 'in_progress',
			type: 'callback',
			callbackId,
			title: params.message || 'Input requested',
			detail: {
				kind: 'elicitation',
				message: params.message || 'Please provide the requested details:',
				fields,
				relatedEntryId: params.toolCallId ?? null,
			},
			state: { status: 'open' },
		};

		return new Promise<AcpElicitationCreateResponse>((resolve) => {
			this.pendingElicitations.set(callbackId, {
				callbackId,
				resolve,
			});
			this.activeCallbacks = [...this.activeCallbacks, callbackEntry];
			this.flushEmit();
		});
	}

	private handleAnswerApproval(
		action: Extract<HarnessAction, { type: 'answerApproval' }>
	): void {
		const pending = this.pendingPermissions.get(action.callbackId);
		if (!pending) {
			return;
		}
		this.pendingPermissions.delete(action.callbackId);
		this.activeCallbacks = this.activeCallbacks.filter(
			(cb) => cb.callbackId !== action.callbackId
		);

		let selectedOption: AcpPermissionOption | undefined;
		if (action.optionId) {
			selectedOption = pending.options.find((opt) => opt.optionId === action.optionId);
		}
		if (!selectedOption) {
			const preferredKinds: string[] =
				action.decisionType === 'approve_permanently' ||
				action.decisionType === 'approve_for_session'
					? ['allow_always', 'allow_once']
					: action.decisionType === 'deny' || action.decisionType === 'cancel_turn'
						? ['reject_once', 'reject_always']
						: ['allow_once', 'allow_always'];
			for (const kind of preferredKinds) {
				selectedOption = pending.options.find((opt) => opt.kind === kind);
				if (selectedOption) {
					break;
				}
			}
		}

		const effectEntry = this.toolCallsById.get(pending.toolCallId);
		if (effectEntry && effectEntry.state.status === 'blocked') {
			const isReject =
				!selectedOption ||
				selectedOption.kind === 'reject_once' ||
				selectedOption.kind === 'reject_always';
			effectEntry.state = isReject
				? { status: 'cancelled', reason: selectedOption?.name ?? 'Denied by user' }
				: {
						status: 'running',
						outputText: effectEntry.state.outputText,
					};
			effectEntry.updatedAt = Date.now();
		}

		if (selectedOption) {
			pending.resolve({
				outcome: { outcome: 'selected', optionId: selectedOption.optionId },
			});
		} else {
			pending.resolve({ outcome: { outcome: 'cancelled' } });
		}

		this.flushEmit();
	}

	private handleAnswerElicitation(
		action: Extract<HarnessAction, { type: 'answerElicitation' }>
	): void {
		const pending = this.pendingElicitations.get(action.callbackId);
		if (!pending) {
			return;
		}
		this.pendingElicitations.delete(action.callbackId);
		this.activeCallbacks = this.activeCallbacks.filter(
			(cb) => cb.callbackId !== action.callbackId
		);

		if (action.action === 'accept') {
			pending.resolve({
				action: 'accept',
				content: action.content ?? {},
			});
		} else {
			pending.resolve({
				action: action.action,
			});
		}

		this.flushEmit();
	}

	private handleNotification(method: string, rawParams: unknown): void {
		if (this.disposed) {
			return;
		}
		const params = (rawParams ?? {}) as Record<string, unknown>;

		if (method === 'auth/status_update') {
			const state = typeof params.state === 'string' ? params.state : undefined;
			if (state === 'unauthenticated' && this.status === 'ready' && this.authMethods.length > 0) {
				this.enterNeedsAuth(
					{
						mode: this.sessionId ? 'resume' : 'new',
						resumeSessionId: this.sessionId,
						includeInitialPrompt: false,
					},
					'Antigravity CLI session requires re-authentication.'
				);
			}
			return;
		}

		if (method !== 'session/update') {
			return;
		}

		const updateSessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined;
		if (updateSessionId && this.sessionId && updateSessionId !== this.sessionId) {
			return;
		}

		const update = params.update as AcpSessionUpdate | undefined;
		if (!update || typeof update.sessionUpdate !== 'string') {
			return;
		}

		this.applySessionUpdate(update);
	}

	private applySessionUpdate(update: AcpSessionUpdate): void {
		switch (update.sessionUpdate) {
			case 'user_message_chunk': {
				const text = extractContentBlockText(update.content);
				if (!text) {
					return;
				}
				// Deduplicate live echo of the prompt we already appended locally.
				if (
					!this.isReplayingHistory &&
					this.lastLocalUserPrompt !== undefined &&
					text.trim() === this.lastLocalUserPrompt.trim()
				) {
					this.lastLocalUserPrompt = undefined;
					return;
				}
				this.closeNonUserStreamingEntries();
				this.appendMessageChunk('user', text, update.messageId ?? undefined);
				this.scheduleEmit();
				return;
			}
			case 'agent_message_chunk': {
				const text = extractContentBlockText(update.content);
				if (!text) {
					return;
				}
				this.closeThoughtStream();
				this.activeUserMessageId = undefined;
				this.appendMessageChunk('assistant', text, update.messageId ?? undefined);
				this.scheduleEmit();
				return;
			}
			case 'agent_thought_chunk': {
				const text = extractContentBlockText(update.content);
				if (!text) {
					return;
				}
				this.activeUserMessageId = undefined;
				this.closeAssistantStream();
				this.appendThoughtChunk(text, update.messageId ?? undefined);
				this.scheduleEmit();
				return;
			}
			case 'tool_call': {
				this.closeStreamingEntries();
				this.upsertToolCall(update, true);
				this.scheduleEmit();
				return;
			}
			case 'tool_call_update': {
				this.upsertToolCall(update, false);
				this.scheduleEmit();
				return;
			}
			case 'plan': {
				const entries = Array.isArray(update.entries) ? update.entries : [];
				if (entries.length === 0) {
					this.plansById.delete('default');
				} else {
					this.plansById.set('default', {
						id: 'default',
						type: 'items',
						entries: entries.map((e) => ({
							content: e.content,
							priority: e.priority,
							status: e.status,
						})),
					});
				}
				this.flushEmit();
				return;
			}
			case 'plan_update': {
				const plan = update.plan;
				if (!plan || !plan.planId) {
					return;
				}
				if (plan.type === 'items') {
					if (plan.entries.length === 0) {
						this.plansById.delete(plan.planId);
					} else {
						this.plansById.set(plan.planId, {
							id: plan.planId,
							type: 'items',
							entries: plan.entries.map((e) => ({
								content: e.content,
								priority: e.priority,
								status: e.status,
							})),
						});
					}
				} else if (plan.type === 'markdown') {
					this.plansById.set(plan.planId, {
						id: plan.planId,
						type: 'markdown',
						content: plan.content,
						path: plan.path ?? null,
					});
				}
				this.flushEmit();
				return;
			}
			case 'plan_removed': {
				if (update.planId) {
					this.plansById.delete(update.planId);
					this.flushEmit();
				}
				return;
			}
			case 'available_commands_update': {
				this.commands = this.mapAvailableCommands(update.availableCommands ?? []);
				this.flushEmit();
				return;
			}
			case 'config_option_update': {
				this.configOptions = Array.isArray(update.configOptions)
					? update.configOptions
					: [];
				this.flushEmit();
				return;
			}
			case 'current_mode_update': {
				if (this.sessionModes) {
					this.sessionModes = {
						...this.sessionModes,
						currentModeId: update.currentModeId,
					};
				}
				this.configOptions = this.configOptions.map((opt) =>
					(opt.id === 'mode' || opt.category === 'mode') && opt.type === 'select'
						? { ...opt, currentValue: update.currentModeId }
						: opt
				);
				this.flushEmit();
				return;
			}
			case 'session_info_update': {
				if (typeof update.title === 'string') {
					const trimmed = update.title.trim();
					this.sessionTitle = trimmed.length > 0 ? trimmed : undefined;
					this.flushEmit();
				} else if (update.title === null) {
					this.sessionTitle = undefined;
					this.flushEmit();
				}
				return;
			}
			case 'usage_update': {
				if (typeof update.used === 'number') {
					this.contextUsed = update.used;
				}
				if (typeof update.size === 'number') {
					this.contextWindow = update.size;
				}
				this.usageCost =
					update.cost && typeof update.cost.amount === 'number'
						? { amount: update.cost.amount, currency: update.cost.currency }
						: undefined;
				this.scheduleEmit();
				return;
			}
			case 'notice': {
				const level: HarnessNotice['level'] =
					update.severity === 'error'
						? 'error'
						: update.severity === 'warning'
							? 'warning'
							: 'info';
				const message = update.description
					? `${update.title}: ${update.description}`
					: update.title;
				this.pushNotice(level, message);
				return;
			}
			case 'compaction_update': {
				this.upsertCompactionEntry(
					update.compactionId,
					update.status,
					update.summary,
					update.error
				);
				this.flushEmit();
				return;
			}
			case 'compaction_summary_chunk': {
				const text = extractContentBlockText(update.content);
				if (text) {
					this.appendCompactionSummary(update.compactionId, text);
					this.scheduleEmit();
				}
				return;
			}
		}
	}

	private appendMessageChunk(role: 'user' | 'assistant', text: string, messageId?: string): void {
		const now = Date.now();
		const targetKey = role === 'user' ? this.activeUserMessageId : this.activeAssistantMessageId;

		let entry: PublicMessageEntry | undefined;
		if (messageId) {
			const existing = this.history.find(
				(item): item is PublicMessageEntry =>
					item.type === 'message' && item.role === role && item.id === `msg-${role}-${messageId}`
			);
			entry = existing;
		} else if (targetKey) {
			const last = this.history[this.history.length - 1];
			if (
				last &&
				last.type === 'message' &&
				last.role === role &&
				last.id === targetKey &&
				last.generationStatus === 'in_progress'
			) {
				entry = last;
			}
		}

		if (entry) {
			const firstBlock = entry.content[0];
			if (firstBlock && firstBlock.type === 'text') {
				firstBlock.text += text;
			} else {
				entry.content.push({ type: 'text', text });
			}
			entry.updatedAt = now;
			return;
		}

		const id = messageId ? `msg-${role}-${messageId}` : `msg-${role}-${++this.entrySeq}`;
		const created: PublicMessageEntry = {
			id,
			sessionId: this.sessionId ?? '',
			createdAt: now,
			updatedAt: now,
			generationStatus: 'in_progress',
			type: 'message',
			role,
			content: [{ type: 'text', text }],
		};
		this.history.push(created);
		if (role === 'user') {
			this.activeUserMessageId = id;
		} else {
			this.activeAssistantMessageId = id;
		}
	}

	private appendThoughtChunk(text: string, messageId?: string): void {
		const now = Date.now();
		let entry: PublicReasoningEntry | undefined;

		if (messageId) {
			entry = this.history.find(
				(item): item is PublicReasoningEntry =>
					item.type === 'reasoning' && item.id === `thought-${messageId}`
			);
		} else if (this.activeThoughtMessageId) {
			const last = this.history[this.history.length - 1];
			if (
				last &&
				last.type === 'reasoning' &&
				last.id === this.activeThoughtMessageId &&
				last.generationStatus === 'in_progress'
			) {
				entry = last;
			}
		}

		if (entry) {
			entry.text += text;
			entry.updatedAt = now;
			return;
		}

		const id = messageId ? `thought-${messageId}` : `thought-${++this.entrySeq}`;
		const created: PublicReasoningEntry = {
			id,
			sessionId: this.sessionId ?? '',
			createdAt: now,
			updatedAt: now,
			generationStatus: 'in_progress',
			type: 'reasoning',
			text,
		};
		this.history.push(created);
		this.activeThoughtMessageId = id;
	}

	private upsertToolCall(
		payload: AcpToolCallUpdatePayload,
		isCreate: boolean
	): PublicEffectEntry {
		const now = Date.now();
		let entry = this.toolCallsById.get(payload.toolCallId);

		if (!entry) {
			const kind = payload.kind ?? 'other';
			const toolName = payload.name ?? payload.kind ?? 'tool';
			const title = payload.title ?? toolName;
			entry = {
				id: `tool-${payload.toolCallId}`,
				sessionId: this.sessionId ?? '',
				createdAt: now,
				updatedAt: now,
				generationStatus: 'in_progress',
				type: 'effect',
				title,
				toolCallId: payload.toolCallId,
				detail: {
					kind,
					toolName,
					display: {
						summary: title,
						statusText: payload.status ?? 'pending',
					},
					input: payload.rawInput ?? undefined,
					locations: payload.locations ? [...payload.locations] : undefined,
				},
				state: { status: 'pending' },
			};
			this.toolCallsById.set(payload.toolCallId, entry);
			this.toolCallStartTime.set(payload.toolCallId, now);
			this.history.push(entry);
		}

		if (typeof payload.title === 'string' && payload.title.length > 0) {
			entry.title = payload.title;
			entry.detail.display.summary = payload.title;
		}
		if (typeof payload.name === 'string' && payload.name.length > 0) {
			entry.detail.toolName = payload.name;
		}
		if (typeof payload.kind === 'string' && payload.kind.length > 0) {
			entry.detail.kind = payload.kind;
		}
		if (payload.rawInput !== undefined && payload.rawInput !== null) {
			entry.detail.input = payload.rawInput;
		}
		if (Array.isArray(payload.locations)) {
			entry.detail.locations = payload.locations.map((loc): EffectLocation => ({
				path: loc.path,
				line: loc.line ?? null,
			}));
		}

		let extractedOutputText =
			'outputText' in entry.state && typeof entry.state.outputText === 'string'
				? entry.state.outputText
				: '';

		if (Array.isArray(payload.content)) {
			const { text, diffs } = this.extractToolCallContent(payload.content);
			if (text.length > 0) {
				extractedOutputText = text;
			}
			if (diffs.length > 0) {
				entry.detail.diffs = diffs;
			} else if (isCreate) {
				entry.detail.diffs = undefined;
			}
		}

		if (payload.rawOutput !== undefined && payload.rawOutput !== null && !extractedOutputText) {
			extractedOutputText = formatRawOutput(payload.rawOutput);
		}

		const hasOpenPermission = [...this.pendingPermissions.values()].some(
			(p) => p.toolCallId === payload.toolCallId
		);

		const status = payload.status ?? (isCreate ? 'pending' : undefined);
		if (status && !hasOpenPermission) {
			entry.detail.display.statusText = status;
			const startedAt = this.toolCallStartTime.get(payload.toolCallId);
			const durationMs = startedAt ? Math.max(0, now - startedAt) : undefined;
			entry.state = this.buildEffectState(status, extractedOutputText, payload.rawOutput, durationMs);
			if (status === 'completed' || status === 'failed') {
				entry.generationStatus = 'completed';
			}
		} else if (extractedOutputText) {
			if (entry.state.status === 'running' || entry.state.status === 'blocked') {
				entry.state = { ...entry.state, outputText: extractedOutputText };
			} else if (entry.state.status === 'completed' || entry.state.status === 'failed') {
				entry.state = { ...entry.state, outputText: extractedOutputText };
			}
		}

		entry.updatedAt = now;
		return entry;
	}

	private extractToolCallContent(
		items: readonly AcpToolCallContentItem[]
	): { text: string; diffs: EffectDiff[] } {
		const textParts: string[] = [];
		const diffs: EffectDiff[] = [];

		for (const item of items) {
			if (item.type === 'content') {
				const chunk = extractContentBlockText(item.content);
				if (chunk) {
					textParts.push(chunk);
				}
			} else if (item.type === 'diff') {
				diffs.push({
					path: item.path,
					oldText: item.oldText ?? null,
					newText: item.newText,
				});
			} else if (item.type === 'session') {
				textParts.push(`[Subagent session: ${item.sessionId}]`);
			}
		}

		return {
			text: textParts.join('\n'),
			diffs,
		};
	}

	private buildEffectState(
		status: string,
		outputText: string,
		rawOutput: unknown,
		durationMs?: number
	): EffectState {
		switch (status) {
			case 'pending':
				return { status: 'pending' };
			case 'in_progress':
				return { status: 'running', outputText: outputText || undefined };
			case 'completed':
				return {
					status: 'completed',
					output: rawOutput,
					outputText: outputText || undefined,
					durationMs,
				};
			case 'failed':
				return {
					status: 'failed',
					error: {
						message: outputText || 'Tool execution failed.',
					},
					output: rawOutput,
					outputText: outputText || undefined,
					durationMs,
				};
			default:
				return { status: 'running', outputText: outputText || undefined };
		}
	}

	private upsertCompactionEntry(
		compactionId: string,
		status: string,
		summary?: AcpContentBlock[] | null,
		error?: string | null
	): void {
		const now = Date.now();
		const id = `compaction-${compactionId}`;
		let entry = this.history.find(
			(item): item is PublicCheckpointEntry => item.type === 'checkpoint' && item.id === id
		);

		const summaryText = Array.isArray(summary)
			? summary.map((b) => extractContentBlockText(b)).filter(Boolean).join('\n')
			: undefined;

		let message: string;
		if (status === 'in_progress') {
			message = 'Compacting conversation context…';
		} else if (status === 'failed') {
			message = error ? `Context compaction failed: ${error}` : 'Context compaction failed.';
		} else if (status === 'cancelled') {
			message = 'Context compaction cancelled.';
		} else {
			message = summaryText ? `Context compacted:\n${summaryText}` : 'Context compacted.';
		}

		if (entry) {
			entry.message = message;
			entry.updatedAt = now;
			entry.generationStatus = status === 'in_progress' ? 'in_progress' : 'completed';
			return;
		}

		entry = {
			id,
			sessionId: this.sessionId ?? '',
			createdAt: now,
			updatedAt: now,
			generationStatus: status === 'in_progress' ? 'in_progress' : 'completed',
			type: 'checkpoint',
			kind: 'compaction',
			message,
		};
		this.history.push(entry);
	}

	private appendCompactionSummary(compactionId: string, chunk: string): void {
		const id = `compaction-${compactionId}`;
		let entry = this.history.find(
			(item): item is PublicCheckpointEntry => item.type === 'checkpoint' && item.id === id
		);
		const now = Date.now();
		if (!entry) {
			entry = {
				id,
				sessionId: this.sessionId ?? '',
				createdAt: now,
				updatedAt: now,
				generationStatus: 'in_progress',
				type: 'checkpoint',
				kind: 'compaction',
				message: `Context compacted:\n${chunk}`,
			};
			this.history.push(entry);
			return;
		}
		entry.message = entry.message ? `${entry.message}${chunk}` : chunk;
		entry.updatedAt = now;
	}

	private async handleSendPrompt(rawText: string): Promise<void> {
		const text = rawText.trim();
		if (!text || !this.client || !this.sessionId) {
			return;
		}

		// Local GUI commands that map to ACP session lifecycle RPCs.
		if (text.startsWith('/')) {
			const spaceIdx = text.indexOf(' ');
			const cmd = (spaceIdx === -1 ? text : text.slice(0, spaceIdx)).toLowerCase();
			const rest = spaceIdx === -1 ? '' : text.slice(spaceIdx + 1).trim();

			switch (cmd) {
				case '/new':
				case '/clear': {
					await this.switchSession({ mode: 'new', includeInitialPrompt: false });
					return;
				}
				case '/fork': {
					await this.handleForkSession();
					return;
				}
				case '/rename': {
					if (!rest) {
						this.pushNotice('info', 'Usage: /rename <new session title>');
						return;
					}
					await this.handleRenameSession(rest);
					return;
				}
				case '/resume': {
					if (rest) {
						await this.switchSession({
							mode: 'resume',
							resumeSessionId: rest,
							includeInitialPrompt: false,
						});
					} else {
						await this.handleListSessions();
						this.pushNotice('info', 'Loaded saved sessions. Open "Sessions" in the toolbar to pick one.');
					}
					return;
				}
				case '/help': {
					const allCmds = [
						...BUILTIN_ANTIGRAVITY_COMMANDS.map(
							(c) => `/${c.name}${c.inputHint ? ` ${c.inputHint}` : ''} — ${c.description}`
						),
						...this.commands
							.filter(
								(c) =>
									!BUILTIN_ANTIGRAVITY_COMMANDS.some(
										(b) => b.name.toLowerCase() === c.name.replace(/^\//, '').toLowerCase()
									)
							)
							.map(
								(c) =>
									`/${c.name.replace(/^\//, '')}${c.inputHint ? ` ${c.inputHint}` : ''} — ${c.description}`
							),
					];
					this.pushNotice('info', allCmds.join('\n'));
					return;
				}
			}
		}

		const client = this.client;
		const sessionId = this.sessionId;
		this.closeStreamingEntries();

		const now = Date.now();
		const userEntry: PublicMessageEntry = {
			id: `msg-user-local-${++this.entrySeq}`,
			sessionId,
			createdAt: now,
			updatedAt: now,
			generationStatus: 'completed',
			type: 'message',
			role: 'user',
			content: [{ type: 'text', text }],
			source: this.isRunning ? 'turn_steer' : 'turn_start',
		};
		this.history.push(userEntry);
		this.lastLocalUserPrompt = text;
		this.lastPromptText = text;
		this.lastTurnError = undefined;
		this.canRetry = false;
		this.activePromptCount += 1;
		this.isRunning = true;
		this.flushEmit();

		try {
			const response = await client.request<AcpPromptResponse>(
				'session/prompt',
				{
					sessionId,
					prompt: [{ type: 'text', text }],
				},
				0
			);
			if (this.disposed || this.client !== client || this.sessionId !== sessionId) {
				return;
			}
			this.closeStreamingEntries();
			const stopReason = response?.stopReason;
			if (stopReason === 'cancelled') {
				this.canRetry = true;
			} else if (stopReason === 'refusal') {
				this.lastTurnError = 'The model refused to continue this turn.';
				this.canRetry = true;
			} else if (stopReason === 'max_tokens' || stopReason === 'max_turn_requests') {
				this.pushNotice('warning', `Turn stopped: ${stopReason.replace(/_/g, ' ')}.`);
			}
		} catch (err) {
			if (this.disposed || this.client !== client || this.sessionId !== sessionId) {
				return;
			}
			this.closeStreamingEntries();
			const message = err instanceof Error ? err.message : String(err);
			this.lastTurnError = message;
			this.canRetry = true;
			this.pushNotice('error', message);
		} finally {
			if (this.client === client && this.sessionId === sessionId) {
				this.activePromptCount = Math.max(0, this.activePromptCount - 1);
				this.isRunning = this.activePromptCount > 0;
				this.flushEmit();
			}
		}
	}

	private handleInterruptTurn(): void {
		if (!this.client || !this.sessionId) {
			return;
		}
		this.client.notify('session/cancel', { sessionId: this.sessionId });

		// Per ACP spec, immediately cancel pending permission/elicitation requests and active tool calls.
		this.cancelAllPendingInteractions();
		for (const entry of this.toolCallsById.values()) {
			if (
				entry.state.status === 'pending' ||
				entry.state.status === 'running' ||
				entry.state.status === 'blocked'
			) {
				entry.state = {
					status: 'cancelled',
					reason: 'Turn cancelled by user',
					outputText: 'outputText' in entry.state ? entry.state.outputText : undefined,
				};
				entry.generationStatus = 'completed';
				entry.updatedAt = Date.now();
			}
		}
		this.canRetry = true;
		this.flushEmit();
	}

	private async handleRetryTurn(): Promise<void> {
		if (!this.lastPromptText || this.isRunning) {
			this.pushNotice('info', 'No previous prompt available to retry.');
			return;
		}
		await this.handleSendPrompt(this.lastPromptText);
	}

	private async handleSetModel(modelAlias: string, reasoningEffort?: string): Promise<void> {
		if (!this.client || !this.sessionId) {
			return;
		}
		const client = this.client;
		const modelOpt = this.findConfigOption('model');
		if (modelOpt && modelOpt.type === 'select' && modelOpt.currentValue !== modelAlias) {
			await this.sendSetConfigOption(client, modelOpt.id, modelAlias);
		} else if (!modelOpt && this.sessionModels) {
			try {
				await client.request('session/set_model', {
					sessionId: this.sessionId,
					modelId: modelAlias,
				});
				this.sessionModels = {
					...this.sessionModels,
					currentModelId: modelAlias,
				};
				this.flushEmit();
			} catch (err) {
				this.pushNotice('error', err instanceof Error ? err.message : String(err));
			}
		}

		if (reasoningEffort) {
			const thoughtOpt = this.findConfigOption('thought_level');
			if (
				thoughtOpt &&
				thoughtOpt.type === 'select' &&
				thoughtOpt.currentValue !== reasoningEffort
			) {
				const validValues = flattenSelectOptions(thoughtOpt.options).map((o) => o.value);
				if (validValues.includes(reasoningEffort)) {
					await this.sendSetConfigOption(client, thoughtOpt.id, reasoningEffort);
				}
			}
		}
	}

	private async handleSetMode(modeId: string): Promise<void> {
		if (!this.client || !this.sessionId) {
			return;
		}
		const modeOpt = this.findConfigOption('mode');
		if (modeOpt && modeOpt.type === 'select') {
			await this.sendSetConfigOption(this.client, modeOpt.id, modeId);
			return;
		}
		try {
			await this.client.request('session/set_mode', {
				sessionId: this.sessionId,
				modeId,
			});
			if (this.sessionModes) {
				this.sessionModes = {
					...this.sessionModes,
					currentModeId: modeId,
				};
			}
			this.flushEmit();
		} catch (err) {
			this.pushNotice('error', err instanceof Error ? err.message : String(err));
		}
	}

	private async handleCycleMode(): Promise<void> {
		const { policies, activePolicy } = this.deriveModes();
		if (policies.length < 2) {
			return;
		}
		const currentIdx = activePolicy
			? policies.findIndex((p) => p.name === activePolicy.name)
			: 0;
		const next = policies[(currentIdx + 1) % policies.length];
		if (next) {
			await this.handleSetMode(next.name);
		}
	}

	private async handleSetConfigOption(
		configId: string,
		value: string | boolean
	): Promise<void> {
		if (!this.client || !this.sessionId) {
			return;
		}
		await this.sendSetConfigOption(this.client, configId, value);
	}

	private async sendSetConfigOption(
		client: AcpClient,
		configId: string,
		value: string | boolean
	): Promise<void> {
		if (!this.sessionId) {
			return;
		}
		try {
			const params: Record<string, unknown> = {
				sessionId: this.sessionId,
				configId,
				value,
			};
			if (typeof value === 'boolean') {
				params.type = 'boolean';
			}
			const response = await client.request<AcpSetConfigOptionResponse>(
				'session/set_config_option',
				params
			);
			if (Array.isArray(response?.configOptions)) {
				this.configOptions = response.configOptions;
			}
			this.flushEmit();
		} catch (err) {
			this.pushNotice('error', err instanceof Error ? err.message : String(err));
		}
	}

	private async fetchAllSessions(client: AcpClient): Promise<AcpSessionInfo[]> {
		const collected: AcpSessionInfo[] = [];
		const seenSessionIds = new Set<string>();
		const seenCursors = new Set<string>();
		let cursor: string | undefined;

		for (let page = 0; page < MAX_SESSION_LIST_PAGES; page++) {
			if (this.disposed) {
				break;
			}
			const params: Record<string, unknown> = { cwd: this.parsedArgs.cwd };
			if (cursor) {
				params.cursor = cursor;
			}
			const response = await client.request<AcpSessionListResponse>('session/list', params);
			for (const session of response?.sessions ?? []) {
				if (!session?.sessionId || seenSessionIds.has(session.sessionId)) {
					continue;
				}
				seenSessionIds.add(session.sessionId);
				collected.push(session);
			}

			const nextCursor =
				typeof response?.nextCursor === 'string' && response.nextCursor.trim().length > 0
					? response.nextCursor
					: undefined;
			if (!nextCursor || seenCursors.has(nextCursor)) {
				break;
			}
			seenCursors.add(nextCursor);
			cursor = nextCursor;
		}

		return collected;
	}

	private async handleListSessions(): Promise<void> {
		if (!this.client) {
			return;
		}
		if (!this.agentCapabilities?.sessionCapabilities?.list) {
			this.sessionList = [];
			this.flushEmit();
			return;
		}
		try {
			const sessions = await this.fetchAllSessions(this.client);
			this.sessionList = sessions.map((s) => this.toPublicSession(s));
			this.flushEmit();
		} catch (err) {
			this.pushNotice('error', err instanceof Error ? err.message : String(err));
		}
	}

	private async handleForkSession(targetSessionId?: string): Promise<void> {
		if (!this.client) {
			return;
		}
		const sourceSessionId = targetSessionId ?? this.sessionId;
		if (!sourceSessionId) {
			return;
		}
		if (this.isRunning) {
			this.pushNotice('warning', 'Wait for the active turn to finish before forking.');
			return;
		}

		try {
			const response = await this.client.request<AcpSessionForkResponse>('session/fork', {
				sessionId: sourceSessionId,
				...this.buildSessionSetupBaseParams(),
			});
			if (!response?.sessionId) {
				return;
			}

			const forkedDifferentSession = sourceSessionId !== this.sessionId;
			this.sessionId = response.sessionId;
			this.applySessionSetupState(response);

			if (forkedDifferentSession && this.agentCapabilities?.loadSession) {
				// Replay copied history if we forked a non-active session from the drawer.
				this.resetSessionContentOnly();
				this.isReplayingHistory = true;
				try {
					const loaded = await this.client.request<AcpSessionSetupResponse>(
						'session/load',
						{
							sessionId: response.sessionId,
							...this.buildSessionSetupBaseParams(),
						},
						0
					);
					this.applySessionSetupState(loaded);
				} finally {
					this.isReplayingHistory = false;
					this.closeStreamingEntries();
				}
			}

			const now = Date.now();
			this.history.push({
				id: `checkpoint-fork-${++this.entrySeq}`,
				sessionId: response.sessionId,
				createdAt: now,
				updatedAt: now,
				generationStatus: 'completed',
				type: 'checkpoint',
				kind: 'fork',
				message: `Forked into new session ${response.sessionId.slice(0, 8)}`,
			});
			this.pushNotice('info', `Forked conversation into session ${response.sessionId.slice(0, 8)}.`);
		} catch (err) {
			this.pushNotice(
				'error',
				`Failed to fork session: ${err instanceof Error ? err.message : String(err)}`
			);
		}
	}

	private async handleRenameSession(rawTitle: string, targetSessionId?: string): Promise<void> {
		if (!this.client) {
			return;
		}
		const sessionId = targetSessionId ?? this.sessionId;
		const title = rawTitle.trim();
		if (!sessionId || !title) {
			return;
		}

		try {
			const response = await this.client.request<AcpSetTitleResponse>('session/set_title', {
				sessionId,
				title,
			});
			const storedTitle = response?.title?.trim() || title;
			if (sessionId === this.sessionId) {
				this.sessionTitle = storedTitle;
			}
			if (this.sessionList) {
				this.sessionList = this.sessionList.map((item) =>
					item.id === sessionId ? { ...item, title: storedTitle } : item
				);
			}
			this.flushEmit();
		} catch (err) {
			this.pushNotice(
				'error',
				`Failed to rename session: ${err instanceof Error ? err.message : String(err)}`
			);
		}
	}

	private findConfigOption(
		idOrCategory: 'model' | 'thought_level' | 'mode'
	): AcpSessionConfigOption | undefined {
		return (
			this.configOptions.find((opt) => opt.id === idOrCategory) ??
			this.configOptions.find((opt) => opt.category === idOrCategory)
		);
	}

	private deriveModels(): { models: ModelConfigView[]; activeModel?: ModelConfigView } {
		const modelOpt = this.findConfigOption('model');
		const thoughtOpt = this.findConfigOption('thought_level');
		const thinkingLevels =
			thoughtOpt && thoughtOpt.type === 'select'
				? flattenSelectOptions(thoughtOpt.options).map((o) => o.value)
				: [];
		const currentThinking =
			thoughtOpt && thoughtOpt.type === 'select' ? thoughtOpt.currentValue : '';
		const supportsImages = Boolean(this.agentCapabilities?.promptCapabilities?.image);

		if (modelOpt && modelOpt.type === 'select') {
			const flat = flattenSelectOptions(modelOpt.options);
			const models: ModelConfigView[] = flat.map((choice) => ({
				name: choice.value,
				alias: choice.value,
				displayName: choice.name,
				thinking: choice.value === modelOpt.currentValue ? currentThinking : '',
				thinkingLevels: choice.value === modelOpt.currentValue ? thinkingLevels : [],
				supportsImages,
			}));
			const activeModel =
				models.find((m) => m.alias === modelOpt.currentValue) ?? models[0];
			return { models, activeModel };
		}

		if (this.sessionModels && this.sessionModels.availableModels.length > 0) {
			const models: ModelConfigView[] = this.sessionModels.availableModels.map((m) => ({
				name: m.modelId,
				alias: m.modelId,
				displayName: m.name || m.modelId,
				thinking: m.modelId === this.sessionModels?.currentModelId ? currentThinking : '',
				thinkingLevels:
					m.modelId === this.sessionModels?.currentModelId ? thinkingLevels : [],
				supportsImages,
			}));
			const activeModel =
				models.find((m) => m.alias === this.sessionModels?.currentModelId) ?? models[0];
			return { models, activeModel };
		}

		return { models: [], activeModel: undefined };
	}

	private deriveModes(): {
		policies: ApprovalPolicySummary[];
		activePolicy?: ApprovalPolicySummary;
	} {
		const modeOpt = this.findConfigOption('mode');
		if (modeOpt && modeOpt.type === 'select') {
			const flat = flattenSelectOptions(modeOpt.options);
			const policies: ApprovalPolicySummary[] = flat.map((choice) => ({
				name: choice.value,
				displayName: choice.name,
				description: choice.description ?? '',
				safety: modeSafety(choice.value),
			}));
			const activePolicy =
				policies.find((p) => p.name === modeOpt.currentValue) ?? policies[0];
			return { policies, activePolicy };
		}

		if (this.sessionModes && this.sessionModes.availableModes.length > 0) {
			const policies: ApprovalPolicySummary[] = this.sessionModes.availableModes.map((m) => ({
				name: m.id,
				displayName: m.name,
				description: m.description ?? '',
				safety: modeSafety(m.id),
			}));
			const activePolicy =
				policies.find((p) => p.name === this.sessionModes?.currentModeId) ?? policies[0];
			return { policies, activePolicy };
		}

		return { policies: [], activePolicy: undefined };
	}

	private deriveExtraConfigOptions(): HarnessConfigOption[] {
		const modelOpt = this.findConfigOption('model');
		const thoughtOpt = this.findConfigOption('thought_level');
		const modeOpt = this.findConfigOption('mode');
		const coreIds = new Set(
			[modelOpt?.id, thoughtOpt?.id, modeOpt?.id].filter((id): id is string => Boolean(id))
		);

		const extra: HarnessConfigOption[] = [];
		for (const opt of this.configOptions) {
			if (coreIds.has(opt.id)) {
				continue;
			}
			if (opt.type === 'boolean') {
				extra.push({
					id: opt.id,
					name: opt.name,
					description: opt.description ?? undefined,
					category: opt.category ?? undefined,
					type: 'boolean',
					currentValue: opt.currentValue,
				});
			} else if (opt.type === 'select') {
				extra.push({
					id: opt.id,
					name: opt.name,
					description: opt.description ?? undefined,
					category: opt.category ?? undefined,
					type: 'select',
					currentValue: opt.currentValue,
					options: flattenSelectOptions(opt.options),
				});
			}
		}
		return extra;
	}

	private mapAvailableCommands(cmds: readonly AcpAvailableCommand[]): CommandSummary[] {
		return cmds.map((cmd) => ({
			name: cmd.name,
			description: cmd.description,
			inputHint: cmd.input?.hint ?? null,
		}));
	}

	private toPublicSession(info: AcpSessionInfo): PublicSession {
		const updatedAt = parseTimestampMs(info.updatedAt);
		return {
			id: info.sessionId,
			title: info.title ?? null,
			status: { type: 'idle' },
			createdAt: updatedAt,
			updatedAt,
			cwd: info.cwd,
		};
	}

	private buildStatsSnapshot(): AgentStatsSnapshot | undefined {
		if (this.contextWindow <= 0 && this.contextUsed <= 0) {
			return undefined;
		}
		return {
			steps: 0,
			sessionPromptTokens: this.contextUsed,
			sessionCompletionTokens: 0,
			sessionCachedTokens: 0,
			toolCallsAgreed: 0,
			toolCallsRejected: 0,
			toolCallsFailed: 0,
			toolCallsSucceeded: 0,
			contextTokens: this.contextUsed,
			lastTurnPromptTokens: 0,
			lastTurnCompletionTokens: 0,
			lastTurnCachedTokens: 0,
			lastTurnDuration: 0,
			tokensPerSecond: 0,
		};
	}

	private buildUiState(): HarnessUiState {
		const { models, activeModel } = this.deriveModels();
		const { policies, activePolicy } = this.deriveModes();
		const extraConfigOptions = this.deriveExtraConfigOptions();
		const plans = [...this.plansById.values()];
		const title = this.sessionTitle || 'Antigravity CLI';

		const canFork = Boolean(this.agentCapabilities?.sessionCapabilities?.fork);
		const canRename = Boolean(this.agentCapabilities?.sessionCapabilities?.title);

		return {
			harnessId: this.id,
			displayName: 'Antigravity CLI',
			settingsQuery: 'omvs.antigravity.executablePath',
			composerPlaceholder:
				policies.length > 1
					? 'Ask Antigravity CLI… (/ for commands, Shift+Tab to cycle mode)'
					: 'Ask Antigravity CLI… (type / for commands)',
			status: this.status,
			cwd: this.parsedArgs.cwd,
			sessionId: this.sessionId,
			title,
			history: [...this.history],
			isRunning: this.isRunning,
			canRetry: this.canRetry,
			lastTurnError: this.lastTurnError,
			activeCallbacks: [...this.activeCallbacks],
			models,
			activeModel,
			approvalPolicies: policies,
			activeApprovalPolicy: activePolicy,
			agents: [],
			commands: this.commands,
			builtinCommands: [...BUILTIN_ANTIGRAVITY_COMMANDS],
			skills: [],
			stats: this.buildStatsSnapshot(),
			contextWindow: this.contextWindow,
			usageCost: this.usageCost,
			plans: plans.length > 0 ? plans : undefined,
			configOptions: extraConfigOptions.length > 0 ? extraConfigOptions : undefined,
			capabilities: {
				canForkSession: canFork,
				canRenameSession: canRename,
				canCycleMode: policies.length > 1,
				supportsSteer: true,
			},
			validationWarnings: [],
			notices: [...this.notices],
			authDetails: this.authDetails,
			sessionList: this.sessionList,
			errorMessage: this.errorMessage,
			hasUnderlyingTerminal: this.options.hasUnderlyingTerminal,
		};
	}

	private closeStreamingEntries(): void {
		this.closeAssistantStream();
		this.closeThoughtStream();
		this.activeUserMessageId = undefined;
	}

	private closeNonUserStreamingEntries(): void {
		this.closeAssistantStream();
		this.closeThoughtStream();
	}

	private closeAssistantStream(): void {
		if (!this.activeAssistantMessageId) {
			return;
		}
		const target = this.history.find(
			(item): item is PublicMessageEntry =>
				item.type === 'message' && item.id === this.activeAssistantMessageId
		);
		if (target) {
			target.generationStatus = 'completed';
		}
		this.activeAssistantMessageId = undefined;
	}

	private closeThoughtStream(): void {
		if (!this.activeThoughtMessageId) {
			return;
		}
		const target = this.history.find(
			(item): item is PublicReasoningEntry =>
				item.type === 'reasoning' && item.id === this.activeThoughtMessageId
		);
		if (target) {
			target.generationStatus = 'completed';
		}
		this.activeThoughtMessageId = undefined;
	}

	private resetSessionState(): void {
		this.sessionId = undefined;
		this.sessionTitle = undefined;
		this.configOptions = [];
		this.sessionModes = undefined;
		this.sessionModels = undefined;
		this.commands = [];
		this.contextUsed = 0;
		this.contextWindow = 0;
		this.usageCost = undefined;
		this.resetSessionContentOnly();
	}

	private resetSessionContentOnly(): void {
		this.history = [];
		this.toolCallsById.clear();
		this.toolCallStartTime.clear();
		this.plansById.clear();
		this.activeUserMessageId = undefined;
		this.activeAssistantMessageId = undefined;
		this.activeThoughtMessageId = undefined;
		this.lastLocalUserPrompt = undefined;
		this.activeCallbacks = [];
		this.activePromptCount = 0;
		this.isRunning = false;
		this.canRetry = false;
		this.lastTurnError = undefined;
	}

	private cancelAllPendingInteractions(): void {
		for (const [id, pending] of this.pendingPermissions.entries()) {
			this.pendingPermissions.delete(id);
			pending.resolve({ outcome: { outcome: 'cancelled' } });
		}
		for (const [id, pending] of this.pendingElicitations.entries()) {
			this.pendingElicitations.delete(id);
			pending.resolve({ action: 'cancel' });
		}
		this.activeCallbacks = [];
	}

	private pushNotice(level: HarnessNotice['level'], message: string): void {
		this.notices = [
			...this.notices,
			{ id: `notice-${++this.noticeSeq}`, level, message },
		];
		this.flushEmit();
	}

	private isAuthRequiredError(err: unknown): boolean {
		if (err instanceof AcpRpcError && err.code === ACP_ERR_AUTH_REQUIRED) {
			return true;
		}
		if (err instanceof Error && /authentication required/i.test(err.message)) {
			return true;
		}
		return false;
	}

	private formatStartupError(err: unknown, client: AcpClient): string {
		const rawMessage = err instanceof Error ? err.message : String(err);
		const isMissingBinary =
			(err instanceof Error &&
				'code' in err &&
				(err as NodeJS.ErrnoException).code === 'ENOENT') ||
			/ENOENT/i.test(rawMessage);

		const stderr = client.getStderrTail();
		const stderrBlock = stderr ? `\n\nBackend stderr:\n${stderr}` : '';

		if (isMissingBinary) {
			return (
				`Could not find "agy" (Antigravity CLI) on PATH. ` +
				`Install Antigravity CLI, configure "omvs.antigravity.executablePath" in Settings, ` +
				`or click "Raw TUI" to launch agy in the terminal.${stderrBlock}`
			);
		}

		return `Failed to start Antigravity CLI: ${rawMessage}${stderrBlock}`;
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
			await client.close(
				this.sessionId,
				Boolean(this.agentCapabilities?.sessionCapabilities?.close)
			);
		}
	}
}

export const antigravityHarnessDefinition: HarnessDefinition = {
	id: 'antigravity',
	displayName: 'Antigravity CLI',
	commandNames: ['agy'],
	executablePathSetting: 'antigravity.executablePath',
	extraArgsSetting: 'antigravity.extraArgs',
	shouldInterceptArgs: isInteractiveAntigravityInvocation,
	createSession: (options) => new AntigravitySession(options),
};
