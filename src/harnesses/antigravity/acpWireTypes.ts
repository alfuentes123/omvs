export interface AcpImplementationInfo {
	name: string;
	title?: string | null;
	version: string;
}

export interface AcpClientCapabilities {
	auth?: {
		terminal?: boolean;
	};
	fs?: {
		readTextFile?: boolean;
		writeTextFile?: boolean;
	};
	terminal?: boolean;
	elicitation?: {
		form?: Record<string, unknown> | null;
		url?: Record<string, unknown> | null;
	};
	plan?: Record<string, unknown> | null;
	session?: {
		notices?: Record<string, unknown> | null;
		compaction?: Record<string, unknown> | null;
		configOptions?: {
			boolean?: Record<string, unknown> | null;
		};
	};
	_meta?: Record<string, unknown>;
}

export interface AcpSessionCapabilities {
	list?: Record<string, unknown> | null;
	delete?: Record<string, unknown> | null;
	title?: Record<string, unknown> | null;
	additionalDirectories?: Record<string, unknown> | null;
	systemPrompt?: Record<string, unknown> | null;
	options?: Record<string, unknown> | null;
	resume?: Record<string, unknown> | null;
	fork?: Record<string, unknown> | null;
	close?: Record<string, unknown> | null;
}

export interface AcpAgentCapabilities {
	loadSession?: boolean;
	promptCapabilities?: {
		image?: boolean;
		audio?: boolean;
		embeddedContext?: boolean;
	};
	mcpCapabilities?: {
		http?: boolean;
		sse?: boolean;
	};
	sessionCapabilities?: AcpSessionCapabilities;
	auth?: {
		logout?: Record<string, unknown> | null;
		status?: Record<string, unknown> | null;
	};
	_meta?: Record<string, unknown>;
}

export interface AcpAuthMethod {
	id: string;
	name: string;
	description?: string | null;
	type?: string;
	args?: string[];
	env?: Record<string, string>;
	_meta?: Record<string, unknown>;
}

export interface AcpInitializeParams {
	protocolVersion: number;
	clientCapabilities?: AcpClientCapabilities;
	clientInfo?: AcpImplementationInfo;
}

export interface AcpInitializeResponse {
	protocolVersion: number;
	agentCapabilities?: AcpAgentCapabilities;
	agentInfo?: AcpImplementationInfo;
	authMethods?: AcpAuthMethod[];
	_meta?: Record<string, unknown>;
}

export interface AcpAuthAccount {
	label?: string;
	active?: boolean;
	email?: string;
	organization?: string;
}

export interface AcpAuthStatusResponse {
	state: 'authenticated' | 'unauthenticated' | 'not_required' | 'unknown' | string;
	accounts?: AcpAuthAccount[];
}

export interface AcpConfigSelectOption {
	value: string;
	name: string;
	description?: string | null;
	_meta?: Record<string, unknown>;
}

export interface AcpConfigSelectGroup {
	group: string;
	name: string;
	options: AcpConfigSelectOption[];
	_meta?: Record<string, unknown>;
}

export interface AcpSelectConfigOption {
	id: string;
	name: string;
	description?: string | null;
	category?: string | null;
	type: 'select';
	currentValue: string;
	options: Array<AcpConfigSelectOption | AcpConfigSelectGroup>;
	_meta?: Record<string, unknown>;
}

export interface AcpBooleanConfigOption {
	id: string;
	name: string;
	description?: string | null;
	category?: string | null;
	type: 'boolean';
	currentValue: boolean;
	_meta?: Record<string, unknown>;
}

export type AcpSessionConfigOption = AcpSelectConfigOption | AcpBooleanConfigOption;

export interface AcpSessionMode {
	id: string;
	name: string;
	description?: string | null;
}

export interface AcpSessionModeState {
	currentModeId: string;
	availableModes: AcpSessionMode[];
}

export interface AcpSessionModelInfo {
	modelId: string;
	name?: string;
	description?: string | null;
}

export interface AcpSessionModelState {
	currentModelId: string;
	availableModels: AcpSessionModelInfo[];
}

export interface AcpAvailableCommand {
	name: string;
	description: string;
	input?: {
		hint?: string;
	} | null;
}

export interface AcpSessionSetupResponse {
	sessionId?: string;
	configOptions?: AcpSessionConfigOption[];
	modes?: AcpSessionModeState;
	models?: AcpSessionModelState;
	availableCommands?: AcpAvailableCommand[];
}

export interface AcpSessionNewResponse extends AcpSessionSetupResponse {
	sessionId: string;
}

export interface AcpSessionForkResponse extends AcpSessionSetupResponse {
	sessionId: string;
}

export interface AcpSessionInfo {
	sessionId: string;
	cwd: string;
	additionalDirectories?: string[];
	title?: string | null;
	updatedAt?: string | null;
	_meta?: Record<string, unknown>;
}

export interface AcpSessionListResponse {
	sessions: AcpSessionInfo[];
	nextCursor?: string | null;
}

export interface AcpSetConfigOptionResponse {
	configOptions: AcpSessionConfigOption[];
}

export interface AcpSetTitleResponse {
	title: string;
}

export interface AcpPromptUsage {
	inputTokens?: number;
	outputTokens?: number;
	totalTokens?: number;
	cachedReadTokens?: number;
	cachedWriteTokens?: number;
}

export interface AcpPromptResponse {
	stopReason: 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled' | string;
	usage?: AcpPromptUsage | null;
	_meta?: Record<string, unknown>;
}

export interface AcpSteeringResponse {
	outcome: 'injected' | 'promptRequired' | 'startedNewTurn' | string;
}

