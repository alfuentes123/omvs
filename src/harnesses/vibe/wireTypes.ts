export interface ClientInfo {
	name: string;
	version: string;
	title?: string | null;
	entrypoint?: 'cli' | 'acp' | 'desktop' | 'vscode' | 'programmatic' | 'unknown';
}

export interface ClientCapabilities {
	callbackKinds?: Array<'approval' | 'user_input' | 'connector_auth'>;
	turnSteered?: boolean;
}

export interface InitializeParams {
	clientInfo: ClientInfo;
	capabilities?: ClientCapabilities;
}

export interface ServerInfo {
	name: string;
	version: string;
}

export interface InitializeResponse {
	serverInfo: ServerInfo;
	protocolVersion?: number | null;
	processId?: number | null;
	shellCommandSyntax?: 'posix' | 'cmd' | null;
}

export interface ModelRequirementView {
	kind: 'higher_plan';
}

export interface MissingApiKeyView {
	provider: string;
	envVar: string;
}

export interface ModelConfigView {
	name: string;
	alias: string;
	thinking: string;
	supportsImages: boolean;
	displayName: string;
	maxContextLength?: number | null;
	autoCompactThreshold?: number | null;
	thinkingLevels: string[];
	thinkingLevelLabels?: Record<string, string>;
	imageDelivery?: 'native' | 'resource_link' | null;
	source?: 'admin' | 'catalog' | 'project' | 'local' | null;
	requires?: ModelRequirementView | null;
	missingApiKey?: MissingApiKeyView | null;
	costBudgetAvailable?: boolean;
}

export interface ConfigView {
	activeModel: ModelConfigView;
	activeModelPinned: boolean;
	imagesSupported?: boolean;
	defaultModelAlias: string;
	defaultAgent?: string;
	defaultApprovalPolicy?: string;
	models: ModelConfigView[];
	validationWarnings: string[];
}

export interface AgentSummary {
	name: string;
	displayName: string;
	description: string;
	agentType: string;
}

export interface ApprovalPolicySummary {
	name: string;
	displayName: string;
	description: string;
	safety: string;
}

export interface SkillSummary {
	name: string;
	description: string;
	prompt: string;
	userInvocable?: boolean;
	source?: string;
	scope?: string;
	enabled?: boolean;
	active?: boolean;
}

export interface ToolSummary {
	name: string;
}

export interface CommandSummary {
	name: string;
	description: string;
	inputHint?: string | null;
}

export interface ConfigIssue {
	file: string;
	message: string;
	code?: string | null;
}

export interface AgentStatsSnapshot {
	steps: number;
	modelCalls?: number | null;
	sessionPromptTokens: number;
	sessionCompletionTokens: number;
	sessionCachedTokens: number;
	inputPricePerMillion?: number;
	outputPricePerMillion?: number;
	cachedInputPricePerMillion?: number | null;
	toolCallsAgreed: number;
	toolCallsRejected: number;
	toolCallsFailed: number;
	toolCallsSucceeded: number;
	contextTokens: number;
	lastTurnPromptTokens: number;
	lastTurnCompletionTokens: number;
	lastTurnCachedTokens: number;
	lastTurnDuration: number;
	tokensPerSecond: number;
}

export interface RuntimeSnapshot {
	config: ConfigView;
	activeAgent: AgentSummary;
	agents: AgentSummary[];
	activeApprovalPolicy: ApprovalPolicySummary;
	approvalPolicies: ApprovalPolicySummary[];
	skills: SkillSummary[];
	tools: ToolSummary[];
	stats: AgentStatsSnapshot;
	contextWindow: number;
	issues: ConfigIssue[];
	hooksCount?: number;
	bypassToolPermissions?: boolean;
}

export interface SessionLogSummary {
	enabled: boolean;
	sessionId?: string | null;
	persisted?: boolean;
	path?: string | null;
	title?: string | null;
}

export interface RuntimeReadResponse {
	runtime: RuntimeSnapshot;
	sessionLog: SessionLogSummary;
	ready: boolean;
}

export interface RuntimeMutationResponse {
	runtime: RuntimeSnapshot;
	status?: 'applied' | 'pending';
}

export interface ConfigWriteResponse {
	config?: ConfigView;
	runtime?: RuntimeSnapshot;
	status?: 'applied' | 'pending';
	rejected?: boolean;
	reason?: string | null;
	failures?: string[];
}

export interface TextContentBlock {
	type: 'text';
	text: string;
}

export interface ImageContentBlock {
	type: 'image';
	attachment: {
		alias: string;
		mimeType: string;
		source: { kind: 'file'; path: string } | { kind: 'inline'; data: string };
	};
}

export interface ResourceContentBlock {
	type: 'resource';
	resource: Record<string, unknown>;
}

export type ContentBlock = TextContentBlock | ImageContentBlock | ResourceContentBlock;

export interface PublicError {
	message: string;
	code?: string | null;
	details?: unknown;
}

