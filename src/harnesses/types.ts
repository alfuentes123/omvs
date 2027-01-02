import type { HarnessAction, HarnessId, HarnessUiState } from '../protocol';

export interface HarnessDisposable {
	dispose(): void;
}

export interface HarnessCreateSessionOptions {
	readonly tabId: string;
	readonly cwd: string;
	readonly args: readonly string[];
	readonly hasUnderlyingTerminal: boolean;
	readonly extensionVersion: string;
	readonly executablePath?: string;
	readonly extraArgs?: readonly string[];
}

export interface HarnessSession {
	readonly id: HarnessId;
	start(): Promise<void>;
	handleAction(action: HarnessAction): Promise<void>;
	onStateChange(listener: (state: HarnessUiState) => void): HarnessDisposable;
	dispose(): Promise<void>;
}

export interface HarnessDefinition {
	readonly id: HarnessId;
	readonly displayName: string;
	readonly commandNames: readonly string[];
	readonly executablePathSetting?: string;
	readonly extraArgsSetting?: string;
	shouldInterceptArgs(args: readonly string[]): boolean;
	createSession(options: HarnessCreateSessionOptions): HarnessSession;
}
