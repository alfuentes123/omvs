import type {
	AgentStatsSnapshot,
	AgentSummary,
	ApprovalDecisionType,
	ApprovalPolicySummary,
	CommandSummary,
	ModelConfigView,
	PathGrantScope,
	PublicCallbackEntry,
	PublicHistoryEntry,
	PublicRetryState,
	PublicSession,
	SkillSummary,
	UserAnswer,
	WorkspaceTrustDecision,
	WorkspaceTrustDetails,
} from './harnesses/vibe/wireTypes';

export type HarnessId = 'vibe';

export interface LaunchOption {
	name: string;
	command: string;
	cwd?: string;
	shell?: string;
	shellArgs?: string[];
}

export interface TerminalAppearanceConfig {
	fontFamily: string;
	fontSize: number;
	lineHeight: number;
	cursorBlink: boolean;
	cursorStyle: 'block' | 'bar' | 'underline';
}

export interface SupportedHarnessInfo {
	id: HarnessId;
	displayName: string;
	command: string;
}

export interface ExtensionSettingsState {
	enableHarnessGui: boolean;
	showEmptyTerminal: boolean;
	disabledHarnesses: HarnessId[];
	launchOptions: LaunchOption[];
	allHarnesses: SupportedHarnessInfo[];
}

export interface HarnessNotice {
	id: string;
	level: 'info' | 'warning' | 'error';
	message: string;
}

export type HarnessUiStatus =
	| 'connecting'
	| 'needs_trust'
	| 'picking_session'
	| 'ready'
	| 'error';

export interface HarnessUiState {
	harnessId: HarnessId;
	status: HarnessUiStatus;
	cwd: string;
	sessionId?: string;
	title: string;
	history: PublicHistoryEntry[];
	activeTurnId?: string;
	isRunning: boolean;
	canRetry: boolean;
	lastTurnError?: string;
	retrying?: PublicRetryState;
	activeCallbacks: PublicCallbackEntry[];
	models: ModelConfigView[];
	activeModel?: ModelConfigView;
	approvalPolicies: ApprovalPolicySummary[];
	activeApprovalPolicy?: ApprovalPolicySummary;
	agents: AgentSummary[];
	activeAgent?: AgentSummary;
	commands: CommandSummary[];
	skills: SkillSummary[];
	stats?: AgentStatsSnapshot;
	contextWindow: number;
	validationWarnings: string[];
	notices: HarnessNotice[];
	trustDetails?: WorkspaceTrustDetails;
	sessionList?: PublicSession[];
	errorMessage?: string;
	hasUnderlyingTerminal: boolean;
}

export type HarnessAction =
	| { type: 'sendPrompt'; text: string }
	| { type: 'interruptTurn' }
	| { type: 'retryTurn' }
	| { type: 'setModel'; modelAlias: string; reasoningEffort?: string; sessionOnly?: boolean }
	| { type: 'setApprovalPolicy'; policyName: string }
	| { type: 'setAgent'; agentName: string }
	| {
			type: 'answerApproval';
			callbackId: string;
			decisionType: ApprovalDecisionType;
			pathScope?: PathGrantScope | null;
			allowOutsideDefaultScope?: boolean;
			feedback?: string | null;
	  }
	| {
			type: 'answerQuestion';
			callbackId: string;
			answers: UserAnswer[];
			cancelled: boolean;
	  }
	| { type: 'listSessions' }
	| { type: 'resumeSession'; sessionId: string }
	| { type: 'newSession' }
	| { type: 'compactSession'; extraInstructions?: string }
	| { type: 'clearHistory' }
	| { type: 'reloadConfig' }
	| { type: 'resolveTrust'; decision: WorkspaceTrustDecision }
	| { type: 'dismissNotice'; id: string }
	| { type: 'retryConnect' };

export type WebviewToExtensionMessage =
	| { type: 'ready' }
	| {
			type: 'createTab';
			tabId: string;
			cols: number;
			rows: number;
			launchOptionIndex?: number;
			harnessId?: HarnessId;
	  }
	| { type: 'closeTab'; tabId: string }
	| { type: 'restartTab'; tabId: string; cols: number; rows: number }
	| { type: 'setActiveTab'; tabId: string | undefined }
	| { type: 'input'; tabId: string; data: string }
	| { type: 'resize'; tabId: string; cols: number; rows: number }
	| { type: 'copy'; text: string }
	| { type: 'pasteRequest'; tabId: string }
	| { type: 'openSettings'; query?: string }
	| { type: 'setHarnessLaunchEnabled'; harnessId: HarnessId; enabled: boolean }
	| { type: 'addLaunchOption'; name: string; command: string }
	| { type: 'removeLaunchOption'; index: number }
	| { type: 'setEnableHarnessGui'; enabled: boolean }
	| { type: 'setShowEmptyTerminal'; show: boolean }
	| { type: 'harnessAction'; tabId: string; action: HarnessAction }
	| { type: 'exitHarnessToTerminal'; tabId: string; cols: number; rows: number }
	| { type: 'switchHarnessToRawTui'; tabId: string; cols: number; rows: number };

export type ExtensionToWebviewMessage =
	| {
			type: 'init';
			config: TerminalAppearanceConfig;
			launchOptions: LaunchOption[];
			harnesses: SupportedHarnessInfo[];
			settings: ExtensionSettingsState;
	  }
	| { type: 'config'; config: TerminalAppearanceConfig }
	| { type: 'launchOptions'; launchOptions: LaunchOption[] }
	| { type: 'settings'; settings: ExtensionSettingsState }
	| { type: 'openSettingsView' }
	| { type: 'requestNewTab'; launchOptionIndex?: number; harnessId?: HarnessId }
	| { type: 'requestRestartActive' }
	| { type: 'output'; tabId: string; data: string }
	| { type: 'paste'; tabId: string; text: string }
	| { type: 'clear'; tabId?: string }
	| { type: 'focus' }
	| { type: 'exit'; tabId: string; exitCode: number; signal?: number }
	| { type: 'error'; tabId: string; message: string }
	| { type: 'enterHarness'; tabId: string; harnessId: HarnessId; title: string }
	| { type: 'harnessState'; tabId: string; state: HarnessUiState }
	| { type: 'exitHarness'; tabId: string };