export type AcpContentBlock =
	| { type: 'text'; text: string }
	| { type: 'image'; data?: string; mimeType?: string; uri?: string }
	| { type: 'audio'; data?: string; mimeType?: string }
	| { type: 'resource_link'; uri: string; name?: string; title?: string; description?: string; mimeType?: string }
	| { type: 'resource'; resource: { uri: string; text?: string; blob?: string; mimeType?: string } };

export interface AcpToolCallLocation {
	path: string;
	line?: number | null;
}

export type AcpToolCallContentItem =
	| { type: 'content'; content: AcpContentBlock }
	| { type: 'diff'; path: string; oldText?: string | null; newText: string }
	| { type: 'terminal'; terminalId: string }
	| { type: 'session'; sessionId: string };

export type AcpToolCallStatus = 'pending' | 'in_progress' | 'completed' | 'failed';

export interface AcpToolCallUpdatePayload {
	toolCallId: string;
	title?: string | null;
	name?: string | null;
	kind?: string | null;
	status?: AcpToolCallStatus | null;
	content?: AcpToolCallContentItem[] | null;
	locations?: AcpToolCallLocation[] | null;
	rawInput?: unknown;
	rawOutput?: unknown;
	_meta?: Record<string, unknown>;
}

export interface AcpPlanEntry {
	content: string;
	priority?: 'high' | 'medium' | 'low';
	status: 'pending' | 'in_progress' | 'completed';
}

export type AcpPlanObject =
	| {
			type: 'items';
			planId: string;
			entries: AcpPlanEntry[];
	  }
	| {
			type: 'markdown';
			planId: string;
			content: string;
			path?: string | null;
	  };

export type AcpSessionUpdate =
	| {
			sessionUpdate: 'user_message_chunk';
			messageId?: string | null;
			content: AcpContentBlock;
			_meta?: Record<string, unknown>;
	  }
	| {
			sessionUpdate: 'agent_message_chunk';
			messageId?: string | null;
			content: AcpContentBlock;
			_meta?: Record<string, unknown>;
	  }
	| {
			sessionUpdate: 'agent_thought_chunk';
			messageId?: string | null;
			content: AcpContentBlock;
			_meta?: Record<string, unknown>;
	  }
	| ({
			sessionUpdate: 'tool_call';
	  } & AcpToolCallUpdatePayload)
	| ({
			sessionUpdate: 'tool_call_update';
	  } & AcpToolCallUpdatePayload)
	| {
			sessionUpdate: 'plan';
			entries: AcpPlanEntry[];
	  }
	| {
			sessionUpdate: 'plan_update';
			plan: AcpPlanObject;
	  }
	| {
			sessionUpdate: 'plan_removed';
			planId: string;
	  }
	| {
			sessionUpdate: 'available_commands_update';
			availableCommands: AcpAvailableCommand[];
	  }
	| {
			sessionUpdate: 'current_mode_update';
			currentModeId: string;
	  }
	| {
			sessionUpdate: 'config_option_update';
			configOptions: AcpSessionConfigOption[];
	  }
	| {
			sessionUpdate: 'session_info_update';
			title?: string | null;
			updatedAt?: string | null;
			_meta?: Record<string, unknown>;
	  }
	| {
			sessionUpdate: 'usage_update';
			used: number;
			size: number;
			cost?: {
				amount: number;
				currency: string;
			} | null;
	  }
	| {
			sessionUpdate: 'notice';
			severity: 'info' | 'warning' | 'error' | string;
			title: string;
			description?: string | null;
	  }
	| {
			sessionUpdate: 'compaction_update';
			compactionId: string;
			status: 'in_progress' | 'completed' | 'failed' | 'cancelled' | string;
			summary?: AcpContentBlock[] | null;
			error?: string | null;
	  }
	| {
			sessionUpdate: 'compaction_summary_chunk';
			compactionId: string;
			content: AcpContentBlock;
	  };

export interface AcpPermissionOption {
	optionId: string;
	name: string;
	kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | string;
}

export interface AcpRequestPermissionParams {
	sessionId: string;
	toolCall: AcpToolCallUpdatePayload;
	options: AcpPermissionOption[];
}

export type AcpRequestPermissionOutcome =
	| { outcome: 'selected'; optionId: string }
	| { outcome: 'cancelled' };

export interface AcpRequestPermissionResponse {
	outcome: AcpRequestPermissionOutcome;
}

export interface AcpJsonSchemaProperty {
	type?: string;
	title?: string;
	description?: string;
	default?: unknown;
	enum?: unknown[];
	enumNames?: string[];
	oneOf?: Array<{ const: unknown; title?: string }>;
	items?: {
		type?: string;
		enum?: unknown[];
		anyOf?: Array<{ const: unknown; title?: string }>;
		oneOf?: Array<{ const: unknown; title?: string }>;
	};
	minLength?: number;
	maxLength?: number;
	minimum?: number;
	maximum?: number;
	format?: string;
}

export interface AcpElicitationSchema {
	type: 'object';
	properties?: Record<string, AcpJsonSchemaProperty>;
	required?: string[];
}

export interface AcpElicitationCreateParams {
	sessionId?: string;
	toolCallId?: string;
	requestId?: string;
	mode: 'form' | 'url' | string;
	message: string;
	requestedSchema?: AcpElicitationSchema;
	url?: string;
	elicitationId?: string;
}

export interface AcpElicitationCreateResponse {
	action: 'accept' | 'decline' | 'cancel';
	content?: Record<string, unknown>;
}
