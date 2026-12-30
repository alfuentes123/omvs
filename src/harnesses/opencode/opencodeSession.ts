import * as path from 'node:path';
import type {
	HarnessAction,
	HarnessAuthDetails,
	HarnessConfigOption,
	HarnessConfigSelectChoice,
	HarnessNotice,
	HarnessPlan,
	HarnessUiState,
	HarnessUiStatus,
	HarnessUsageCost,
} from '../../protocol';
import {
	ACP_ERR_AUTH_REQUIRED,
	AcpClient,
	AcpRpcError,
	resolveOpenCodeExecutablePath,
} from '../antigravity/acpClient';
import type {
	AcpAgentCapabilities,
	AcpAuthMethod,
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
	AcpPlanEntry,
	AcpPlanObject,
	AcpPromptResponse,
	AcpRequestPermissionParams,
	AcpRequestPermissionResponse,
	AcpSelectConfigOption,
	AcpSessionConfigOption,
	AcpSessionForkResponse,
	AcpSessionInfo,
	AcpSessionListResponse,
	AcpSessionModeState,
	AcpSessionModelState,
	AcpSessionNewResponse,
	AcpSessionSetupResponse,
	AcpSessionUpdate,
	AcpSetConfigOptionResponse,
	AcpSteeringResponse,
	AcpToolCallContentItem,
	AcpToolCallStatus,
	AcpToolCallUpdatePayload,
} from '../antigravity/acpWireTypes';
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
	EffectDetail,
	EffectDiff,
	ElicitationFormField,
	ModelConfigView,
	PublicAgentResultEntry,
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
	buildOpenCodeAcpSpawnArgs,
	isInteractiveOpenCodeInvocation,
	parseOpenCodeArgs,
	type ParsedOpenCodeArgs,
} from './opencodeArgs';

const EMIT_COALESCE_MS = 32;
const ACP_PROTOCOL_VERSION = 1;
const MAX_SESSION_LIST_PAGES = 50;
const AUTO_APPROVE_CONFIG_ID = 'opencode:auto_approve';

const OPENCODE_BUILTIN_SLASH_COMMANDS: readonly CommandSummary[] = [
	{
		name: 'new',
		description: 'Start a fresh OpenCode session',
	},
	{
		name: 'fork',
		description: 'Fork the current OpenCode session into a new branch',
	},
	{
		name: 'resume',
		description: 'List or resume a previous session (/resume [id])',
		inputHint: '[session-id]',
	},
	{
		name: 'help',
		description: 'Show OpenCode GUI commands and shortcuts',
	},
];

interface OpenCodeChildSessionMeta {
	id: string;
	parentID: string;
	depth?: number;
	title?: string;
}

interface OpenCodeRetryMeta {
	attempt: number;
	nextRetryAt?: string;
	error?: {
		type?: string;
		message?: string;
		status?: number;
	};
}

interface OpenCodeCompactionMeta {
	status: 'started' | 'completed' | 'failed' | string;
	messageId: string;
	reason?: 'auto' | 'manual' | string;
	error?: {
		type?: string;
		message?: string;
		status?: number;
	};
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
	readonly mode: 'new' | 'continue' | 'resume';
	readonly resumeSessionId?: string;
	readonly includeInitialPrompt: boolean;
}

export interface OpenCodeSessionOptions extends HarnessCreateSessionOptions {
	readonly clientFactory?: (args: readonly string[], cwd: string) => AcpClient;
}

function isSteeringSupported(meta: Record<string, unknown> | undefined): boolean {
	if (!meta || typeof meta.steering !== 'object' || meta.steering === null) {
		return false;
	}
	const steering = meta.steering;
	return 'supported' in steering && steering.supported === true;
}

function parseChildSessionMeta(
	meta: Record<string, unknown> | undefined
): OpenCodeChildSessionMeta | undefined {
	if (!meta) {
		return undefined;
	}
	const raw = meta['opencode/child-session'];
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
		return undefined;
	}
	const candidate = raw as { id?: unknown; parentID?: unknown; depth?: unknown; title?: unknown };
	if (typeof candidate.id !== 'string' || typeof candidate.parentID !== 'string') {
		return undefined;
	}
	return {
		id: candidate.id,
		parentID: candidate.parentID,
		depth: typeof candidate.depth === 'number' ? candidate.depth : undefined,
		title:
			typeof candidate.title === 'string' && candidate.title.trim()
				? candidate.title.trim()
				: undefined,
	};
}

function parseRetryMeta(
	meta: Record<string, unknown> | undefined
): { present: boolean; value: OpenCodeRetryMeta | null } {
	if (!meta || !('opencode/retry' in meta)) {
		return { present: false, value: null };
	}
	const raw = meta['opencode/retry'];
	if (raw === null) {
		return { present: true, value: null };
	}
	if (typeof raw !== 'object' || Array.isArray(raw)) {
		return { present: true, value: null };
	}
	const candidate = raw as { attempt?: unknown; nextRetryAt?: unknown; error?: unknown };
	const errorRaw =
		typeof candidate.error === 'object' && candidate.error !== null && !Array.isArray(candidate.error)
			? (candidate.error as { type?: unknown; message?: unknown; status?: unknown })
			: undefined;
	return {
		present: true,
		value: {
			attempt: typeof candidate.attempt === 'number' ? candidate.attempt : 1,
			nextRetryAt: typeof candidate.nextRetryAt === 'string' ? candidate.nextRetryAt : undefined,
			error: errorRaw
				? {
						type: typeof errorRaw.type === 'string' ? errorRaw.type : undefined,
						message: typeof errorRaw.message === 'string' ? errorRaw.message : undefined,
						status: typeof errorRaw.status === 'number' ? errorRaw.status : undefined,
					}
				: undefined,
		},
	};
}

function parseCompactionMeta(
	meta: Record<string, unknown> | undefined
): OpenCodeCompactionMeta | undefined {
	if (!meta) {
		return undefined;
	}
	const raw = meta['opencode/compaction'];
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
		return undefined;
	}
	const candidate = raw as {
		status?: unknown;
		messageId?: unknown;
		reason?: unknown;
		error?: unknown;
	};
	if (typeof candidate.status !== 'string' || typeof candidate.messageId !== 'string') {
		return undefined;
	}
	const errorRaw =
		typeof candidate.error === 'object' && candidate.error !== null && !Array.isArray(candidate.error)
			? (candidate.error as { type?: unknown; message?: unknown; status?: unknown })
			: undefined;
	return {
		status: candidate.status,
		messageId: candidate.messageId,
		reason: typeof candidate.reason === 'string' ? candidate.reason : undefined,
		error: errorRaw
			? {
					type: typeof errorRaw.type === 'string' ? errorRaw.type : undefined,
					message: typeof errorRaw.message === 'string' ? errorRaw.message : undefined,
					status: typeof errorRaw.status === 'number' ? errorRaw.status : undefined,
				}
			: undefined,
	};
}

function isConfigSelectGroup(
	item: AcpConfigSelectOption | AcpConfigSelectGroup
): item is AcpConfigSelectGroup {
	return 'options' in item && Array.isArray(item.options);
}