export interface EffectCallDisplay {
	summary: string;
	content?: string | null;
	suffix?: string;
	verb?: string;
	message?: string | null;
	settledVerb?: string;
	settledMessage?: string | null;
	statusText: string;
}

export interface EffectResultDisplay {
	success: boolean;
	verb?: string;
	message: string;
	warnings?: string[];
	approvalNote?: string | null;
	suffix?: string;
}

export interface EffectLocation {
	path: string;
	line?: number | null;
}

export interface EffectDiff {
	path: string;
	oldText?: string | null;
	newText: string;
}

export interface EffectDetail {
	kind: string;
	toolName: string;
	display: EffectCallDisplay;
	input?: unknown;
	childSessionId?: string | null;
	agentName?: string | null;
	locations?: EffectLocation[];
	diffs?: EffectDiff[];
}

export type EffectState =
	| { status: 'pending' }
	| { status: 'running'; outputText?: string }
	| { status: 'blocked'; callbackId: string; outputText?: string }
	| {
			status: 'completed';
			output?: unknown;
			outputText?: string;
			durationMs?: number;
			display?: EffectResultDisplay;
			decision?: 'execute' | 'skip' | null;
	  }
	| {
			status: 'failed';
			error: PublicError;
			output?: unknown;
			outputText?: string;
			durationMs?: number;
			display?: EffectResultDisplay;
	  }
	| {
			status: 'cancelled';
			reason: string;
			outputText?: string;
			durationMs?: number;
			display?: EffectResultDisplay | null;
	  }
	| {
			status: 'skipped';
			reason: string;
			display?: EffectResultDisplay;
	  };

export type ApprovalDecisionType =
	| 'approve'
	| 'approve_for_session'
	| 'approve_permanently'
	| 'deny'
	| 'cancel_turn';

export type PathGrantScope = 'exact' | 'directory_recursive';

export interface ApprovalDecision {
	type: ApprovalDecisionType;
	pathScope?: PathGrantScope | null;
	allowOutsideDefaultScope?: boolean;
}

export interface QuestionChoice {
	label: string;
	description?: string;
	recommended?: boolean;
}

export interface UserQuestion {
	question: string;
	context?: string;
	header?: string;
	options: QuestionChoice[];
	multiSelect?: boolean;
	hideOther?: boolean;
}

export interface UserQuestionRequest {
	questions: UserQuestion[];
	footerNote?: string | null;
}

export interface UserAnswer {
	question: string;
	answer: string;
	isOther?: boolean;
}

export interface UserQuestionResult {
	answers: UserAnswer[];
	cancelled: boolean;
}

export interface PermissionOptionChoice {
	optionId: string;
	name: string;
	kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | string;
}

export interface ApprovalCallbackDetail {
	kind: 'approval';
	effect: EffectDetail;
	requiredPermissions?: Array<Record<string, unknown>>;
	choices: ApprovalDecisionType[];
	permissionOptions?: PermissionOptionChoice[];
	pathScopeChoices?: PathGrantScope[];
	relatedEntryId?: string | null;
	reason?: string | null;
	gate?: string | null;
	resolvedPath?: string | null;
	outsideDefaultScope?: boolean | null;
}

export interface UserInputCallbackDetail {
	kind: 'user_input';
	request: UserQuestionRequest;
	relatedEntryId?: string | null;
}

export interface ElicitationFieldOption {
	value: string;
	label: string;
}

export interface ElicitationFormField {
	name: string;
	title: string;
	description?: string;
	fieldType: 'string' | 'number' | 'integer' | 'boolean' | 'enum' | 'multi_enum';
	required?: boolean;
	defaultValue?: unknown;
	options?: ElicitationFieldOption[];
	minLength?: number;
	maxLength?: number;
	minimum?: number;
	maximum?: number;
	format?: string;
}

export interface ElicitationCallbackDetail {
	kind: 'elicitation';
	message: string;
	fields: ElicitationFormField[];
	relatedEntryId?: string | null;
}

export type CallbackDetail =
	| ApprovalCallbackDetail
	| UserInputCallbackDetail
	| ElicitationCallbackDetail;

export type CallbackOutput =
	| {
			type: 'approval';
			decision: ApprovalDecision;
			feedback?: string | null;
	  }
	| {
			type: 'user_input';
			result: UserQuestionResult;
	  }
	| {
			type: 'elicitation';
			action: 'accept' | 'decline' | 'cancel';
			content?: Record<string, unknown>;
	  };

export type CallbackState =
	| { status: 'open' }
	| { status: 'answered'; output: CallbackOutput }
	| { status: 'cancelled'; reason: string }
	| { status: 'expired'; reason: string };

export interface PublicHistoryEntryBase {
	id: string;
	sessionId: string;
	turnId?: string | null;
	inputEntryId?: string | null;
	createdAt: number;
	updatedAt: number;
	generationStatus: 'in_progress' | 'completed';
	relatedEntryId?: string | null;
}

