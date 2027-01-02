export interface OmpModelCost {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
}

export interface OmpModelThinkingConfig {
	defaultLevel?: string;
	efforts?: string[];
	mode?: string;
	requiresEffort?: boolean;
}

export interface OmpModelInfo {
	id: string;
	provider: string;
	name?: string;
	api?: string;
	contextWindow?: number;
	maxTokens?: number;
	reasoning?: boolean;
	input?: string[];
	cost?: OmpModelCost;
	thinking?: OmpModelThinkingConfig;
	tps?: number;
	supportsTools?: boolean;
}

export interface OmpTodoTask {
	content: string;
	status: 'pending' | 'in_progress' | 'completed' | 'abandoned' | string;
	priority?: 'high' | 'medium' | 'low';
}

export interface OmpTodoPhase {
	name: string;
	tasks: OmpTodoTask[];
}

export interface OmpAdvisorInfo {
	name: string;
	status?: string;
	model?: {
		provider?: string;
		id?: string;
	};
}

export interface OmpContextUsage {
	tokens: number;
	contextWindow: number;
	percent?: number;
}

export interface OmpModelPresetsState {
	names: string[];
	active: string | null;
}

export interface OmpQueuedMessagesState {
	steering: string[];
	followUp: string[];
	liveSteered?: number;
}

export interface OmpGoalState {
	objective?: string;
	title?: string;
	status?: string;
	paused?: boolean;
	budget?: number | null;
	[key: string]: unknown;
}

export interface OmpLoopState {
	active?: boolean;
	paused?: boolean;
	prompt?: string;
	iteration?: number;
	maxIterations?: number;
	[key: string]: unknown;
}

export interface OmpStateData {
	model?: OmpModelInfo | null;
	thinkingLevel?: string;
	configuredThinkingLevel?: string;
	thinkingLevels?: string[];
	isStreaming?: boolean;
	isCompacting?: boolean;
	steeringMode?: 'one-at-a-time' | 'all' | string;
	followUpMode?: 'one-at-a-time' | 'all' | string;
	interruptMode?: 'immediate' | 'wait' | string;
	sessionId?: string;
	sessionFile?: string;
	sessionName?: string;
	autoCompactionEnabled?: boolean;
	autoRetryEnabled?: boolean;
	queuedMessageCount?: number;
	queuedMessages?: OmpQueuedMessagesState;
	todoPhases?: OmpTodoPhase[];
	fastModeEnabled?: boolean;
	fastModeActive?: boolean;
	fastModeSupported?: boolean;
	slowModeEnabled?: boolean;
	slowModeSupported?: boolean;
	planModeEnabled?: boolean;
	extendedContextEnabled?: boolean;
	advisorEnabled?: boolean;
	advisors?: OmpAdvisorInfo[];
	tokensPerSecond?: number | null;
	messageCount?: number;
	contextUsage?: OmpContextUsage | null;
	modelPresets?: OmpModelPresetsState | null;
	goal?: OmpGoalState | null;
	loop?: OmpLoopState | null;
	hasPendingAsyncWork?: boolean;
	isSettled?: boolean;
}

export interface OmpSessionStatsData {
	sessionId?: string;
	userMessages?: number;
	assistantMessages?: number;
	toolCalls?: number;
	toolResults?: number;
	totalMessages?: number;
	tokens?: {
		input?: number;
		output?: number;
		reasoning?: number;
		cacheRead?: number;
		cacheWrite?: number;
		total?: number;
	};
	cost?: number;
	premiumRequests?: number;
	contextUsage?: OmpContextUsage | null;
}

export interface OmpAvailableCommandSubcommand {
	name: string;
	description?: string;
	usage?: string;
}

export interface OmpAvailableCommand {
	name: string;
	description: string;
	source?: string;
	input?: {
		hint?: string;
	} | null;
	subcommands?: OmpAvailableCommandSubcommand[];
}

export type OmpContentBlock =
	| { type: 'text'; text: string }
	| {
			type: 'thinking';
			thinking?: string;
			text?: string;
			duration?: number;
			summary?: boolean;
	  }
	| {
			type: 'toolCall';
			id: string;
			name: string;
			arguments?: Record<string, unknown>;
	  }
	| { type: 'image'; data?: string; mimeType?: string; uri?: string }
	| { type: string; [key: string]: unknown };

export interface OmpMessageUsage {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	totalTokens?: number;
	reasoningTokens?: number;
	cost?: {
		input?: number;
		output?: number;
		cacheRead?: number;
		cacheWrite?: number;
		total?: number;
	};
}

export interface OmpMessage {
	role:
		| 'user'
		| 'assistant'
		| 'toolResult'
		| 'bashExecution'
		| 'compactionSummary'
		| 'branchSummary'
		| 'custom'
		| string;
	content?: string | OmpContentBlock[];
	toolCallId?: string;
	toolName?: string;
	details?: Record<string, unknown>;
	isError?: boolean;
	usage?: OmpMessageUsage;
	stopReason?: string;
	errorMessage?: string;
	model?: string;
	provider?: string;
	timestamp?: number;
	duration?: number;
	command?: string;
	output?: string;
	exitCode?: number;
	cancelled?: boolean;
	summary?: string;
}