function flattenSelectOptions(
	options: ReadonlyArray<AcpConfigSelectOption | AcpConfigSelectGroup>
): HarnessConfigSelectChoice[] {
	const result: HarnessConfigSelectChoice[] = [];
	for (const item of options) {
		if (isConfigSelectGroup(item)) {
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

function mapModeSafety(modeId: string): 'safe' | 'neutral' | 'risky' {
	const lower = modeId.toLowerCase();
	if (
		lower.includes('yolo') ||
		lower.includes('bypass') ||
		lower.includes('auto') ||
		lower.includes('danger')
	) {
		return 'risky';
	}
	if (
		lower === 'plan' ||
		lower === 'ask' ||
		lower.includes('plan') ||
		lower.includes('read') ||
		lower.includes('review')
	) {
		return 'safe';
	}
	return 'neutral';
}

const EFFECT_KIND_BY_ACP_KIND: Record<string, string> = {
	read: 'read_file',
	edit: 'write_file',
	delete: 'write_file',
	move: 'write_file',
	search: 'search',
	execute: 'shell',
	fetch: 'network',
	think: 'tool',
	switch_mode: 'tool',
};

function mapAcpToolKind(kind: string | null | undefined): string {
	if (!kind) {
		return 'tool';
	}
	return EFFECT_KIND_BY_ACP_KIND[kind.toLowerCase()] ?? 'tool';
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

function formatContentBlock(block: AcpContentBlock): string {
	switch (block.type) {
		case 'text':
			return block.text;
		case 'image':
			return block.uri ? `[Image: ${block.uri}]` : '[Image]';
		case 'audio':
			return '[Audio]';
		case 'resource_link':
			return `[Resource: ${block.title || block.name || block.uri}]`;
		case 'resource':
			return block.resource.text ?? `[Resource: ${block.resource.uri}]`;
		default:
			return '';
	}
}

function extractTextFromToolContent(items: readonly AcpToolCallContentItem[] | null | undefined): {
	outputText: string | undefined;
	diffs: EffectDiff[];
	childSessionId: string | undefined;
} {
	if (!items || items.length === 0) {
		return { outputText: undefined, diffs: [], childSessionId: undefined };
	}
	const textParts: string[] = [];
	const diffs: EffectDiff[] = [];
	let childSessionId: string | undefined;

	for (const item of items) {
		if (item.type === 'content' && item.content) {
			const text = formatContentBlock(item.content);
			if (text) {
				textParts.push(text);
			}
		} else if (item.type === 'diff') {
			diffs.push({
				path: item.path,
				oldText: item.oldText ?? null,
				newText: item.newText,
			});
		} else if (item.type === 'session' && item.sessionId) {
			childSessionId = item.sessionId;
		}
	}

	return {
		outputText: textParts.length > 0 ? textParts.join('\n') : undefined,
		diffs,
		childSessionId,
	};
}

function stringifyUnknown(value: unknown): string | undefined {
	if (value === undefined || value === null) {
		return undefined;
	}
	if (typeof value === 'string') {
		return value;
	}
	try {
		return JSON.stringify(value, null, 2);
	} catch {
		return String(value);
	}
}

function parseElicitationSchema(schema: AcpElicitationSchema | undefined): ElicitationFormField[] {
	if (!schema || !schema.properties) {
		return [];
	}
	const requiredSet = new Set(schema.required ?? []);
	const fields: ElicitationFormField[] = [];

	for (const [name, prop] of Object.entries(schema.properties)) {
		fields.push(mapJsonSchemaPropertyToField(name, prop, requiredSet.has(name)));
	}
	return fields;
}

function mapJsonSchemaPropertyToField(
	name: string,
	prop: AcpJsonSchemaProperty,
	required: boolean
): ElicitationFormField {
	const title = prop.title ?? name;
	const description = prop.description;

	if (prop.type === 'boolean') {
		return {
			name,
			title,
			description,
			required,
			fieldType: 'boolean',
			defaultValue: typeof prop.default === 'boolean' ? prop.default : undefined,
		};
	}

	if (prop.type === 'number' || prop.type === 'integer') {
		return {
			name,
			title,
			description,
			required,
			fieldType: prop.type,
			defaultValue: typeof prop.default === 'number' ? prop.default : undefined,
			minimum: prop.minimum,
			maximum: prop.maximum,
		};
	}

	if (prop.type === 'array' && prop.items) {
		const rawChoices = prop.items.anyOf ?? prop.items.oneOf;
		const options = rawChoices
			? rawChoices.map((c) => ({
					value: String(c.const),
					label: c.title ?? String(c.const),
				}))
			: (prop.items.enum ?? []).map((v) => ({
					value: String(v),
					label: String(v),
				}));
		return {
			name,
			title,
			description,
			required,
			fieldType: 'multi_enum',
			options,
			defaultValue: Array.isArray(prop.default)
				? prop.default.map((v) => String(v))
				: undefined,
		};
	}

	if (prop.oneOf && prop.oneOf.length > 0) {
		return {
			name,
			title,
			description,
			required,
			fieldType: 'enum',
			options: prop.oneOf.map((c) => ({
				value: String(c.const),
				label: c.title ?? String(c.const),
			})),
			defaultValue: prop.default !== undefined ? String(prop.default) : undefined,
		};
	}

	if (prop.enum && prop.enum.length > 0) {
		return {
			name,
			title,
			description,
			required,
			fieldType: 'enum',
			options: prop.enum.map((val, idx) => ({
				value: String(val),
				label: prop.enumNames?.[idx] ?? String(val),
			})),
			defaultValue: prop.default !== undefined ? String(prop.default) : undefined,
		};
	}

	return {
		name,
		title,
		description,
		required,
		fieldType: 'string',
		defaultValue: typeof prop.default === 'string' ? prop.default : undefined,
		format: prop.format,
		minLength: prop.minLength,
		maxLength: prop.maxLength,
	};
}

function extractErrorDirectory(err: unknown): string | undefined {
	if (
		!(err instanceof AcpRpcError) ||
		typeof err.data !== 'object' ||
		err.data === null ||
		!('directory' in err.data)
	) {
		return undefined;
	}
	const dir = err.data.directory;
	return typeof dir === 'string' && dir.trim() ? dir.trim() : undefined;
}

function formatOpenCodeRpcError(err: unknown): string {
	if (err instanceof AcpRpcError) {
		const parts: string[] = [err.message];
		if (typeof err.data === 'object' && err.data !== null) {
			const data = err.data as {
				errorName?: unknown;
				status?: unknown;
				retryAfterMs?: unknown;
			};
			const errorName = typeof data.errorName === 'string' ? data.errorName : undefined;
			const status = typeof data.status === 'number' ? data.status : undefined;
			const retryAfterMs =
				typeof data.retryAfterMs === 'number' ? data.retryAfterMs : undefined;
			const details: string[] = [];
			if (errorName && !err.message.includes(errorName)) {
				details.push(errorName);
			}
			if (status !== undefined) {
				details.push(`HTTP ${status}`);
			}
			if (retryAfterMs !== undefined && retryAfterMs > 0) {
				details.push(`retry after ${Math.ceil(retryAfterMs / 1000)}s`);
			}
			if (details.length > 0) {
				parts.push(`(${details.join(', ')})`);
			}
		}
		return parts.join(' ');
	}
	return err instanceof Error ? err.message : String(err);
}

export class OpenCodeSession implements HarnessSession {
	public readonly id = 'opencode' as const;

	private readonly parsedArgs: ParsedOpenCodeArgs;
	private readonly listeners = new Set<(state: HarnessUiState) => void>();
	private client: AcpClient | undefined;
	private clientUnsubscribers: Array<() => void> = [];

	private status: HarnessUiStatus = 'connecting';
	private agentCapabilities: AcpAgentCapabilities | undefined;
	private authMethods: AcpAuthMethod[] = [];
	private authDetails: HarnessAuthDetails | undefined;
	private steeringSupported = false;
	private autoApprove: boolean;
	private activeCwd: string;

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
	private readonly childSessionsById = new Map<string, PublicAgentResultEntry>();
	private readonly plansById = new Map<string, HarnessPlan>();

	private configOptions: AcpSessionConfigOption[] = [];
	private sessionModes: AcpSessionModeState | undefined;
	private sessionModels: AcpSessionModelState | undefined;
	private commands: CommandSummary[] = [];

	private contextUsed = 0;
	private contextWindow = 0;
	private sessionPromptTokens = 0;
	private sessionCompletionTokens = 0;
	private usageCost: HarnessUsageCost | undefined;

	private activePromptCount = 0;
	private isRunning = false;
	private canRetry = false;
	private lastPromptText: string | undefined;
	private lastTurnError: string | undefined;
	private retrying: PublicRetryState | undefined;

	private activeCallbacks: PublicCallbackEntry[] = [];
	private readonly pendingPermissions = new Map<string, PendingPermission>();
	private readonly pendingElicitations = new Map<string, PendingElicitation>();
	private callbackSeq = 0;

	private notices: HarnessNotice[] = [];
	private noticeSeq = 0;
	private sessionList: PublicSession[] | undefined;
	private errorMessage: string | undefined;

	private emitTimer: NodeJS.Timeout | undefined;
	private disposed = false;

	constructor(private readonly options: OpenCodeSessionOptions) {
		this.parsedArgs = parseOpenCodeArgs(options.args, options.cwd);
		this.autoApprove = this.parsedArgs.autoApprove;
		this.activeCwd = this.parsedArgs.cwd;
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
			case 'deleteSession': {
				await this.handleDeleteSession(action.sessionId);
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
				await this.handleAuthenticate(action.methodId);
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
					includeInitialPrompt: true,
				});
				return;
			}
			default:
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

	private async connectAndOpen(request: SessionOpenRequest): Promise<void> {
		this.clearTimers();
		this.cancelAllPendingInteractions();
		await this.teardownClient();
		if (this.disposed) {
			return;
		}

		this.status = 'connecting';
		this.errorMessage = undefined;
		this.authDetails = undefined;
		this.retrying = undefined;
		this.resetSessionState();
		this.flushEmit();

		const spawnArgs = buildOpenCodeAcpSpawnArgs(this.parsedArgs, this.options.extraArgs);
		const spawnCommand = resolveOpenCodeExecutablePath(this.options.executablePath);
		const client = this.options.clientFactory
			? this.options.clientFactory(spawnArgs, this.activeCwd)
			: new AcpClient({
					cwd: this.activeCwd,
					spawnCommand,
					spawnArgs,
				});
		this.client = client;

		client.setServerRequestHandler((_id, method, params) =>
			this.handleServerRequest(method, params)
		);
		this.clientUnsubscribers.push(
			client.onNotification((method, params) => this.handleNotification(method, params)),
			client.onExit((code, signal) => this.handleProcessExit(client, code, signal))
		);

		try {
			await client.start();
			if (this.disposed || this.client !== client) {
				return;
			}

			const initResult = await client.request<AcpInitializeResponse>('initialize', {
				protocolVersion: ACP_PROTOCOL_VERSION,
				clientCapabilities: {
					auth: { terminal: true },
					elicitation: { form: {} },
					session: {
						compaction: {},
						configOptions: { boolean: {} },
					},
					_meta: {
						'terminal-auth': true,
						'opencode/child-session-updates': true,
					},
				},
				clientInfo: {
					name: 'omvs',
					title: 'Oh My VS Code',
					version: this.options.extensionVersion,
				},
			});

			if (this.disposed || this.client !== client) {
				return;
			}

			this.agentCapabilities = initResult.agentCapabilities;
			this.authMethods = initResult.authMethods ?? [];
			this.steeringSupported = isSteeringSupported(initResult._meta);

			await this.openSessionOnClient(client, request);
		} catch (err) {
			if (this.disposed || this.client !== client) {
				return;
			}
			if (this.isAuthRequiredError(err)) {
				this.enterNeedsAuth(
					'OpenCode requires provider authentication. Run `opencode auth login` in a terminal, then click Retry.'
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
		request: SessionOpenRequest
	): Promise<void> {
		let targetSessionId = request.resumeSessionId;
		if (request.mode === 'continue') {
			try {
				const list = await this.fetchSessionList(client);
				this.sessionList = list;
				targetSessionId = list[0]?.id;
			} catch {
				// Fall back to starting a new session if session/list fails.
				targetSessionId = undefined;
			}
		}

		this.resetSessionState();

		const extraDirectories =
			this.parsedArgs.addDirs.length > 0 &&
			Boolean(this.agentCapabilities?.sessionCapabilities?.additionalDirectories)
				? [...this.parsedArgs.addDirs]
				: undefined;

		let setupResponse: AcpSessionSetupResponse;
		if (targetSessionId) {
			setupResponse = await this.loadOrResumeSession(
				client,
				targetSessionId,
				extraDirectories
			);
		} else {
			setupResponse = await client.request<AcpSessionNewResponse>('session/new', {
				cwd: this.activeCwd,
				mcpServers: [],
				...(extraDirectories ? { additionalDirectories: extraDirectories } : {}),
			});
			this.sessionId = setupResponse.sessionId;
		}

		if (this.disposed || this.client !== client) {
			return;
		}

		this.applySessionSetupResponse(setupResponse);
		await this.applyInitialCliOverrides(client);

		if (this.disposed || this.client !== client) {
			return;
		}

		this.status = 'ready';
		this.authDetails = undefined;
		this.errorMessage = undefined;
		this.flushEmit();

		if (request.includeInitialPrompt && this.parsedArgs.initialPrompt) {
			void this.handleSendPrompt(this.parsedArgs.initialPrompt);
		}
	}

	private async loadOrResumeSession(
		client: AcpClient,
		sessionId: string,
		additionalDirectories: string[] | undefined
	): Promise<AcpSessionSetupResponse> {
		const canLoad = Boolean(this.agentCapabilities?.loadSession);
		const canResume = Boolean(this.agentCapabilities?.sessionCapabilities?.resume);

		if (!canLoad && !canResume) {
			const created = await client.request<AcpSessionNewResponse>('session/new', {
				cwd: this.activeCwd,
				mcpServers: [],
				...(additionalDirectories ? { additionalDirectories } : {}),
			});
			this.sessionId = created.sessionId;
			return created;
		}

		const method = canLoad ? 'session/load' : 'session/resume';
		const attemptOpen = async (cwd: string): Promise<AcpSessionSetupResponse> => {
			this.sessionId = sessionId;
			if (canLoad) {
				this.isReplayingHistory = true;
			}
			try {
				const res = await client.request<AcpSessionSetupResponse>(
					method,
					{
						sessionId,
						cwd,
						mcpServers: [],
						...(additionalDirectories ? { additionalDirectories } : {}),
					},
					0
				);
				if (res.sessionId) {
					this.sessionId = res.sessionId;
				}
				return res;
			} finally {
				this.isReplayingHistory = false;
				this.activeUserMessageId = undefined;
				this.activeAssistantMessageId = undefined;
				this.activeThoughtMessageId = undefined;
			}
		};

		const previousCwd = this.activeCwd;
		try {
			return await attemptOpen(previousCwd);
		} catch (err) {
			// OpenCode rejects mismatched worktree/project cwd with data.directory.
			const suggestedDir = extractErrorDirectory(err);
			if (suggestedDir && path.resolve(suggestedDir) !== path.resolve(previousCwd)) {
				this.resetSessionState();
				this.activeCwd = suggestedDir;
				try {
					return await attemptOpen(suggestedDir);
				} catch (retryErr) {
					this.resetSessionState();
					this.activeCwd = previousCwd;
					throw retryErr;
				}
			}
			this.resetSessionState();
			this.activeCwd = previousCwd;
			throw err;
		}
	}

	private async applyInitialCliOverrides(client: AcpClient): Promise<void> {
		if (!this.sessionId) {
			return;
		}

		if (this.parsedArgs.model) {
			const modelOpt = this.findConfigOptionByCategory('model', 'model');
			if (modelOpt && modelOpt.type === 'select') {
				const match = this.findMatchingSelectOption(modelOpt, this.parsedArgs.model);
				if (match && match !== modelOpt.currentValue) {
					await this.setConfigOptionInternal(client, modelOpt.id, match);
				}
			}
		}

		if (this.parsedArgs.effort) {
			const effortOpt = this.findConfigOptionByCategory('thought_level', 'effort');
			if (effortOpt && effortOpt.type === 'select') {
				const match = this.findMatchingSelectOption(effortOpt, this.parsedArgs.effort);
				if (match && match !== effortOpt.currentValue) {
					await this.setConfigOptionInternal(client, effortOpt.id, match);
				}
			}
		}

		if (this.parsedArgs.agent) {
			const modeOpt = this.findConfigOptionByCategory('mode', 'mode');
			if (modeOpt && modeOpt.type === 'select') {
				const match = this.findMatchingSelectOption(modeOpt, this.parsedArgs.agent);
				if (match && match !== modeOpt.currentValue) {
					await this.setConfigOptionInternal(client, modeOpt.id, match);
				}
			} else if (this.sessionModes) {
				const target = this.parsedArgs.agent.toLowerCase();
				const found = this.sessionModes.availableModes.find(
					(m) => m.id.toLowerCase() === target || m.name.toLowerCase() === target
				);
				if (found && found.id !== this.sessionModes.currentModeId) {
					try {
						await client.request('session/set_mode', {
							sessionId: this.sessionId,
							modeId: found.id,
						});
						this.sessionModes = {
							...this.sessionModes,
							currentModeId: found.id,
						};
					} catch {
						// Ignore startup mode override failures.
					}
				}
			}
		}
	}

	private findMatchingSelectOption(
		option: AcpSelectConfigOption,
		requested: string
	): string | undefined {
		const target = requested.trim().toLowerCase();
		if (!target) {
			return undefined;
		}
		const choices = flattenSelectOptions(option.options);
		const exact = choices.find(
			(c) => c.value.toLowerCase() === target || c.name.toLowerCase() === target
		);
		if (exact) {
			return exact.value;
		}
		// Allow shorthand model names (e.g. "mistral-5-flash" matching "mistral/mistral-5-flash").
		const suffix = choices.find(
			(c) =>
				c.value.toLowerCase().endsWith(`/${target}`) ||
				c.value.toLowerCase().includes(target) ||
				c.name.toLowerCase().includes(target)
		);
		return suffix?.value;
	}

	private async switchSession(request: SessionOpenRequest): Promise<void> {
		const client = this.client;
		if (!client || !client.isAlive) {
			await this.connectAndOpen(request);
			return;
		}

		if (this.isRunning && this.sessionId) {
			client.notify('session/cancel', { sessionId: this.sessionId });
		}
		this.cancelAllPendingInteractions();

		if (this.sessionId && this.agentCapabilities?.sessionCapabilities?.close) {
			try {
				await client.request('session/close', { sessionId: this.sessionId }, 2_000);
			} catch {
				// Best-effort close.
			}
		}

		this.status = 'connecting';
		this.flushEmit();

		try {
			await this.openSessionOnClient(client, request);
		} catch (err) {
			if (this.disposed || this.client !== client) {
				return;
			}
			this.enterFailedSessionOpen(client, request, err);
		}
	}

	private enterFailedSessionOpen(
		client: AcpClient,
		request: SessionOpenRequest,
		err: unknown
	): void {
		this.resetSessionState();
		if (this.isAuthRequiredError(err)) {
			this.enterNeedsAuth(
				'OpenCode requires provider authentication. Run `opencode auth login` in a terminal, then click Retry.'
			);
			return;
		}
		const message = `Failed to open session: ${formatOpenCodeRpcError(err)}`;
		if (
			request.mode !== 'new' &&
			client.isAlive &&
			this.agentCapabilities?.sessionCapabilities?.list
		) {
			this.status = 'picking_session';
			this.errorMessage = undefined;
			this.pushNotice('error', message);
			void this.handleListSessions();
			return;
		}
		this.status = 'error';
		this.errorMessage = message;
		this.flushEmit();
	}

	private async handleForkSession(explicitSessionId?: string): Promise<void> {
		const client = this.client;
		const targetSessionId = explicitSessionId ?? this.sessionId;
		if (!client || !client.isAlive || !targetSessionId) {
			return;
		}
		if (!this.agentCapabilities?.sessionCapabilities?.fork) {
			this.pushNotice('warning', 'Session forking is not supported by this OpenCode version.');
			return;
		}

		try {
			const extraDirectories =
				this.parsedArgs.addDirs.length > 0 &&
				Boolean(this.agentCapabilities?.sessionCapabilities?.additionalDirectories)
					? [...this.parsedArgs.addDirs]
					: undefined;

			const res = await client.request<AcpSessionForkResponse>('session/fork', {
				sessionId: targetSessionId,
				cwd: this.activeCwd,
				...(extraDirectories ? { additionalDirectories: extraDirectories } : {}),
			});
			if (this.disposed || this.client !== client) {
				return;
			}

			// Per OpenCode ACP docs, session/fork does not replay saved messages, so
			// when forking the currently active session we preserve the displayed history.
			const forkedCurrent = targetSessionId === this.sessionId;
			if (!forkedCurrent) {
				this.resetSessionState();
			}
			this.sessionId = res.sessionId;
			this.applySessionSetupResponse(res);
			this.pushNotice('info', `Forked into new session (${res.sessionId.slice(0, 12)}).`);
			void this.handleListSessions();
		} catch (err) {
			this.pushNotice('error', `Failed to fork session: ${formatOpenCodeRpcError(err)}`);
		}
	}

	private async handleDeleteSession(targetSessionId: string): Promise<void> {
		const client = this.client;
		if (!client || !client.isAlive || !targetSessionId) {
			return;
		}
		if (!this.agentCapabilities?.sessionCapabilities?.delete) {
			this.pushNotice(
				'warning',
				'Session deletion is not supported by this OpenCode version.'
			);
			return;
		}

		try {
			await client.request('session/delete', { sessionId: targetSessionId });
			if (this.disposed || this.client !== client) {
				return;
			}

			if (this.sessionList) {
				this.sessionList = this.sessionList.filter((s) => s.id !== targetSessionId);
			}

			if (this.sessionId === targetSessionId) {
				const replacementRequest: SessionOpenRequest = {
					mode: 'new',
					includeInitialPrompt: false,
				};
				this.sessionId = undefined;
				this.status = 'connecting';
				this.flushEmit();
				try {
					await this.openSessionOnClient(client, replacementRequest);
					this.pushNotice('info', 'Deleted session and started a fresh session.');
				} catch (openErr) {
					if (this.disposed || this.client !== client) {
						return;
					}
					this.enterFailedSessionOpen(client, replacementRequest, openErr);
				}
			} else {
				this.flushEmit();
			}
		} catch (err) {
			this.pushNotice('error', `Failed to delete session: ${formatOpenCodeRpcError(err)}`);
		}
	}

	private async handleAuthenticate(methodId: string): Promise<void> {
		const client = this.client;
		if (!client || !client.isAlive) {
			return;
		}

		const method = this.authMethods.find((m) => m.id === methodId);
		if (method?.type === 'terminal') {
			this.pushNotice(
				'info',
				'Run `opencode auth login` in a terminal (or click "Raw TUI"), then click Retry.'
			);
			return;
		}

		this.authDetails = {
			methods: this.authMethods.map((m) => ({
				id: m.id,
				name: m.name,
				description: m.description ?? undefined,
				type: m.type,
			})),
			message: this.authDetails?.message,
			isAuthenticating: true,
		};
		this.flushEmit();

		try {
			await client.request('authenticate', { methodId }, 0);
			if (this.disposed || this.client !== client) {
				return;
			}
			await this.openSessionOnClient(client, {
				mode: this.sessionId ? 'resume' : this.parsedArgs.mode,
				resumeSessionId: this.sessionId ?? this.parsedArgs.resumeSessionId,
				includeInitialPrompt: !this.sessionId,
			});
		} catch (err) {
			if (this.disposed || this.client !== client) {
				return;
			}
			this.enterNeedsAuth(`Authentication failed: ${formatOpenCodeRpcError(err)}`);
		}
	}

	private enterNeedsAuth(message: string): void {
		this.status = 'needs_auth';
		this.authDetails = {
			methods: this.authMethods.map((m) => ({
				id: m.id,
				name: m.name,
				description: m.description ?? undefined,
				type: m.type,
			})),
			message,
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

		// Honor OpenCode's --auto flag / Auto-approve GUI toggle.
		if (this.autoApprove) {
			const allowOption =
				options.find((opt) => opt.kind === 'allow_once') ??
				options.find((opt) => opt.kind === 'allow_always');
			if (allowOption) {
				effectEntry.state = {
					status: 'running',
					outputText: 'outputText' in effectEntry.state ? effectEntry.state.outputText : undefined,
				};
				effectEntry.updatedAt = Date.now();
				this.scheduleEmit();
				return Promise.resolve({
					outcome: { outcome: 'selected', optionId: allowOption.optionId },
				});
			}
		}

		const callbackId = `oc-perm-${++this.callbackSeq}`;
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

		const callbackId = `oc-elicit-${++this.callbackSeq}`;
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
			pending.resolve({ action: action.action });
		}

		this.flushEmit();
	}

	private handleNotification(method: string, rawParams: unknown): void {
		if (this.disposed) {
			return;
		}
		if (method !== 'session/update') {
			return;
		}

		const params = (rawParams ?? {}) as Record<string, unknown>;
		const sessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined;
		if (this.sessionId && sessionId && sessionId !== this.sessionId) {
			return;
		}
		const update = params.update as AcpSessionUpdate | undefined;
		if (!update || typeof update.sessionUpdate !== 'string') {
			return;
		}

		this.handleSessionUpdate(update);
	}

	private handleSessionUpdate(update: AcpSessionUpdate): void {
		switch (update.sessionUpdate) {
			case 'user_message_chunk': {
				const childMeta = parseChildSessionMeta(update._meta);
				if (childMeta) {
					return;
				}
				const text = formatContentBlock(update.content);
				if (!text) {
					return;
				}
				if (
					!this.isReplayingHistory &&
					this.lastLocalUserPrompt !== undefined &&
					text.trim() === this.lastLocalUserPrompt.trim()
				) {
					this.lastLocalUserPrompt = undefined;
					return;
				}
				this.appendMessageChunk('user', text, update.messageId ?? undefined);
				this.scheduleEmit();
				return;
			}
			case 'agent_message_chunk': {
				const text = formatContentBlock(update.content);
				if (!text) {
					return;
				}
				const childMeta = parseChildSessionMeta(update._meta);
				if (childMeta) {
					this.appendChildSessionOutput(childMeta, text);
					this.scheduleEmit();
					return;
				}
				this.finishActiveThought();
				this.appendMessageChunk('assistant', text, update.messageId ?? undefined);
				this.scheduleEmit();
				return;
			}
			case 'agent_thought_chunk': {
				const childMeta = parseChildSessionMeta(update._meta);
				if (childMeta) {
					return;
				}
				const text = formatContentBlock(update.content);
				if (!text) {
					return;
				}
				this.finishActiveAssistantMessage();
				this.appendThoughtChunk(text, update.messageId ?? undefined);
				this.scheduleEmit();
				return;
			}
			case 'tool_call': {
				this.finishActiveStreamingText();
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
				this.plansById.set('default', {
					id: 'default',
					type: 'items',
					entries: update.entries.map((entry) => this.normalizePlanEntry(entry)),
				});
				this.flushEmit();
				return;
			}
			case 'plan_update': {
				this.upsertPlanObject(update.plan);
				this.flushEmit();
				return;
			}
			case 'plan_removed': {
				this.plansById.delete(update.planId);
				this.flushEmit();
				return;
			}
			case 'available_commands_update': {
				this.applyAvailableCommands(update.availableCommands);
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
				const modeOpt = this.findConfigOptionByCategory('mode', 'mode');
				if (modeOpt && modeOpt.type === 'select') {
					modeOpt.currentValue = update.currentModeId;
				}
				this.flushEmit();
				return;
			}
			case 'config_option_update': {
				this.configOptions = update.configOptions;
				this.syncSessionModesFromConfigOptions();
				this.flushEmit();
				return;
			}
			case 'session_info_update': {
				let changed = false;
				if (typeof update.title === 'string' && update.title.trim()) {
					this.sessionTitle = update.title.trim();
					changed = true;
				}
				const retryMeta = parseRetryMeta(update._meta);
				if (retryMeta.present) {
					if (retryMeta.value === null) {
						this.retrying = undefined;
					} else {
						const targetMs = retryMeta.value.nextRetryAt
							? Date.parse(retryMeta.value.nextRetryAt)
							: NaN;
						this.retrying = {
							category: retryMeta.value.error?.type ?? 'retry',
							detail:
								retryMeta.value.error?.message ??
								retryMeta.value.error?.type ??
								'Retrying provider request…',
							retryAt: Number.isFinite(targetMs) ? targetMs : null,
							retryAttempt: retryMeta.value.attempt,
						};
					}
					changed = true;
				}
				const compactionMeta = parseCompactionMeta(update._meta);
				if (compactionMeta) {
					this.upsertCompactionCheckpoint(
						compactionMeta.messageId,
						compactionMeta.status,
						undefined,
						compactionMeta.error?.message ?? compactionMeta.error?.type,
						compactionMeta.reason
					);
					changed = true;
				}
				if (changed) {
					this.flushEmit();
				}
				return;
			}
			case 'usage_update': {
				if (typeof update.used === 'number' && Number.isFinite(update.used)) {
					this.contextUsed = update.used;
				}
				if (typeof update.size === 'number' && Number.isFinite(update.size)) {
					this.contextWindow = update.size;
				}
				if (update.cost && typeof update.cost.amount === 'number') {
					this.usageCost = {
						amount: update.cost.amount,
						currency: update.cost.currency || 'USD',
					};
				}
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
				const text = update.description
					? `${update.title}: ${update.description}`
					: update.title;
				this.pushNotice(level, text);
				return;
			}
			case 'compaction_update': {
				const summary = Array.isArray(update.summary)
					? update.summary.map(formatContentBlock).filter(Boolean).join('\n')
					: undefined;
				this.upsertCompactionCheckpoint(
					update.compactionId,
					update.status,
					summary,
					update.error ?? undefined
				);
				this.flushEmit();
				return;
			}
			case 'compaction_summary_chunk': {
				const text = formatContentBlock(update.content);
				if (!text) {
					return;
				}
				this.appendCompactionSummaryChunk(update.compactionId, text);
				this.scheduleEmit();
				return;
			}
			default:
				return;
		}
	}

	private appendChildSessionOutput(childMeta: OpenCodeChildSessionMeta, text: string): void {
		const existing = this.childSessionsById.get(childMeta.id);
		const now = Date.now();
		if (existing) {
			existing.output = `${existing.output ?? ''}${text}`;
			existing.updatedAt = now;
			return;
		}

		const label = childMeta.title ?? `Subagent (${childMeta.id.slice(0, 10)})`;
		const entry: PublicAgentResultEntry = {
			id: `child-session-${childMeta.id}`,
			sessionId: this.sessionId ?? '',
			createdAt: now,
			updatedAt: now,
			generationStatus: 'in_progress',
			type: 'agent_result',
			agentPath: label,
			childSessionId: childMeta.id,
			outcome: 'completed',
			output: text,
		};
		this.childSessionsById.set(childMeta.id, entry);
		this.history.push(entry);
	}

	private appendMessageChunk(
		role: 'user' | 'assistant',
		text: string,
		messageId: string | undefined
	): void {
		const now = Date.now();
		const targetId =
			messageId !== undefined
				? `msg-${role}-${messageId}`
				: role === 'user'
					? this.activeUserMessageId
					: this.activeAssistantMessageId;

		if (targetId) {
			const existing = this.history.find(
				(e): e is PublicMessageEntry => e.type === 'message' && e.id === targetId
			);
			if (existing) {
				const lastBlock = existing.content[existing.content.length - 1];
				if (lastBlock && lastBlock.type === 'text') {
					lastBlock.text += text;
				} else {
					existing.content.push({ type: 'text', text });
				}
				existing.updatedAt = now;
				if (!this.isReplayingHistory && role === 'assistant') {
					existing.generationStatus = 'in_progress';
				}
				return;
			}
		}

		const id = targetId ?? `msg-${role}-${++this.entrySeq}`;
		const entry: PublicMessageEntry = {
			id,
			sessionId: this.sessionId ?? '',
			createdAt: now,
			updatedAt: now,
			generationStatus: this.isReplayingHistory || role === 'user' ? 'completed' : 'in_progress',
			type: 'message',
			role,
			content: [{ type: 'text', text }],
		};
		this.history.push(entry);
		if (role === 'user') {
			this.activeUserMessageId = id;
			this.activeAssistantMessageId = undefined;
			this.activeThoughtMessageId = undefined;
		} else {
			this.activeAssistantMessageId = id;
			this.activeUserMessageId = undefined;
		}
	}

	private appendThoughtChunk(text: string, messageId: string | undefined): void {
		const now = Date.now();
		const targetId =
			messageId !== undefined ? `thought-${messageId}` : this.activeThoughtMessageId;

		if (targetId) {
			const existing = this.history.find(
				(e): e is PublicReasoningEntry => e.type === 'reasoning' && e.id === targetId
			);
			if (existing) {
				existing.text += text;
				existing.updatedAt = now;
				return;
			}
		}

		const id = targetId ?? `thought-${++this.entrySeq}`;
		const entry: PublicReasoningEntry = {
			id,
			sessionId: this.sessionId ?? '',
			createdAt: now,
			updatedAt: now,
			generationStatus: this.isReplayingHistory ? 'completed' : 'in_progress',
			type: 'reasoning',
			text,
		};
		this.history.push(entry);
		this.activeThoughtMessageId = id;
	}

	private finishActiveThought(): void {
		if (!this.activeThoughtMessageId) {
			return;
		}
		const entry = this.history.find(
			(e): e is PublicReasoningEntry =>
				e.type === 'reasoning' && e.id === this.activeThoughtMessageId
		);
		if (entry) {
			entry.generationStatus = 'completed';
		}
		this.activeThoughtMessageId = undefined;
	}

	private finishActiveAssistantMessage(): void {
		if (!this.activeAssistantMessageId) {
			return;
		}
		const entry = this.history.find(
			(e): e is PublicMessageEntry =>
				e.type === 'message' && e.id === this.activeAssistantMessageId
		);
		if (entry) {
			entry.generationStatus = 'completed';
		}
		this.activeAssistantMessageId = undefined;
	}

	private finishActiveStreamingText(): void {
		this.finishActiveThought();
		this.finishActiveAssistantMessage();
		this.activeUserMessageId = undefined;
		for (const childEntry of this.childSessionsById.values()) {
			childEntry.generationStatus = 'completed';
		}
	}

	private upsertToolCall(
		payload: AcpToolCallUpdatePayload,
		isCreate: boolean
	): PublicEffectEntry {
		const now = Date.now();
		const childMeta = parseChildSessionMeta(payload._meta);
		let entry = this.toolCallsById.get(payload.toolCallId);
		const extracted = extractTextFromToolContent(payload.content);

		if (!entry) {
			const baseTitle = payload.title?.trim() || payload.name?.trim() || 'Tool call';
			const title =
				childMeta?.title && !baseTitle.startsWith(childMeta.title)
					? `${childMeta.title}: ${baseTitle}`
					: baseTitle;
			const kind = mapAcpToolKind(payload.kind);
			const initialStatus = this.mapToolStatusToEffectState(
				payload.status ?? (isCreate ? 'in_progress' : 'pending'),
				extracted.outputText,
				stringifyUnknown(payload.rawOutput),
				undefined
			);
			const detail: EffectDetail = {
				kind,
				toolName: payload.name?.trim() || payload.kind || 'tool',
				display: {
					summary: title,
					statusText: initialStatus.status,
				},
				input: payload.rawInput,
				locations: payload.locations?.map((loc) => ({
					path: loc.path,
					line: loc.line ?? null,
				})),
				diffs: extracted.diffs.length > 0 ? extracted.diffs : undefined,
				childSessionId: extracted.childSessionId ?? childMeta?.id ?? null,
				agentName: childMeta?.title ?? null,
			};

			const created: PublicEffectEntry = {
				id: `tool-${payload.toolCallId}`,
				sessionId: this.sessionId ?? '',
				createdAt: now,
				updatedAt: now,
				generationStatus:
					initialStatus.status === 'completed' ||
					initialStatus.status === 'failed' ||
					initialStatus.status === 'cancelled'
						? 'completed'
						: 'in_progress',
				type: 'effect',
				toolCallId: payload.toolCallId,
				title,
				detail,
				state: initialStatus,
			};

			this.toolCallsById.set(payload.toolCallId, created);
			this.toolCallStartTime.set(payload.toolCallId, now);
			this.history.push(created);
			return created;
		}

		// Merge update into existing tool call entry.
		if (payload.title && payload.title.trim()) {
			const baseTitle = payload.title.trim();
			const title =
				childMeta?.title && !baseTitle.startsWith(childMeta.title)
					? `${childMeta.title}: ${baseTitle}`
					: baseTitle;
			entry.title = title;
			entry.detail.display.summary = title;
		}
		if (payload.name && payload.name.trim()) {
			entry.detail.toolName = payload.name.trim();
		}
		if (payload.kind) {
			entry.detail.kind = mapAcpToolKind(payload.kind);
		}
		if (payload.locations && payload.locations.length > 0) {
			entry.detail.locations = payload.locations.map((loc) => ({
				path: loc.path,
				line: loc.line ?? null,
			}));
		}
		if (payload.rawInput !== undefined) {
			entry.detail.input = payload.rawInput;
		}
		if (extracted.diffs.length > 0) {
			entry.detail.diffs = extracted.diffs;
		}
		if (extracted.childSessionId || childMeta?.id) {
			entry.detail.childSessionId = extracted.childSessionId ?? childMeta?.id ?? null;
		}
		if (childMeta?.title) {
			entry.detail.agentName = childMeta.title;
		}

		const hasOpenPermission = Array.from(this.pendingPermissions.values()).some(
			(p) => p.toolCallId === payload.toolCallId
		);

		const existingOutput =
			'outputText' in entry.state ? entry.state.outputText : undefined;
		const nextOutput = extracted.outputText ?? existingOutput;

		if (payload.status && !hasOpenPermission) {
			const startMs = this.toolCallStartTime.get(payload.toolCallId);
			const durationMs = startMs ? now - startMs : undefined;
			entry.state = this.mapToolStatusToEffectState(
				payload.status,
				nextOutput,
				stringifyUnknown(payload.rawOutput),
				durationMs
			);
			entry.detail.display.statusText = entry.state.status;
			entry.generationStatus =
				entry.state.status === 'completed' ||
				entry.state.status === 'failed' ||
				entry.state.status === 'cancelled'
					? 'completed'
					: 'in_progress';
		} else if (nextOutput !== undefined && 'outputText' in entry.state) {
			entry.state = {
				...entry.state,
				outputText: nextOutput,
			};
		}

		entry.updatedAt = now;
		return entry;
	}

	private mapToolStatusToEffectState(
		status: AcpToolCallStatus,
		outputText: string | undefined,
		rawOutputText: string | undefined,
		durationMs: number | undefined
	): PublicEffectEntry['state'] {
		const effectiveOutput = outputText ?? rawOutputText;
		switch (status) {
			case 'pending':
				return { status: 'pending' };
			case 'in_progress':
				return { status: 'running', outputText: effectiveOutput };
			case 'completed':
				return {
					status: 'completed',
					outputText: effectiveOutput,
					durationMs,
				};
			case 'failed':
				return {
					status: 'failed',
					error: { message: effectiveOutput || 'Tool execution failed' },
					outputText: effectiveOutput,
					durationMs,
				};
			default:
				return { status: 'running', outputText: effectiveOutput };
		}
	}

	private normalizePlanEntry(entry: AcpPlanEntry): {
		content: string;
		priority?: 'high' | 'medium' | 'low';
		status: 'pending' | 'in_progress' | 'completed';
	} {
		return {
			content: entry.content,
			priority: entry.priority,
			status: entry.status,
		};
	}

	private upsertPlanObject(plan: AcpPlanObject): void {
		if (plan.type === 'items') {
			this.plansById.set(plan.planId, {
				id: plan.planId,
				type: 'items',
				entries: plan.entries.map((entry) => this.normalizePlanEntry(entry)),
			});
		} else if (plan.type === 'markdown') {
			this.plansById.set(plan.planId, {
				id: plan.planId,
				type: 'markdown',
				content: plan.content,
				path: plan.path ?? null,
			});
		}
	}

	private upsertCompactionCheckpoint(
		compactionId: string,
		status: string,
		summary: string | undefined,
		error: string | undefined,
		reason?: string
	): void {
		const entryId = `compact-${compactionId}`;
		const now = Date.now();
		const reasonLabel = reason === 'auto' ? ' (auto)' : '';
		const summaryText =
			status === 'in_progress' || status === 'started'
				? `Compacting session context${reasonLabel}…`
				: status === 'failed' || status === 'cancelled'
					? `Compaction ${status}: ${error || 'unknown error'}`
					: summary || `Session context compacted${reasonLabel}.`;

		const existing = this.history.find(
			(e): e is PublicCheckpointEntry => e.type === 'checkpoint' && e.id === entryId
		);
		if (existing) {
			existing.message = summaryText;
			existing.updatedAt = now;
			existing.generationStatus =
				status === 'in_progress' || status === 'started' ? 'in_progress' : 'completed';
			return;
		}

		this.history.push({
			id: entryId,
			sessionId: this.sessionId ?? '',
			createdAt: now,
			updatedAt: now,
			generationStatus:
				status === 'in_progress' || status === 'started' ? 'in_progress' : 'completed',
			type: 'checkpoint',
			kind: 'compaction',
			message: summaryText,
		});
	}

	private appendCompactionSummaryChunk(compactionId: string, text: string): void {
		const entryId = `compact-${compactionId}`;
		const now = Date.now();
		const existing = this.history.find(
			(e): e is PublicCheckpointEntry => e.type === 'checkpoint' && e.id === entryId
		);
		if (existing) {
			const current = existing.message ?? '';
			if (current.startsWith('Compacting session context') && current.endsWith('…')) {
				existing.message = text;
			} else {
				existing.message = current + text;
			}
			existing.updatedAt = now;
			return;
		}

		this.history.push({
			id: entryId,
			sessionId: this.sessionId ?? '',
			createdAt: now,
			updatedAt: now,
			generationStatus: 'in_progress',
			type: 'checkpoint',
			kind: 'compaction',
			message: text,
		});
	}

	private async handleSendPrompt(rawText: string): Promise<void> {
		const text = rawText.trim();
		if (!text) {
			return;
		}

		// Handle local GUI-only slash commands unless OpenCode advertises a command with the same name.
		if (text.startsWith('/')) {
			const [rawCmd, ...restParts] = text.split(/\s+/);
			const cmdName = rawCmd.slice(1).toLowerCase();
			const rest = restParts.join(' ').trim();
			const serverHasCommand = this.commands.some((c) => c.name.toLowerCase() === cmdName);

			if (!serverHasCommand) {
				if (cmdName === 'new' || cmdName === 'clear') {
					await this.switchSession({ mode: 'new', includeInitialPrompt: false });
					return;
				}
				if (cmdName === 'fork') {
					await this.handleForkSession();
					return;
				}
				if (cmdName === 'resume') {
					if (rest) {
						await this.switchSession({
							mode: 'resume',
							resumeSessionId: rest,
							includeInitialPrompt: false,
						});
					} else {
						await this.handleListSessions();
						this.pushNotice('info', 'Open the Sessions panel to resume a previous session.');
					}
					return;
				}
				if (cmdName === 'help') {
					const advertised = this.commands.map((c) => `/${c.name}`).join(', ');
					this.pushNotice(
						'info',
						`OpenCode GUI commands: /new, /fork, /resume [id], /help.` +
							(advertised ? ` OpenCode commands & skills: ${advertised}.` : '') +
							` Press Shift+Tab to cycle primary agents.`
					);
					return;
				}
			}
		}

		const client = this.client;
		if (!client || !client.isAlive || !this.sessionId) {
			this.pushNotice('error', 'OpenCode is not connected.');
			return;
		}

		// Mid-turn steering via OpenCode's `_session/steering` extension when a prompt is already active.
		if (this.activePromptCount > 0) {
			if (!this.steeringSupported) {
				this.pushNotice(
					'info',
					'OpenCode is currently running a turn. Wait for it to finish or click Stop first.'
				);
				return;
			}
			await this.handleSteerPrompt(client, text);
			return;
		}

		await this.dispatchSessionPrompt(client, text, true);
	}

	private async handleSteerPrompt(client: AcpClient, text: string): Promise<void> {
		const sessionId = this.sessionId;
		if (!sessionId) {
			return;
		}

		this.finishActiveStreamingText();
		this.lastPromptText = text;
		this.lastLocalUserPrompt = text;
		this.appendMessageChunk('user', text, undefined);
		this.flushEmit();

		try {
			const res = await client.request<AcpSteeringResponse>('_session/steering', {
				sessionId,
				prompt: [{ type: 'text', text }],
				_meta: {
					steering: { idleBehavior: 'promptRequired' },
				},
			});
			if (this.disposed || this.client !== client) {
				return;
			}
			if (res?.outcome === 'promptRequired') {
				// Active turn completed before steer was processed; send as a normal prompt.
				await this.dispatchSessionPrompt(client, text, false);
				return;
			}
			// 'injected' or 'startedNewTurn': accepted by OpenCode.
		} catch (err) {
			if (this.disposed || this.client !== client) {
				return;
			}
			if (err instanceof AcpRpcError && (err.code === -32601 || err.code === -32602)) {
				this.steeringSupported = false;
				this.pushNotice(
					'info',
					'Mid-turn steering is not supported by this OpenCode version. Wait for the current turn to finish or click Stop.'
				);
				return;
			}
			this.pushNotice('error', `Steer failed: ${formatOpenCodeRpcError(err)}`);
		}
	}

	private async dispatchSessionPrompt(
		client: AcpClient,
		text: string,
		appendLocalUserBubble: boolean
	): Promise<void> {
		const sessionId = this.sessionId;
		if (!sessionId) {
			return;
		}

		if (appendLocalUserBubble) {
			this.finishActiveStreamingText();
			this.lastPromptText = text;
			this.lastLocalUserPrompt = text;
			this.appendMessageChunk('user', text, undefined);
		}
		this.lastTurnError = undefined;
		this.canRetry = false;
		this.retrying = undefined;
		this.activePromptCount++;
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
			if (this.disposed || this.client !== client) {
				return;
			}

			this.retrying = undefined;
			if (response?.usage) {
				if (typeof response.usage.inputTokens === 'number') {
					this.sessionPromptTokens += response.usage.inputTokens;
				}
				if (typeof response.usage.outputTokens === 'number') {
					this.sessionCompletionTokens += response.usage.outputTokens;
				}
			}

			this.finishActiveStreamingText();
			if (response?.stopReason === 'cancelled') {
				this.canRetry = true;
			} else if (response?.stopReason === 'refusal') {
				this.lastTurnError = 'OpenCode refused this request.';
				this.canRetry = true;
			} else if (response?.stopReason === 'max_tokens') {
				this.pushNotice('warning', 'Response stopped because the token limit was reached.');
			} else if (response?.stopReason === 'max_turn_requests') {
				this.pushNotice('warning', 'Turn stopped after reaching maximum tool requests.');
			}
		} catch (err) {
			if (this.disposed || this.client !== client) {
				return;
			}
			this.retrying = undefined;
			this.finishActiveStreamingText();
			if (this.isAuthRequiredError(err)) {
				this.enterNeedsAuth(
					'OpenCode requires provider authentication. Run `opencode auth login` in a terminal, then click Retry.'
				);
			} else {
				const msg = formatOpenCodeRpcError(err);
				this.lastTurnError = msg;
				this.canRetry = true;
				this.pushNotice('error', msg);
			}
		} finally {
			this.activePromptCount = Math.max(0, this.activePromptCount - 1);
			this.isRunning = this.activePromptCount > 0;
			this.flushEmit();
		}
	}

	private handleInterruptTurn(): void {
		const client = this.client;
		if (!client || !client.isAlive || !this.sessionId) {
			return;
		}
		client.notify('session/cancel', { sessionId: this.sessionId });
		this.cancelAllPendingInteractions();
		this.retrying = undefined;

		for (const entry of this.toolCallsById.values()) {
			if (
				entry.state.status === 'pending' ||
				entry.state.status === 'running' ||
				entry.state.status === 'blocked'
			) {
				entry.state = { status: 'cancelled', reason: 'Interrupted by user' };
				entry.generationStatus = 'completed';
				entry.updatedAt = Date.now();
			}
		}
		this.flushEmit();
	}

	private async handleRetryTurn(): Promise<void> {
		if (!this.lastPromptText || this.isRunning) {
			return;
		}
		await this.handleSendPrompt(this.lastPromptText);
	}

	private async handleSetModel(
		modelAlias: string,
		reasoningEffort?: string
	): Promise<void> {
		const client = this.client;
		if (!client || !client.isAlive || !this.sessionId) {
			return;
		}

		const modelOpt = this.findConfigOptionByCategory('model', 'model');
		if (modelOpt && modelOpt.type === 'select') {
			if (modelAlias && modelAlias !== modelOpt.currentValue) {
				await this.setConfigOptionInternal(client, modelOpt.id, modelAlias);
			}
		} else if (modelAlias) {
			try {
				await client.request('session/set_model', {
					sessionId: this.sessionId,
					modelId: modelAlias,
				});
				if (this.sessionModels) {
					this.sessionModels = {
						...this.sessionModels,
						currentModelId: modelAlias,
					};
				}
			} catch (err) {
				this.pushNotice('error', `Failed to set model: ${formatOpenCodeRpcError(err)}`);
			}
		}

		if (reasoningEffort !== undefined) {
			const effortOpt = this.findConfigOptionByCategory('thought_level', 'effort');
			if (effortOpt && effortOpt.type === 'select' && effortOpt.currentValue !== reasoningEffort) {
				await this.setConfigOptionInternal(client, effortOpt.id, reasoningEffort);
			}
		}

		this.flushEmit();
	}

	private async handleSetMode(modeId: string): Promise<void> {
		const client = this.client;
		if (!client || !client.isAlive || !this.sessionId) {
			return;
		}

		const modeOpt = this.findConfigOptionByCategory('mode', 'mode');
		if (modeOpt && modeOpt.type === 'select') {
			await this.setConfigOptionInternal(client, modeOpt.id, modeId);
			this.flushEmit();
			return;
		}

		try {
			await client.request('session/set_mode', {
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
			this.pushNotice('error', `Failed to switch agent: ${formatOpenCodeRpcError(err)}`);
		}
	}

	private async handleCycleMode(): Promise<void> {
		const { policies, active } = this.deriveModes();
		if (policies.length < 2) {
			return;
		}
		const currentIndex = active ? policies.findIndex((p) => p.name === active.name) : -1;
		const nextPolicy = policies[(currentIndex + 1) % policies.length];
		await this.handleSetMode(nextPolicy.name);
	}

	private async handleSetConfigOption(
		configId: string,
		value: string | boolean
	): Promise<void> {
		if (configId === AUTO_APPROVE_CONFIG_ID) {
			this.autoApprove = Boolean(value);
			this.flushEmit();
			return;
		}
		const client = this.client;
		if (!client || !client.isAlive || !this.sessionId) {
			return;
		}
		await this.setConfigOptionInternal(client, configId, value);
		this.flushEmit();
	}

	private async setConfigOptionInternal(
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
			const res = await client.request<AcpSetConfigOptionResponse>(
				'session/set_config_option',
				params
			);
			if (res && Array.isArray(res.configOptions)) {
				this.configOptions = res.configOptions;
				this.syncSessionModesFromConfigOptions();
			}
		} catch (err) {
			this.pushNotice(
				'error',
				`Failed to update "${configId}": ${formatOpenCodeRpcError(err)}`
			);
		}
	}

	private async handleListSessions(): Promise<void> {
		const client = this.client;
		if (!client || !client.isAlive) {
			return;
		}
		if (!this.agentCapabilities?.sessionCapabilities?.list) {
			this.sessionList = [];
			this.flushEmit();
			return;
		}
		try {
			this.sessionList = await this.fetchSessionList(client);
			this.flushEmit();
		} catch (err) {
			this.pushNotice('error', `Failed to list sessions: ${formatOpenCodeRpcError(err)}`);
		}
	}

	private async fetchSessionList(client: AcpClient): Promise<PublicSession[]> {
		const sessions: PublicSession[] = [];
		const seenSessionIds = new Set<string>();
		const seenCursors = new Set<string>();
		let cursor: string | undefined;

		for (let page = 0; page < MAX_SESSION_LIST_PAGES; page++) {
			const params: Record<string, unknown> = { cwd: this.activeCwd };
			if (cursor) {
				params.cursor = cursor;
			}
			const res = await client.request<AcpSessionListResponse>('session/list', params);
			for (const info of res.sessions ?? []) {
				// Hide child subagent sessions from the top-level session picker.
				if (parseChildSessionMeta(info._meta)) {
					continue;
				}
				if (!seenSessionIds.has(info.sessionId)) {
					seenSessionIds.add(info.sessionId);
					sessions.push(this.toPublicSession(info));
				}
			}

			const nextCursor =
				typeof res.nextCursor === 'string' && res.nextCursor.length > 0
					? res.nextCursor
					: undefined;
			if (!nextCursor || seenCursors.has(nextCursor)) {
				break;
			}
			seenCursors.add(nextCursor);
			cursor = nextCursor;
		}

		return sessions;
	}

	private handleProcessExit(
		client: AcpClient,
		code: number | null,
		signal: NodeJS.Signals | null
	): void {
		if (this.disposed || this.client !== client) {
			return;
		}
		this.cancelAllPendingInteractions();
		this.activePromptCount = 0;
		this.isRunning = false;
		this.retrying = undefined;

		const reason = signal ? `signal ${signal}` : `exit code ${code ?? 'unknown'}`;
		const stderr = client.getStderrTail();
		this.status = 'error';
		this.errorMessage = stderr
			? `OpenCode ACP process exited (${reason}).\n\nBackend stderr:\n${stderr}`
			: `OpenCode ACP process exited (${reason}).`;
		this.flushEmit();
	}

	private applySessionSetupResponse(res: AcpSessionSetupResponse): void {
		if (Array.isArray(res.configOptions)) {
			this.configOptions = res.configOptions;
		}
		if (res.modes) {
			this.sessionModes = res.modes;
		}
		if (res.models) {
			this.sessionModels = res.models;
		}
		if (Array.isArray(res.availableCommands)) {
			this.applyAvailableCommands(res.availableCommands);
		}
		this.syncSessionModesFromConfigOptions();
	}

	private applyAvailableCommands(rawCommands: readonly AcpAvailableCommand[]): void {
		this.commands = rawCommands.map((cmd) => ({
			name: cmd.name,
			description: cmd.description,
			inputHint: cmd.input?.hint ?? null,
		}));
	}

	private syncSessionModesFromConfigOptions(): void {
		const modeOpt = this.findConfigOptionByCategory('mode', 'mode');
		if (!modeOpt || modeOpt.type !== 'select') {
			return;
		}
		const choices = flattenSelectOptions(modeOpt.options);
		this.sessionModes = {
			currentModeId: modeOpt.currentValue,
			availableModes: choices.map((c) => ({
				id: c.value,
				name: c.name,
				description: c.description,
			})),
		};
	}

	private findConfigOptionByCategory(
		category: string,
		fallbackId?: string
	): AcpSessionConfigOption | undefined {
		const byCategory = this.configOptions.find((opt) => opt.category === category);
		if (byCategory) {
			return byCategory;
		}
		if (fallbackId) {
			return this.configOptions.find((opt) => opt.id === fallbackId);
		}
		return undefined;
	}

	private deriveModels(): {
		models: ModelConfigView[];
		activeModel: ModelConfigView | undefined;
	} {
		const effortOpt = this.findConfigOptionByCategory('thought_level', 'effort');
		const effortChoices =
			effortOpt && effortOpt.type === 'select'
				? flattenSelectOptions(effortOpt.options).map((c) => c.value)
				: [];
		const currentEffort =
			effortOpt && effortOpt.type === 'select' ? effortOpt.currentValue : undefined;

		const supportsImages = Boolean(this.agentCapabilities?.promptCapabilities?.image);
		const modelOpt = this.findConfigOptionByCategory('model', 'model');
		if (modelOpt && modelOpt.type === 'select') {
			const choices = flattenSelectOptions(modelOpt.options);
			const models: ModelConfigView[] = choices.map((choice) => ({
				alias: choice.value,
				name: choice.value,
				displayName: choice.name,
				supportsImages,
				thinking: choice.value === modelOpt.currentValue ? (currentEffort ?? '') : '',
				thinkingLevels:
					choice.value === modelOpt.currentValue && effortChoices.length > 0
						? effortChoices
						: [],
			}));
			const activeModel = models.find((m) => m.alias === modelOpt.currentValue);
			return { models, activeModel };
		}

		if (this.sessionModels) {
			const models: ModelConfigView[] = this.sessionModels.availableModels.map((m) => ({
				alias: m.modelId,
				name: m.modelId,
				displayName: m.name || m.modelId,
				supportsImages,
				thinking:
					m.modelId === this.sessionModels?.currentModelId ? (currentEffort ?? '') : '',
				thinkingLevels:
					m.modelId === this.sessionModels?.currentModelId && effortChoices.length > 0
						? effortChoices
						: [],
			}));
			const activeModel = models.find(
				(m) => m.alias === this.sessionModels?.currentModelId
			);
			return { models, activeModel };
		}

		return { models: [], activeModel: undefined };
	}

	private deriveModes(): {
		policies: ApprovalPolicySummary[];
		active: ApprovalPolicySummary | undefined;
	} {
		const modeOpt = this.findConfigOptionByCategory('mode', 'mode');
		if (modeOpt && modeOpt.type === 'select') {
			const choices = flattenSelectOptions(modeOpt.options);
			const policies: ApprovalPolicySummary[] = choices.map((c) => ({
				name: c.value,
				displayName: c.name,
				description: c.description ?? '',
				safety: mapModeSafety(c.value),
			}));
			const active = policies.find((p) => p.name === modeOpt.currentValue);
			return { policies, active };
		}

		if (this.sessionModes) {
			const policies: ApprovalPolicySummary[] = this.sessionModes.availableModes.map(
				(m) => ({
					name: m.id,
					displayName: m.name,
					description: m.description ?? '',
					safety: mapModeSafety(m.id),
				})
			);
			const active = policies.find((p) => p.name === this.sessionModes?.currentModeId);
			return { policies, active };
		}

		return { policies: [], active: undefined };
	}

	private deriveExtraConfigOptions(): HarnessConfigOption[] {
		const handledIds = new Set<string>();
		const modelOpt = this.findConfigOptionByCategory('model', 'model');
		if (modelOpt) {
			handledIds.add(modelOpt.id);
		}
		const effortOpt = this.findConfigOptionByCategory('thought_level', 'effort');
		if (effortOpt) {
			handledIds.add(effortOpt.id);
		}
		const modeOpt = this.findConfigOptionByCategory('mode', 'mode');
		if (modeOpt) {
			handledIds.add(modeOpt.id);
		}

		const extras: HarnessConfigOption[] = [];
		for (const opt of this.configOptions) {
			if (handledIds.has(opt.id)) {
				continue;
			}
			if (opt.type === 'select') {
				extras.push({
					id: opt.id,
					name: opt.name,
					description: opt.description ?? undefined,
					category: opt.category ?? undefined,
					type: 'select',
					currentValue: opt.currentValue,
					options: flattenSelectOptions(opt.options),
				});
			} else if (opt.type === 'boolean') {
				extras.push({
					id: opt.id,
					name: opt.name,
					description: opt.description ?? undefined,
					category: opt.category ?? undefined,
					type: 'boolean',
					currentValue: opt.currentValue,
				});
			}
		}

		// Expose OpenCode's --auto permission auto-approval as an interactive GUI toggle.
		extras.push({
			id: AUTO_APPROVE_CONFIG_ID,
			name: 'Auto-approve',
			description: 'Automatically approve permission requests (equivalent to opencode --auto)',
			category: 'permissions',
			type: 'boolean',
			currentValue: this.autoApprove,
		});

		return extras;
	}

	private toPublicSession(info: AcpSessionInfo): PublicSession {
		const ts = info.updatedAt ? Date.parse(info.updatedAt) : Date.now();
		const safeTs = Number.isFinite(ts) ? ts : Date.now();
		return {
			id: info.sessionId,
			cwd: info.cwd,
			title: info.title ?? undefined,
			createdAt: safeTs,
			updatedAt: safeTs,
			status: { type: 'idle' },
		};
	}

	private buildStatsSnapshot(): AgentStatsSnapshot | undefined {
		if (
			this.contextUsed <= 0 &&
			this.contextWindow <= 0 &&
			this.sessionPromptTokens <= 0 &&
			this.sessionCompletionTokens <= 0
		) {
			return undefined;
		}
		return {
			steps: 0,
			sessionPromptTokens: this.sessionPromptTokens || this.contextUsed,
			sessionCompletionTokens: this.sessionCompletionTokens,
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
		const { policies, active: activePolicy } = this.deriveModes();
		const extraConfigOptions = this.deriveExtraConfigOptions();
		const plans = Array.from(this.plansById.values());

		const title = this.sessionTitle?.trim() || 'OpenCode';

		return {
			harnessId: this.id,
			displayName: 'OpenCode',
			settingsQuery: 'omvs.opencode.executablePath',
			composerPlaceholder: 'Ask OpenCode… (type / for commands & skills)',
			modeLabel: 'Primary agent (Shift+Tab to cycle)',
			status: this.status,
			cwd: this.activeCwd,
			sessionId: this.sessionId,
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
			activeAgent: undefined,
			commands: [...this.commands],
			builtinCommands: [...OPENCODE_BUILTIN_SLASH_COMMANDS],
			skills: [],
			stats: this.buildStatsSnapshot(),
			contextWindow: this.contextWindow,
			usageCost: this.usageCost,
			plans: plans.length > 0 ? plans : undefined,
			configOptions: extraConfigOptions.length > 0 ? extraConfigOptions : undefined,
			capabilities: {
				canForkSession: Boolean(this.agentCapabilities?.sessionCapabilities?.fork),
				canRenameSession: Boolean(this.agentCapabilities?.sessionCapabilities?.title),
				canDeleteSession: Boolean(this.agentCapabilities?.sessionCapabilities?.delete),
				canCompactSession: this.commands.some((c) => c.name.toLowerCase() === 'compact'),
				canCycleMode: policies.length > 1,
				supportsSteer: this.steeringSupported,
			},
			validationWarnings: [],
			notices: [...this.notices],
			authDetails: this.authDetails,
			sessionList: this.sessionList,
			errorMessage: this.errorMessage,
			hasUnderlyingTerminal: this.options.hasUnderlyingTerminal,
		};
	}

	private resetSessionState(): void {
		this.sessionId = undefined;
		this.sessionTitle = undefined;
		this.history = [];
		this.activeUserMessageId = undefined;
		this.activeAssistantMessageId = undefined;
		this.activeThoughtMessageId = undefined;
		this.lastLocalUserPrompt = undefined;
		this.toolCallsById.clear();
		this.toolCallStartTime.clear();
		this.childSessionsById.clear();
		this.plansById.clear();
		this.contextUsed = 0;
		this.contextWindow = 0;
		this.sessionPromptTokens = 0;
		this.sessionCompletionTokens = 0;
		this.usageCost = undefined;
		this.activePromptCount = 0;
		this.isRunning = false;
		this.canRetry = false;
		this.lastTurnError = undefined;
		this.retrying = undefined;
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
		if (err instanceof Error && /auth(?:entication)? required/i.test(err.message)) {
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
				`Could not find "opencode" on PATH. ` +
				`Install OpenCode, configure "omvs.opencode.executablePath" in Settings, ` +
				`or click "Raw TUI" to launch opencode in the terminal.${stderrBlock}`
			);
		}

		return `Failed to start OpenCode: ${rawMessage}${stderrBlock}`;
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

export const opencodeHarnessDefinition: HarnessDefinition = {
	id: 'opencode',
	displayName: 'OpenCode',
	commandNames: ['opencode'],
	executablePathSetting: 'opencode.executablePath',
	extraArgsSetting: 'opencode.extraArgs',
	shouldInterceptArgs: isInteractiveOpenCodeInvocation,
	createSession: (options) => new OpenCodeSession(options),
};
