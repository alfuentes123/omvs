import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { HarnessRegistry } from './harnesses/registry';
import type { HarnessDefinition, HarnessDisposable, HarnessSession } from './harnesses/types';
import { LaunchBridgeServer, type LaunchRequest, type LaunchResponse } from './ipc/launchBridge';
import { ShimManager, type ShimInstallInfo } from './ipc/shimManager';
import type {
	ExtensionSettingsState,
	ExtensionToWebviewMessage,
	HarnessId,
	LaunchOption,
	SupportedHarnessInfo,
	TerminalAppearanceConfig,
	WebviewToExtensionMessage,
} from './protocol';
import { loadNodePty, type PtyDisposable, type PtyProcess } from './pty/ptyLoader';
import {
	appendLaunchOption,
	buildTerminalEnv,
	removeLaunchOptionAt,
	resolveShell,
	resolveTabCwd,
	resolveWorkspaceCwd,
	sanitizeDisabledHarnesses,
	sanitizeLaunchOptions,
	updateDisabledHarnesses,
	type ShimEnvOptions,
} from './pty/terminalEnvironment';

const FLUSH_DELAY_MS = 5;
const MAX_BUFFER_CHARS = 65536;
const STARTUP_SETTLE_MS = 100;
const STARTUP_FALLBACK_MS = 500;

interface TabSession {
	readonly tabId: string;
	readonly launchOption?: LaunchOption;
	cwd: string;
	shellPath?: string;
	pty?: PtyProcess;
	dataDisposable?: PtyDisposable;
	exitDisposable?: PtyDisposable;
	agentErrorDisposable?: PtyDisposable;
	outputBuffer: string;
	flushTimer?: ReturnType<typeof setTimeout>;
	startupTimer?: ReturnType<typeof setTimeout>;
	startupFallbackTimer?: ReturnType<typeof setTimeout>;
	exited: boolean;
	harnessId?: HarnessId;
	harnessArgs?: string[];
	harnessSession?: HarnessSession;
	harnessStateDisposable?: HarnessDisposable;
}

export function formatRawPlainCommand(shellPath: string | undefined, command: string): string {
	const shellName = shellPath ? path.basename(shellPath).toLowerCase() : '';
	if (shellName === 'cmd.exe' || shellName === 'cmd') {
		return `set OMVS_PLAIN=1 && ${command}`;
	}
	if (
		shellName === 'powershell.exe' ||
		shellName === 'powershell' ||
		shellName === 'pwsh.exe' ||
		shellName === 'pwsh'
	) {
		return `$env:OMVS_PLAIN='1'; ${command}`;
	}
	return `OMVS_PLAIN=1 ${command}`;
}