export interface PublicMessageEntry extends PublicHistoryEntryBase {
	type: 'message';
	role: 'system' | 'user' | 'assistant';
	content: ContentBlock[];
	source?: 'turn_start' | 'turn_steer' | 'harness' | null;
	outcome?: { type: 'committed' } | { type: 'discarded'; cause: string } | null;
}

export interface PublicReasoningEntry extends PublicHistoryEntryBase {
	type: 'reasoning';
	text: string;
	summary?: string[];
	outcome?: { type: 'committed' } | { type: 'discarded'; cause: string } | null;
}

export interface PublicEffectEntry extends PublicHistoryEntryBase {
	type: 'effect';
	title: string;
	detail: EffectDetail;
	state: EffectState;
	toolCallId?: string | null;
}

export interface PublicCallbackEntry extends PublicHistoryEntryBase {
	type: 'callback';
	callbackId: string;
	title: string;
	detail: CallbackDetail;
	state: CallbackState;
}

export interface PublicCheckpointEntry extends PublicHistoryEntryBase {
	type: 'checkpoint';
	kind: string;
	message?: string | null;
	details?: unknown;
}

export interface PublicNoticeEntry extends PublicHistoryEntryBase {
	type: 'notice';
	level: 'info' | 'warning' | 'error';
	message: string;
	detail: { kind: string; [key: string]: unknown };
}

export interface PublicAgentResultEntry extends PublicHistoryEntryBase {
	type: 'agent_result';
	agentPath: string;
	childSessionId?: string | null;
	outcome: 'completed' | 'failed' | 'cancelled';
	message?: string | null;
	output?: string | null;
}

export type PublicHistoryEntry =
	| PublicMessageEntry
	| PublicReasoningEntry
	| PublicEffectEntry
	| PublicCallbackEntry
	| PublicCheckpointEntry
	| PublicNoticeEntry
	| PublicAgentResultEntry;

export type PublicSessionStatus =
	| { type: 'idle' }
	| { type: 'running'; activeTurnId: string }
	| { type: 'blocked'; activeTurnId: string; callbackId: string; reason: string }
	| { type: 'failed'; message: string }
	| { type: 'archived' };

export interface PublicSession {
	id: string;
	title?: string | null;
	preview?: string;
	status: PublicSessionStatus;
	createdAt: number;
	updatedAt: number;
	bumpedAt?: number | null;
	cwd?: string | null;
	model?: string | null;
	reasoningEffort?: string | null;
	agent?: AgentSummary | null;
	approvalPolicy?: ApprovalPolicySummary | null;
}

export interface PublicTurn {
	id: string;
	sessionId: string;
	status: 'in_progress' | 'completed' | 'failed' | 'interrupted';
	inputEntryId?: string | null;
	startedAt: number;
	completedAt?: number | null;
	error?: PublicError | null;
	stopReason?: 'limit' | 'length' | null;
	finalAnswer?: string | null;
	retryable?: boolean;
}

export interface PublicRetryState {
	turnId?: string;
	category: string;
	detail: string;
	retryAt?: number | null;
	retryAttempt?: number | null;
}

export interface PublicSessionState {
	format?: string;
	eventId: number;
	session: PublicSession;
	isQuiescent?: boolean | null;
	history?: PublicHistoryEntry[] | null;
	turns?: PublicTurn[] | null;
	activeCallbacks: PublicCallbackEntry[];
	retrying?: PublicRetryState | null;
}

export type WorkspaceTrustDecision = 'trust_repo' | 'trust_cwd' | 'decline';
export type WorkspaceTrustStatus = 'trusted' | 'session' | 'untrusted';

export interface WorkspaceTrustDetails {
	cwd: string;
	repoRoot?: string | null;
	detectedFiles?: string[];
	repoDetectedFiles?: string[];
	repoExplicitlyUntrusted?: boolean;
	settingsPath: string;
	availableDecisions: WorkspaceTrustDecision[];
}

export interface WorkspaceTrustStatusResponse {
	status: WorkspaceTrustStatus;
	details?: WorkspaceTrustDetails | null;
}

export interface JsonPatchOperation {
	op: 'add' | 'append' | 'replace' | 'remove' | 'test';
	path: string;
	value?: unknown;
}

export interface SessionListResponse {
	items: PublicSession[];
	nextCursor?: string | null;
	previousCursor?: string | null;
}

export interface AccountView {
	status: string;
	plan?: { kind: string; name: string; title?: string | null } | null;
	budget?: {
		usagePercentage: number;
		resetAt?: string | null;
		paygEnabled?: boolean;
		windows?: Array<{ name: string; usagePercentage: number; resetsAt?: string | null }>;
	} | null;
	organizationName?: string | null;
	workspaceName?: string | null;
}

export interface AccountReadResponse {
	account: AccountView;
}