export interface OmpAssistantMessageEvent {
	type:
		| 'start'
		| 'thinking_start'
		| 'thinking_delta'
		| 'thinking_end'
		| 'text_start'
		| 'text_delta'
		| 'text_end'
		| 'toolcall_start'
		| 'toolcall_delta'
		| 'toolcall_end'
		| 'done'
		| 'error'
		| string;
	contentIndex?: number;
	delta?: string;
	content?: string;
	toolCall?: {
		type?: string;
		id: string;
		name: string;
		arguments?: Record<string, unknown>;
	};
	partial?: OmpMessage;
	reason?: string;
	error?: OmpMessage | string;
}

export interface OmpToolResultPayload {
	content?: OmpContentBlock[];
	details?: Record<string, unknown>;
}

export interface OmpBashResultData {
	exitCode?: number;
	cancelled?: boolean;
	workingDir?: string;
	output?: string;
	truncated?: boolean;
	totalLines?: number;
	totalBytes?: number;
	outputLines?: number;
	outputBytes?: number;
}

export interface OmpExtensionUiRequest {
	type: 'extension_ui_request';
	id: string;
	method:
		| 'select'
		| 'confirm'
		| 'input'
		| 'editor'
		| 'form'
		| 'cancel'
		| 'notify'
		| 'setStatus'
		| 'setWidget'
		| 'setTitle'
		| 'set_editor_text'
		| string;
	targetId?: string;
	title?: string;
	message?: string;
	options?: string[];
	placeholder?: string;
	prefill?: string;
	html?: string;
	approval?: boolean;
	toolCallId?: string;
	notifyType?: 'info' | 'warning' | 'error' | string;
	statusKey?: string;
	statusText?: string;
	widgetKey?: string;
	widgetLines?: string[];
	text?: string;
	timeout?: number;
}

export interface OmpExtensionUiResponse {
	type: 'extension_ui_response';
	id: string;
	value?: string;
	confirmed?: boolean;
	data?: Record<string, unknown>;
	cancelled?: boolean;
}

export interface OmpRpcResponse {
	type: 'response';
	id?: string;
	command: string;
	success: boolean;
	data?: unknown;
	error?: string;
}

export type OmpRpcEvent =
	| {
			type: 'ready';
			protocolVersion?: number;
			supportedProtocolVersions?: number[];
			supportsBashExcludeFromContext?: boolean;
	  }
	| OmpRpcResponse
	| { type: 'available_commands_update'; commands: OmpAvailableCommand[] }
	| { type: 'agent_start' }
	| { type: 'agent_end'; messages?: OmpMessage[]; isTerminal?: boolean; yielded?: boolean }
	| { type: 'turn_start' }
	| { type: 'turn_end'; message?: OmpMessage; toolResults?: OmpMessage[] }
	| { type: 'message_start'; message: OmpMessage; messageId?: string }
	| {
			type: 'message_update';
			message?: OmpMessage;
			assistantMessageEvent?: OmpAssistantMessageEvent;
			messageId?: string;
	  }
	| { type: 'message_end'; message: OmpMessage; messageId?: string }
	| {
			type: 'tool_execution_start';
			toolCallId: string;
			toolName: string;
			args?: Record<string, unknown>;
	  }
	| {
			type: 'tool_execution_update';
			toolCallId: string;
			toolName: string;
			args?: Record<string, unknown>;
			partialResult?: OmpToolResultPayload;
	  }
	| {
			type: 'tool_execution_end';
			toolCallId: string;
			toolName: string;
			result?: OmpToolResultPayload;
			isError?: boolean;
	  }
	| { type: 'command_output'; text: string }
	| OmpExtensionUiRequest
	| { type: 'model_changed'; model?: OmpModelInfo }
	| { type: 'thinking_level_changed'; thinkingLevel?: string }
	| { type: 'auto_compaction_start'; reason?: string }
	| {
			type: 'auto_compaction_end';
			result?: { summary?: string; tokensBefore?: number } | null;
			aborted?: boolean;
			willRetry?: boolean;
			errorMessage?: string;
	  }
	| {
			type: 'auto_retry_start';
			attempt?: number;
			maxAttempts?: number;
			delayMs?: number;
			errorMessage?: string;
	  }
	| { type: 'auto_retry_end'; success?: boolean; attempt?: number; finalError?: string }
	| {
			type: 'todo_reminder';
			todos?: OmpTodoTask[];
			attempt?: number;
			maxAttempts?: number;
	  }
	| {
			type: 'prompt_result';
			id?: string;
			agentInvoked?: boolean;
			status?: string;
			sessionSettled?: boolean;
	  }
	| { type: 'session_settled' }
	| { type: 'extension_error'; extensionPath?: string; event?: string; error?: string }
	| { type: string; [key: string]: unknown };