export class TerminalViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
	public static readonly viewType = 'omvs.terminalView';

	private view: vscode.WebviewView | undefined;
	private webviewReady = false;
	private activeTabId: string | undefined;
	private readonly sessions = new Map<string, TabSession>();
	private readonly pendingMessages: ExtensionToWebviewMessage[] = [];
	private readonly disposables: vscode.Disposable[] = [];
	private readonly bridge: LaunchBridgeServer;
	private readonly shimManager = new ShimManager();
	private readonly registry: HarnessRegistry;
	private shimInfo: ShimInstallInfo | undefined;
	private initPromise: Promise<void> | undefined;

	constructor(
		private readonly context: vscode.ExtensionContext,
		registry?: HarnessRegistry
	) {
		this.registry = registry ?? new HarnessRegistry();
		this.bridge = new LaunchBridgeServer((req) => this.handleInterceptLaunch(req));

		this.disposables.push(
			vscode.workspace.onDidChangeConfiguration((event) => {
				if (
					event.affectsConfiguration('terminal.integrated') ||
					event.affectsConfiguration('editor.fontFamily') ||
					event.affectsConfiguration('editor.fontSize')
				) {
					this.postMessage({ type: 'config', config: this.readAppearanceConfig() });
				}
				if (event.affectsConfiguration('omvs')) {
					const settings = this.readExtensionSettings();
					this.postMessage({ type: 'settings', settings });
					this.postMessage({ type: 'launchOptions', launchOptions: settings.launchOptions });
				}
			})
		);
	}

	public initialize(): Promise<void> {
		if (!this.initPromise) {
			this.initPromise = this.startBridgeAndShims();
		}
		return this.initPromise;
	}

	public resolveWebviewView(
		webviewView: vscode.WebviewView,
		_context: vscode.WebviewViewResolveContext,
		_token: vscode.CancellationToken
	): void {
		this.view = webviewView;
		this.webviewReady = false;

		const distUri = vscode.Uri.joinPath(this.context.extensionUri, 'dist');
		webviewView.webview.options = {
			enableScripts: true,
			localResourceRoots: [distUri],
		};

		webviewView.webview.html = this.getHtmlForWebview(webviewView.webview);

		const messageListener = webviewView.webview.onDidReceiveMessage(
			(raw: WebviewToExtensionMessage) => {
				void this.handleWebviewMessage(raw);
			}
		);

		const visibilityListener = webviewView.onDidChangeVisibility(() => {
			if (webviewView.visible && this.webviewReady) {
				this.postMessage({ type: 'focus' });
			}
		});

		webviewView.onDidDispose(() => {
			messageListener.dispose();
			visibilityListener.dispose();
			this.killAllSessions();
			this.view = undefined;
			this.webviewReady = false;
			this.activeTabId = undefined;
			this.pendingMessages.length = 0;
		});
	}

	public async focus(): Promise<void> {
		await vscode.commands.executeCommand('omvs.terminalView.focus');
		if (this.webviewReady) {
			this.postMessage({ type: 'focus' });
		}
	}

	public async newVibe(): Promise<void> {
		await vscode.commands.executeCommand('omvs.terminalView.focus');
		this.postOrQueueMessage({
			type: 'requestNewTab',
			harnessId: 'vibe',
		});
	}

	public async newAntigravity(): Promise<void> {
		await vscode.commands.executeCommand('omvs.terminalView.focus');
		this.postOrQueueMessage({
			type: 'requestNewTab',
			harnessId: 'antigravity',
		});
	}

	public async newOpencode(): Promise<void> {
		await vscode.commands.executeCommand('omvs.terminalView.focus');
		this.postOrQueueMessage({
			type: 'requestNewTab',
			harnessId: 'opencode',
		});
	}

	public async newOmp(): Promise<void> {
		await vscode.commands.executeCommand('omvs.terminalView.focus');
		this.postOrQueueMessage({
			type: 'requestNewTab',
			harnessId: 'omp',
		});
	}

	public async openSettingsView(): Promise<void> {
		await vscode.commands.executeCommand('omvs.terminalView.focus');
		this.postOrQueueMessage({ type: 'openSettingsView' });
	}

	public async newTerminal(): Promise<void> {
		const settings = this.readExtensionSettings();
		const disabledSet = new Set<HarnessId>(settings.disabledHarnesses);

		type LaunchPickItem = vscode.QuickPickItem & {
			launchOptionIndex?: number;
			harnessId?: HarnessId;
		};
		const items: LaunchPickItem[] = [
			...(settings.showEmptyTerminal
				? [
						{
							label: '$(terminal) Empty terminal',
							description: 'Default shell in current workspace',
						},
					]
				: []),
			...this.registry
				.list()
				.filter((def) => !disabledSet.has(def.id))
				.map((def) => ({
					label: `$(sparkle) ${def.displayName}`,
					description: settings.enableHarnessGui
						? `Native GUI (${def.commandNames[0] ?? def.id})`
						: `Raw CLI (${def.commandNames[0] ?? def.id})`,
					harnessId: def.id,
				})),
			...settings.launchOptions.map((opt, index) => ({
				label: `$(play) ${opt.name}`,
				description: opt.command,
				detail: opt.cwd ? `cwd: ${opt.cwd}` : undefined,
				launchOptionIndex: index,
			})),
		];

		const picked = await vscode.window.showQuickPick(items, {
			title: 'New OMVS Tab',
			placeHolder: 'Select terminal, AI harness GUI, or configured launch option',
		});

		if (!picked) {
			return;
		}

		await vscode.commands.executeCommand('omvs.terminalView.focus');
		this.postOrQueueMessage({
			type: 'requestNewTab',
			launchOptionIndex: picked.launchOptionIndex,
			harnessId: picked.harnessId,
		});
	}

	public restartActive(): void {
		if (!this.webviewReady) {
			return;
		}
		this.postMessage({ type: 'requestRestartActive' });
	}

	public clearActive(): void {
		if (!this.webviewReady || !this.activeTabId) {
			return;
		}
		this.postMessage({ type: 'clear', tabId: this.activeTabId });
	}

	public dispose(): void {
		this.killAllSessions();
		this.bridge.dispose();
		while (this.disposables.length > 0) {
			this.disposables.pop()?.dispose();
		}
	}

	private async startBridgeAndShims(): Promise<void> {
		try {
			await this.bridge.start();
			const shimScriptPath = path.join(this.context.extensionPath, 'dist', 'shim.js');
			this.shimInfo = this.shimManager.ensureShims(
				this.context.globalStorageUri.fsPath,
				shimScriptPath,
				this.registry.allCommandNames()
			);
		} catch (err) {
			console.warn('[OMVS] Failed to initialize shell interception bridge:', err);
		}
	}

	private async handleInterceptLaunch(req: LaunchRequest): Promise<LaunchResponse> {
		const enabled = vscode.workspace
			.getConfiguration('omvs')
			.get<boolean>('enableHarnessGui', true);
		if (!enabled) {
			return { accepted: false, reason: 'disabled' };
		}

		const definition = this.registry.findByCommand(req.command);
		if (!definition) {
			return { accepted: false, reason: 'unsupported_command' };
		}

		if (!definition.shouldInterceptArgs(req.args)) {
			return { accepted: false, reason: 'non_interactive' };
		}

		const session = this.sessions.get(req.tabId);
		if (!session) {
			return { accepted: false, reason: 'unknown_tab' };
		}

		await this.enterHarness(session, definition, req.cwd, req.args);
		return { accepted: true };
	}

	private async handleWebviewMessage(message: WebviewToExtensionMessage): Promise<void> {
		switch (message.type) {
			case 'ready': {
				this.webviewReady = true;
				const settings = this.readExtensionSettings();
				const disabledSet = new Set<HarnessId>(settings.disabledHarnesses);
				this.postMessage({
					type: 'init',
					config: this.readAppearanceConfig(),
					launchOptions: settings.launchOptions,
					harnesses: settings.allHarnesses.filter((h) => !disabledSet.has(h.id)),
					settings,
				});
				while (this.pendingMessages.length > 0) {
					const queued = this.pendingMessages.shift();
					if (queued) {
						this.postMessage(queued);
					}
				}
				return;
			}
			case 'createTab': {
				await this.initialize();
				this.activeTabId = message.tabId;

				if (message.harnessId) {
					const definition = this.registry.getById(message.harnessId);
					if (definition) {
						const enableHarnessGui = vscode.workspace
							.getConfiguration('omvs')
							.get<boolean>('enableHarnessGui', true);
						if (enableHarnessGui) {
							const cwd = this.getCurrentWorkspaceCwd();
							const session: TabSession = {
								tabId: message.tabId,
								cwd,
								outputBuffer: '',
								exited: false,
							};
							this.sessions.set(message.tabId, session);
							await this.enterHarness(session, definition, cwd, []);
							return;
						}

						const cliCommand = definition.commandNames[0] ?? definition.id;
						this.postMessage({ type: 'exitHarness', tabId: message.tabId });
						this.spawnTerminalSession(message.tabId, message.cols, message.rows, {
							name: definition.displayName,
							command: cliCommand,
						});
						return;
					}
				}

				const launchOptions = this.readLaunchOptions();
				const launchOption =
					typeof message.launchOptionIndex === 'number'
						? launchOptions[message.launchOptionIndex]
						: undefined;
				this.spawnTerminalSession(message.tabId, message.cols, message.rows, launchOption);
				return;
			}
			case 'closeTab': {
				this.destroySession(message.tabId);
				if (this.activeTabId === message.tabId) {
					this.activeTabId = undefined;
				}
				return;
			}
			case 'restartTab': {
				const existing = this.sessions.get(message.tabId);
				if (existing?.harnessId) {
					const definition = this.registry.getById(existing.harnessId);
					if (definition) {
						const enableHarnessGui = vscode.workspace
							.getConfiguration('omvs')
							.get<boolean>('enableHarnessGui', true);
						if (enableHarnessGui) {
							await this.enterHarness(
								existing,
								definition,
								existing.cwd,
								existing.harnessArgs ?? []
							);
						} else {
							await this.handleSwitchHarnessToRawTui(
								message.tabId,
								message.cols,
								message.rows
							);
						}
						return;
					}
				}

				const launchOption = existing?.launchOption;
				this.destroySession(message.tabId);
				this.spawnTerminalSession(message.tabId, message.cols, message.rows, launchOption);
				return;
			}
			case 'setActiveTab': {
				this.activeTabId = message.tabId;
				return;
			}
			case 'input': {
				const session = this.sessions.get(message.tabId);
				if (session?.pty && !session.exited) {
					try {
						session.pty.write(message.data);
					} catch {
						// PTY may have exited concurrently; ignore write errors.
					}
				}
				return;
			}
			case 'resize': {
				const session = this.sessions.get(message.tabId);
				if (session?.pty && !session.exited) {
					const cols = Math.floor(message.cols);
					const rows = Math.floor(message.rows);
					if (cols >= 2 && rows >= 1) {
						try {
							session.pty.resize(cols, rows);
						} catch {
							// Ignore resize races during PTY teardown.
						}
					}
				}
				return;
			}
			case 'copy': {
				await vscode.env.clipboard.writeText(message.text);
				return;
			}
			case 'pasteRequest': {
				const text = await vscode.env.clipboard.readText();
				if (text.length > 0) {
					this.postMessage({ type: 'paste', tabId: message.tabId, text });
				}
				return;
			}
			case 'openSettings': {
				await vscode.commands.executeCommand(
					'workbench.action.openSettings',
					message.query ?? 'omvs'
				);
				return;
			}
			case 'setHarnessLaunchEnabled': {
				const current = this.readDisabledHarnesses();
				const next = updateDisabledHarnesses(current, message.harnessId, message.enabled);
				await vscode.workspace
					.getConfiguration('omvs')
					.update('disabledHarnesses', next, vscode.ConfigurationTarget.Global);
				this.postMessage({ type: 'settings', settings: this.readExtensionSettings() });
				return;
			}
			case 'addLaunchOption': {
				const next = appendLaunchOption(
					this.readLaunchOptions(),
					message.name,
					message.command
				);
				if (!next) {
					return;
				}
				await vscode.workspace
					.getConfiguration('omvs')
					.update('launchOptions', next, vscode.ConfigurationTarget.Global);
				const settings = this.readExtensionSettings();
				this.postMessage({ type: 'settings', settings });
				this.postMessage({ type: 'launchOptions', launchOptions: settings.launchOptions });
				return;
			}
			case 'removeLaunchOption': {
				const next = removeLaunchOptionAt(this.readLaunchOptions(), message.index);
				if (!next) {
					return;
				}
				await vscode.workspace
					.getConfiguration('omvs')
					.update('launchOptions', next, vscode.ConfigurationTarget.Global);
				const settings = this.readExtensionSettings();
				this.postMessage({ type: 'settings', settings });
				this.postMessage({ type: 'launchOptions', launchOptions: settings.launchOptions });
				return;
			}
			case 'setEnableHarnessGui': {
				const config = vscode.workspace.getConfiguration('omvs');
				await config.update(
					'enableHarnessGui',
					message.enabled,
					vscode.ConfigurationTarget.Global
				);
				if (config.inspect<boolean>('enableHarnessGui')?.workspaceValue !== undefined) {
					await config.update(
						'enableHarnessGui',
						message.enabled,
						vscode.ConfigurationTarget.Workspace
					);
				}
				this.postMessage({ type: 'settings', settings: this.readExtensionSettings() });
				return;
			}
			case 'setShowEmptyTerminal': {
				await vscode.workspace
					.getConfiguration('omvs')
					.update('showEmptyTerminal', message.show, vscode.ConfigurationTarget.Global);
				this.postMessage({ type: 'settings', settings: this.readExtensionSettings() });
				return;
			}
			case 'harnessAction': {
				const session = this.sessions.get(message.tabId);
				if (session?.harnessSession) {
					await session.harnessSession.handleAction(message.action);
				}
				return;
			}
			case 'exitHarnessToTerminal': {
				await this.handleExitHarnessToTerminal(message.tabId, message.cols, message.rows);
				return;
			}
			case 'switchHarnessToRawTui': {
				await this.handleSwitchHarnessToRawTui(message.tabId, message.cols, message.rows);
				return;
			}
		}
	}

	private async enterHarness(
		session: TabSession,
		definition: HarnessDefinition,
		cwd: string,
		args: readonly string[]
	): Promise<void> {
		await this.disposeHarnessOnSession(session);

		session.cwd = cwd;
		session.harnessId = definition.id;
		session.harnessArgs = [...args];

		const omvsConfig = vscode.workspace.getConfiguration('omvs');
		const executablePath = definition.executablePathSetting
			? omvsConfig.get<string>(definition.executablePathSetting, '')
			: '';
		const rawExtraArgs = definition.extraArgsSetting
			? omvsConfig.get<unknown>(definition.extraArgsSetting, [])
			: [];
		const extraArgs = Array.isArray(rawExtraArgs)
			? rawExtraArgs.filter((item): item is string => typeof item === 'string')
			: [];
		const extensionVersion =
			(this.context.extension.packageJSON as { version?: string } | undefined)?.version ??
			'0.0.1';

		const harnessSession = definition.createSession({
			tabId: session.tabId,
			cwd,
			args,
			hasUnderlyingTerminal: Boolean(session.pty && !session.exited),
			extensionVersion,
			executablePath,
			extraArgs,
		});

		session.harnessSession = harnessSession;
		this.postMessage({
			type: 'enterHarness',
			tabId: session.tabId,
			harnessId: definition.id,
			title: definition.displayName,
		});

		session.harnessStateDisposable = harnessSession.onStateChange((state) => {
			if (session.harnessSession === harnessSession) {
				this.postMessage({ type: 'harnessState', tabId: session.tabId, state });
			}
		});

		void harnessSession.start();
	}

	private async handleExitHarnessToTerminal(
		tabId: string,
		cols: number,
		rows: number
	): Promise<void> {
		const session = this.sessions.get(tabId);
		if (!session) {
			return;
		}
		const targetCwd = session.cwd;
		await this.disposeHarnessOnSession(session);
		this.postMessage({ type: 'exitHarness', tabId });

		if (!session.pty || session.exited) {
			this.attachPtyToSession(session, cols, rows, targetCwd);
		}
	}

	private async handleSwitchHarnessToRawTui(
		tabId: string,
		cols: number,
		rows: number
	): Promise<void> {
		const session = this.sessions.get(tabId);
		if (!session) {
			return;
		}
		const targetCwd = session.cwd;
		const harnessId = session.harnessId;
		const definition = harnessId ? this.registry.getById(harnessId) : undefined;
		const cliCommand = definition?.commandNames[0] ?? 'vibe';

		await this.disposeHarnessOnSession(session);
		this.postMessage({ type: 'exitHarness', tabId });

		if (session.pty && !session.exited) {
			const plainCmd = formatRawPlainCommand(session.shellPath, cliCommand);
			try {
				session.pty.write(`${plainCmd}\r`);
			} catch {
				// Ignore write failure if PTY exited concurrently.
			}
		} else {
			this.attachPtyToSession(session, cols, rows, targetCwd, (shellPath) =>
				formatRawPlainCommand(shellPath, cliCommand)
			);
		}
	}

	private spawnTerminalSession(
		tabId: string,
		rawCols: number,
		rawRows: number,
		launchOption?: LaunchOption
	): void {
		const baseCwd = this.getCurrentWorkspaceCwd();
		const targetCwd = resolveTabCwd(baseCwd, launchOption?.cwd);
		const cwd = fs.existsSync(targetCwd) ? targetCwd : baseCwd;

		const session: TabSession = {
			tabId,
			launchOption,
			cwd,
			outputBuffer: '',
			exited: false,
		};
		this.sessions.set(tabId, session);

		const startupCommand = launchOption?.command?.trim();
		this.attachPtyToSession(
			session,
			rawCols,
			rawRows,
			cwd,
			startupCommand ? () => startupCommand : undefined
		);
	}

	private attachPtyToSession(
		session: TabSession,
		rawCols: number,
		rawRows: number,
		cwd: string,
		startupCommandFactory?: (shellPath: string) => string
	): void {
		const cols = Math.max(2, Math.floor(rawCols || 80));
		const rows = Math.max(1, Math.floor(rawRows || 24));

		const extConfig = vscode.workspace.getConfiguration('omvs');
		const defaultShellSetting = extConfig.get<string>('shell', '');
		const defaultArgsSetting = extConfig.get<string[]>('shellArgs', []);
		const enableHarnessGui = extConfig.get<boolean>('enableHarnessGui', true);

		const resolvedShell = resolveShell({
			configuredShell: session.launchOption?.shell ?? defaultShellSetting,
			configuredArgs: session.launchOption?.shellArgs ?? defaultArgsSetting,
			vscodeEnvShell: vscode.env.shell,
		});

		const shimEnv: ShimEnvOptions | undefined =
			enableHarnessGui && this.shimInfo && this.bridge.port > 0
				? {
						shimDir: this.shimInfo.shimDir,
						shimScriptPath: this.shimInfo.shimScriptPath,
						nodeBin: this.shimInfo.nodeBin,
						useElectronNode: this.shimInfo.useElectronNode,
						ipcPort: this.bridge.port,
						ipcToken: this.bridge.token,
						tabId: session.tabId,
					}
				: undefined;

		let pty: PtyProcess;
		try {
			const nodePty = loadNodePty(vscode.env.appRoot);
			pty = nodePty.spawn(resolvedShell.shell, resolvedShell.args, {
				name: 'xterm-256color',
				cols,
				rows,
				cwd,
				env: buildTerminalEnv(process.env, shimEnv),
			});
		} catch (err) {
			session.exited = true;
			const message = err instanceof Error ? err.message : String(err);
			this.postMessage({
				type: 'error',
				tabId: session.tabId,
				message: `Failed to start terminal (${resolvedShell.shell}): ${message}`,
			});
			return;
		}

		session.exited = false;
		session.shellPath = resolvedShell.shell;
		session.pty = pty;

		const startupCommand = startupCommandFactory?.(resolvedShell.shell)?.trim();
		let startupSent = false;
		const sendStartupCommand = () => {
			if (startupSent || !startupCommand || session.exited || !session.pty) {
				return;
			}
			startupSent = true;
			this.clearStartupTimers(session);
			try {
				session.pty.write(`${startupCommand}\r`);
			} catch {
				// Ignore write failure if process exited early.
			}
		};

		if (startupCommand) {
			session.startupFallbackTimer = setTimeout(sendStartupCommand, STARTUP_FALLBACK_MS);
		}

		session.dataDisposable = pty.onData((chunk) => {
			if (startupCommand && !startupSent && !session.startupTimer) {
				session.startupTimer = setTimeout(sendStartupCommand, STARTUP_SETTLE_MS);
			}
			this.enqueueOutput(session, chunk);
		});

		const ptyRecord: unknown = pty;
		if (
			typeof ptyRecord === 'object' &&
			ptyRecord !== null &&
			'_agent' in ptyRecord &&
			typeof ptyRecord._agent === 'object' &&
			ptyRecord._agent !== null &&
			'onError' in ptyRecord._agent &&
			typeof ptyRecord._agent.onError === 'function'
		) {
			const subscribe = ptyRecord._agent.onError as (
				listener: (err: unknown) => void
			) => PtyDisposable;
			session.agentErrorDisposable = subscribe((err) => {
				const detail = err instanceof Error ? err.message : String(err);
				this.postMessage({
					type: 'error',
					tabId: session.tabId,
					message: `Terminal backend error (${resolvedShell.shell}): ${detail}`,
				});
			});
		}

		session.exitDisposable = pty.onExit(({ exitCode, signal }) => {
			this.clearStartupTimers(session);
			this.flushOutput(session);
			session.exited = true;
			session.dataDisposable?.dispose();
			session.exitDisposable?.dispose();
			session.agentErrorDisposable?.dispose();
			session.dataDisposable = undefined;
			session.exitDisposable = undefined;
			session.agentErrorDisposable = undefined;
			session.pty = undefined;
			this.postMessage({ type: 'exit', tabId: session.tabId, exitCode, signal });
		});
	}

	private async disposeHarnessOnSession(session: TabSession): Promise<void> {
		session.harnessStateDisposable?.dispose();
		session.harnessStateDisposable = undefined;
		const harness = session.harnessSession;
		session.harnessSession = undefined;
		session.harnessId = undefined;
		session.harnessArgs = undefined;
		if (harness) {
			await harness.dispose();
		}
	}

	private enqueueOutput(session: TabSession, chunk: string): void {
		session.outputBuffer += chunk;
		if (session.outputBuffer.length >= MAX_BUFFER_CHARS) {
			this.flushOutput(session);
			return;
		}
		if (!session.flushTimer) {
			session.flushTimer = setTimeout(() => {
				this.flushOutput(session);
			}, FLUSH_DELAY_MS);
		}
	}

	private flushOutput(session: TabSession): void {
		if (session.flushTimer) {
			clearTimeout(session.flushTimer);
			session.flushTimer = undefined;
		}
		if (session.outputBuffer.length === 0) {
			return;
		}
		const data = session.outputBuffer;
		session.outputBuffer = '';
		this.postMessage({ type: 'output', tabId: session.tabId, data });
	}

	private clearStartupTimers(session: TabSession): void {
		if (session.startupTimer) {
			clearTimeout(session.startupTimer);
			session.startupTimer = undefined;
		}
		if (session.startupFallbackTimer) {
			clearTimeout(session.startupFallbackTimer);
			session.startupFallbackTimer = undefined;
		}
	}

	private destroySession(tabId: string): void {
		const session = this.sessions.get(tabId);
		if (!session) {
			return;
		}
		this.sessions.delete(tabId);
		this.clearStartupTimers(session);
		if (session.flushTimer) {
			clearTimeout(session.flushTimer);
			session.flushTimer = undefined;
		}
		session.outputBuffer = '';
		session.exited = true;
		session.dataDisposable?.dispose();
		session.exitDisposable?.dispose();
		session.agentErrorDisposable?.dispose();
		if (session.pty) {
			try {
				session.pty.kill();
			} catch {
				// Ignore errors if the process already exited.
			}
			session.pty = undefined;
		}
		void this.disposeHarnessOnSession(session);
	}

	private killAllSessions(): void {
		for (const tabId of [...this.sessions.keys()]) {
			this.destroySession(tabId);
		}
	}

	private getCurrentWorkspaceCwd(): string {
		const activeUri = vscode.window.activeTextEditor?.document.uri;
		const activeFolder = activeUri
			? vscode.workspace.getWorkspaceFolder(activeUri)?.uri.fsPath
			: undefined;
		const workspacePaths = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
		return resolveWorkspaceCwd(activeFolder, workspacePaths, os.homedir());
	}

	private readLaunchOptions(): LaunchOption[] {
		const raw = vscode.workspace.getConfiguration('omvs').get<unknown>('launchOptions', []);
		return sanitizeLaunchOptions(raw);
	}

	private readDisabledHarnesses(): HarnessId[] {
		const validIds = this.registry.list().map((def) => def.id);
		const raw = vscode.workspace.getConfiguration('omvs').get<unknown>('disabledHarnesses', []);
		return sanitizeDisabledHarnesses(raw, validIds);
	}

	private readExtensionSettings(): ExtensionSettingsState {
		const config = vscode.workspace.getConfiguration('omvs');
		return {
			enableHarnessGui: config.get<boolean>('enableHarnessGui', true),
			showEmptyTerminal: config.get<boolean>('showEmptyTerminal', true),
			disabledHarnesses: this.readDisabledHarnesses(),
			launchOptions: this.readLaunchOptions(),
			allHarnesses: this.getSupportedHarnessInfos(),
		};
	}

	private getSupportedHarnessInfos(): SupportedHarnessInfo[] {
		return this.registry.list().map((def) => ({
			id: def.id,
			displayName: def.displayName,
			command: def.commandNames[0] ?? def.id,
		}));
	}

	private readAppearanceConfig(): TerminalAppearanceConfig {
		const termConfig = vscode.workspace.getConfiguration('terminal.integrated');
		const editorConfig = vscode.workspace.getConfiguration('editor');

		const rawFontFamily =
			termConfig.get<string>('fontFamily', '').trim() ||
			editorConfig.get<string>('fontFamily', '').trim() ||
			'Consolas, "Courier New", monospace';
		const rawFontSize =
			termConfig.get<number>('fontSize') || editorConfig.get<number>('fontSize') || 13;
		const rawLineHeight = termConfig.get<number>('lineHeight') || 1.1;
		const cursorBlink = termConfig.get<boolean>('cursorBlinking', false);
		const rawCursorStyle = termConfig.get<string>('cursorStyle', 'block');
		const cursorStyle: TerminalAppearanceConfig['cursorStyle'] =
			rawCursorStyle === 'bar' || rawCursorStyle === 'line'
				? 'bar'
				: rawCursorStyle === 'underline'
					? 'underline'
					: 'block';

		return {
			fontFamily: rawFontFamily,
			fontSize: Math.max(8, Math.min(48, rawFontSize)),
			lineHeight: Math.max(1, Math.min(2.5, rawLineHeight)),
			cursorBlink,
			cursorStyle,
		};
	}

	private postMessage(message: ExtensionToWebviewMessage): void {
		if (!this.view) {
			return;
		}
		void this.view.webview.postMessage(message);
	}

	private postOrQueueMessage(message: ExtensionToWebviewMessage): void {
		if (this.view && this.webviewReady) {
			this.postMessage(message);
		} else {
			this.pendingMessages.push(message);
		}
	}

	private getHtmlForWebview(webview: vscode.Webview): string {
		const scriptUri = webview.asWebviewUri(
			vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview.js')
		);
		const styleUri = webview.asWebviewUri(
			vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview.css')
		);
		const nonce = crypto.randomBytes(16).toString('base64');

		return `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; font-src ${webview.cspSource};">
	<link rel="stylesheet" href="${styleUri}">
	<title>OMVS</title>
</head>
<body>
	<div id="app">
		<div id="tab-bar" role="tablist" aria-label="OMVS Tabs">
			<div id="tabs-list"></div>
			<button id="new-tab-btn" type="button" title="New Tab" aria-haspopup="menu" aria-expanded="false">
				<span aria-hidden="true">+</span>
				<span class="chevron" aria-hidden="true">▾</span>
			</button>
		</div>
		<div id="stage">
			<div id="empty-state">
				<div class="empty-icon" aria-hidden="true">&gt;_</div>
				<div class="empty-title">No open tabs</div>
				<div id="empty-actions" role="group" aria-label="New tab options"></div>
			</div>
			<div id="terminals-host"></div>
			<div id="settings-overlay" hidden></div>
		</div>
		<div id="launch-menu" role="menu" hidden></div>
	</div>
	<script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
	}
}
