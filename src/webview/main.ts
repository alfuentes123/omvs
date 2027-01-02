import { FitAddon } from '@xterm/addon-fit';
import { Terminal, type ITheme } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import './styles.css';
import type {
	ExtensionSettingsState,
	ExtensionToWebviewMessage,
	HarnessId,
	HarnessUiState,
	LaunchOption,
	SupportedHarnessInfo,
	TerminalAppearanceConfig,
	WebviewToExtensionMessage,
} from '../protocol';
import { TerminalNumberPool } from '../terminalNumberPool';
import { SettingsPanel } from './settingsPanel';
import { VibePanel } from './vibePanel';

interface VsCodeApi {
	postMessage(message: WebviewToExtensionMessage): void;
}

declare function acquireVsCodeApi(): VsCodeApi;

interface TabState {
	readonly id: string;
	terminalTitle: string;
	readonly emptyTerminalNumber: number | undefined;
	readonly tabEl: HTMLDivElement;
	readonly titleEl: HTMLSpanElement;
	readonly statusDotEl: HTMLSpanElement;
	readonly stageEl: HTMLDivElement;
	readonly terminalPaneEl: HTMLDivElement;
	readonly harnessPaneEl: HTMLDivElement;
	readonly term: Terminal;
	readonly fitAddon: FitAddon;
	termOpened: boolean;
	mode: 'terminal' | 'harness';
	harnessPanel?: VibePanel;
	lastCols: number;
	lastRows: number;
	exited: boolean;
}

const vscode = acquireVsCodeApi();
const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform);

const tabsListEl = document.getElementById('tabs-list') as HTMLDivElement;
const newTabBtn = document.getElementById('new-tab-btn') as HTMLButtonElement;
const emptyStateEl = document.getElementById('empty-state') as HTMLDivElement;
const emptyActionsEl = document.getElementById('empty-actions') as HTMLDivElement;
const terminalsHostEl = document.getElementById('terminals-host') as HTMLDivElement;
const settingsOverlayEl = document.getElementById('settings-overlay') as HTMLDivElement;
const launchMenuEl = document.getElementById('launch-menu') as HTMLDivElement;

const tabs = new Map<string, TabState>();
const tabOrder: string[] = [];
const emptyTerminalNumbers = new TerminalNumberPool();

let activeTabId: string | undefined;
let tabIdSeq = 0;
let launchOptions: LaunchOption[] = [];
let supportedHarnesses: SupportedHarnessInfo[] = [
	{ id: 'vibe', displayName: 'Mistral Vibe', command: 'vibe' },
	{ id: 'antigravity', displayName: 'Antigravity CLI', command: 'agy' },
	{ id: 'opencode', displayName: 'OpenCode', command: 'opencode' },
	{ id: 'omp', displayName: 'OMP', command: 'omp' },
];
let extensionSettings: ExtensionSettingsState = {
	enableHarnessGui: true,
	showEmptyTerminal: true,
	disabledHarnesses: [],
	launchOptions: [],
	allHarnesses: [
		{ id: 'vibe', displayName: 'Mistral Vibe', command: 'vibe' },
		{ id: 'antigravity', displayName: 'Antigravity CLI', command: 'agy' },
		{ id: 'opencode', displayName: 'OpenCode', command: 'opencode' },
		{ id: 'omp', displayName: 'OMP', command: 'omp' },
	],
};
let settingsOpen = false;
let appearanceConfig: TerminalAppearanceConfig = {
	fontFamily: 'Consolas, "Courier New", monospace',
	fontSize: 13,
	lineHeight: 1.1,
	cursorBlink: false,
	cursorStyle: 'block',
};

let menuOpen = false;
let menuAnchor: HTMLButtonElement | undefined;
let menuFocusedIndex = 0;
let resizeFrameId: number | undefined;

const settingsPanel = new SettingsPanel(settingsOverlayEl, {
	onClose: () => closeSettingsPanel(),
	onToggleShowEmptyTerminal: (show) => {
		vscode.postMessage({ type: 'setShowEmptyTerminal', show });
	},
	onToggleHarness: (harnessId, enabled) => {
		vscode.postMessage({ type: 'setHarnessLaunchEnabled', harnessId, enabled });
	},
	onAddLaunchOption: (name, command) => {
		vscode.postMessage({ type: 'addLaunchOption', name, command });
	},
	onRemoveLaunchOption: (index) => {
		vscode.postMessage({ type: 'removeLaunchOption', index });
	},
	onToggleEnableHarnessGui: (enabled) => {
		extensionSettings = { ...extensionSettings, enableHarnessGui: enabled };
		vscode.postMessage({ type: 'setEnableHarnessGui', enabled });
	},
	onOpenVsCodeSettings: () => {
		vscode.postMessage({ type: 'openSettings', query: 'omvs' });
	},
});

function applyExtensionSettings(next: ExtensionSettingsState): void {
	extensionSettings = next;
	launchOptions = next.launchOptions;
	const disabledSet = new Set<HarnessId>(next.disabledHarnesses);
	supportedHarnesses = next.allHarnesses.filter((h) => !disabledSet.has(h.id));
	settingsPanel.update(next);
	renderEmptyStateActions();
	if (menuOpen && menuAnchor) {
		renderLaunchMenu();
		positionLaunchMenu(menuAnchor);
	}
}

function openSettingsPanel(): void {
	closeLaunchMenu();
	settingsOpen = true;
	settingsPanel.update(extensionSettings);
	settingsOverlayEl.hidden = false;
}

function closeSettingsPanel(): void {
	if (!settingsOpen) {
		return;
	}
	settingsOpen = false;
	settingsOverlayEl.hidden = true;
	if (activeTabId) {
		const tab = tabs.get(activeTabId);
		if (tab) {
			if (tab.mode === 'terminal') {
				fitActiveTab(true);
			}
			focusTab(tab);
		}
	}
}

function toggleSettingsPanel(): void {
	if (settingsOpen) {
		closeSettingsPanel();
	} else {
		openSettingsPanel();
	}
}

function readCssVar(styles: CSSStyleDeclaration, name: string): string | undefined {
	const value = styles.getPropertyValue(name).trim();
	return value.length > 0 ? value : undefined;
}

function getComputedTerminalTheme(): ITheme {
	const styles = getComputedStyle(document.documentElement);
	const background =
		readCssVar(styles, '--vscode-terminal-background') ??
		readCssVar(styles, '--vscode-sideBar-background') ??
		readCssVar(styles, '--vscode-editor-background');
	const foreground =
		readCssVar(styles, '--vscode-terminal-foreground') ??
		readCssVar(styles, '--vscode-editor-foreground') ??
		readCssVar(styles, '--vscode-foreground');

	return {
		background,
		foreground,
		cursor: readCssVar(styles, '--vscode-terminalCursor-foreground') ?? foreground,
		cursorAccent: readCssVar(styles, '--vscode-terminalCursor-background') ?? background,
		selectionBackground: readCssVar(styles, '--vscode-terminal-selectionBackground'),
		selectionForeground: readCssVar(styles, '--vscode-terminal-selectionForeground'),
		selectionInactiveBackground: readCssVar(styles, '--vscode-terminal-inactiveSelectionBackground'),
		black: readCssVar(styles, '--vscode-terminal-ansiBlack'),
		red: readCssVar(styles, '--vscode-terminal-ansiRed'),
		green: readCssVar(styles, '--vscode-terminal-ansiGreen'),
		yellow: readCssVar(styles, '--vscode-terminal-ansiYellow'),
		blue: readCssVar(styles, '--vscode-terminal-ansiBlue'),
		magenta: readCssVar(styles, '--vscode-terminal-ansiMagenta'),
		cyan: readCssVar(styles, '--vscode-terminal-ansiCyan'),
		white: readCssVar(styles, '--vscode-terminal-ansiWhite'),
		brightBlack: readCssVar(styles, '--vscode-terminal-ansiBrightBlack'),
		brightRed: readCssVar(styles, '--vscode-terminal-ansiBrightRed'),
		brightGreen: readCssVar(styles, '--vscode-terminal-ansiBrightGreen'),
		brightYellow: readCssVar(styles, '--vscode-terminal-ansiBrightYellow'),
		brightBlue: readCssVar(styles, '--vscode-terminal-ansiBrightBlue'),
		brightMagenta: readCssVar(styles, '--vscode-terminal-ansiBrightMagenta'),
		brightCyan: readCssVar(styles, '--vscode-terminal-ansiBrightCyan'),
		brightWhite: readCssVar(styles, '--vscode-terminal-ansiBrightWhite'),
	};
}

function syncThemeToAllTabs(): void {
	const theme = getComputedTerminalTheme();
	for (const tab of tabs.values()) {
		tab.term.options.theme = theme;
	}
}

function applyAppearanceConfig(config: TerminalAppearanceConfig): void {
	appearanceConfig = config;
	for (const tab of tabs.values()) {
		tab.term.options.fontFamily = config.fontFamily;
		tab.term.options.fontSize = config.fontSize;
		tab.term.options.lineHeight = config.lineHeight;
		tab.term.options.cursorBlink = config.cursorBlink;
		tab.term.options.cursorStyle = config.cursorStyle;
	}
	scheduleFitActiveTab();
}

function updateEmptyState(): void {
	emptyStateEl.classList.toggle('hidden', tabOrder.length > 0);
}

function renderEmptyStateActions(): void {
	emptyActionsEl.replaceChildren();

	const addAction = (label: string, onSelect: () => void, secondary = false) => {
		const btn = document.createElement('button');
		btn.type = 'button';
		btn.className = secondary ? 'empty-action secondary' : 'empty-action';
		btn.textContent = label;
		btn.addEventListener('click', onSelect);
		emptyActionsEl.append(btn);
	};

	if (extensionSettings.showEmptyTerminal) {
		addAction('Empty terminal', () => createTab(undefined, undefined));
	}
	for (const harness of supportedHarnesses) {
		addAction(harness.displayName, () => createTab(undefined, harness.id));
	}
	launchOptions.forEach((opt, index) => {
		addAction(opt.name, () => createTab(index, undefined));
	});
	addAction(
		'Settings…',
		() => {
			openSettingsPanel();
		},
		true
	);
}

function ensureTerminalOpened(tab: TabState): void {
	if (!tab.termOpened) {
		tab.term.open(tab.terminalPaneEl);
		tab.termOpened = true;
	}
}

function measureAndFitTab(tab: TabState): { cols: number; rows: number } {
	if (
		tab.mode === 'terminal' &&
		tab.termOpened &&
		terminalsHostEl.clientWidth > 20 &&
		terminalsHostEl.clientHeight > 20
	) {
		try {
			tab.fitAddon.fit();
		} catch {
			// Ignore transient fit errors while layout settles.
		}
	}
	return {
		cols: Math.max(2, tab.term.cols || 80),
		rows: Math.max(1, tab.term.rows || 24),
	};
}

function fitActiveTab(notifyResize = true): void {
	if (!activeTabId) {
		return;
	}
	const tab = tabs.get(activeTabId);
	if (!tab || tab.mode !== 'terminal') {
		return;
	}
	if (terminalsHostEl.clientWidth <= 20 || terminalsHostEl.clientHeight <= 20) {
		return;
	}

	ensureTerminalOpened(tab);
	const { cols, rows } = measureAndFitTab(tab);
	if (notifyResize && (cols !== tab.lastCols || rows !== tab.lastRows)) {
		tab.lastCols = cols;
		tab.lastRows = rows;
		vscode.postMessage({ type: 'resize', tabId: tab.id, cols, rows });
	}
}

function scheduleFitActiveTab(): void {
	if (resizeFrameId !== undefined) {
		cancelAnimationFrame(resizeFrameId);
	}
	resizeFrameId = requestAnimationFrame(() => {
		resizeFrameId = undefined;
		fitActiveTab(true);
	});
}

function focusTab(tab: TabState): void {
	if (tab.mode === 'harness') {
		tab.harnessPanel?.focusComposer();
	} else {
		ensureTerminalOpened(tab);
		tab.term.focus();
	}
}

function activateTab(tabId: string | undefined, notifyResize = true): void {
	closeSettingsPanel();
	activeTabId = tabId;

	for (const tab of tabs.values()) {
		const isActive = tab.id === tabId;
		tab.tabEl.classList.toggle('active', isActive);
		tab.tabEl.setAttribute('aria-selected', isActive ? 'true' : 'false');
		tab.stageEl.classList.toggle('active', isActive);
	}

	vscode.postMessage({ type: 'setActiveTab', tabId });

	if (!tabId) {
		return;
	}

	const tab = tabs.get(tabId);
	if (!tab) {
		return;
	}

	tab.tabEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });

	if (notifyResize) {
		requestAnimationFrame(() => {
			if (tab.mode === 'terminal') {
				fitActiveTab(true);
			}
			focusTab(tab);
		});
	}
}

function enterHarnessMode(tab: TabState, title: string): void {
	tab.mode = 'harness';
	tab.stageEl.classList.add('harness-mode');
	tab.titleEl.textContent = title;
	tab.tabEl.classList.add('harness');

	if (!tab.harnessPanel) {
		tab.harnessPanel = new VibePanel(tab.harnessPaneEl, {
			sendAction: (action) => {
				vscode.postMessage({ type: 'harnessAction', tabId: tab.id, action });
			},
			copyText: (text) => {
				vscode.postMessage({ type: 'copy', text });
			},
			openSettings: (query) => {
				vscode.postMessage({ type: 'openSettings', query });
			},
			exitToTerminal: () => {
				const dims = measureAndFitTab(tab);
				vscode.postMessage({
					type: 'exitHarnessToTerminal',
					tabId: tab.id,
					cols: dims.cols,
					rows: dims.rows,
				});
			},
			switchToRawTui: () => {
				const dims = measureAndFitTab(tab);
				vscode.postMessage({
					type: 'switchHarnessToRawTui',
					tabId: tab.id,
					cols: dims.cols,
					rows: dims.rows,
				});
			},
		});
	}

	if (activeTabId === tab.id) {
		requestAnimationFrame(() => {
			tab.harnessPanel?.focusComposer();
		});
	}
}

function exitHarnessMode(tab: TabState): void {
	tab.mode = 'terminal';
	tab.stageEl.classList.remove('harness-mode');
	tab.tabEl.classList.remove('harness');
	tab.statusDotEl.className = 'tab-status-dot';
	tab.titleEl.textContent = tab.terminalTitle;

	tab.harnessPanel?.dispose();
	tab.harnessPanel = undefined;
	tab.harnessPaneEl.replaceChildren();

	ensureTerminalOpened(tab);
	if (activeTabId === tab.id) {
		requestAnimationFrame(() => {
			fitActiveTab(true);
			tab.term.focus();
		});
	}
}

function updateTabFromHarnessState(tab: TabState, state: HarnessUiState): void {
	const fallbackName = state.displayName || 'AI Harness';
	tab.titleEl.textContent = state.title || fallbackName;
	tab.tabEl.title = `${state.title || fallbackName} — ${state.cwd}`;

	if (
		state.activeCallbacks.length > 0 ||
		state.status === 'needs_trust' ||
		state.status === 'needs_auth'
	) {
		tab.statusDotEl.className = 'tab-status-dot blocked';
	} else if (state.isRunning) {
		tab.statusDotEl.className = 'tab-status-dot running';
	} else if (state.status === 'error') {
		tab.statusDotEl.className = 'tab-status-dot error';
	} else {
		tab.statusDotEl.className = 'tab-status-dot ready';
	}
}

function restartTab(tabId: string): void {
	const tab = tabs.get(tabId);
	if (!tab) {
		return;
	}
	if (tab.mode === 'harness') {
		vscode.postMessage({
			type: 'restartTab',
			tabId,
			cols: tab.lastCols,
			rows: tab.lastRows,
		});
		return;
	}
	tab.exited = false;
	tab.tabEl.classList.remove('exited');
	tab.term.reset();
	ensureTerminalOpened(tab);
	const { cols, rows } = measureAndFitTab(tab);
	tab.lastCols = cols;
	tab.lastRows = rows;
	vscode.postMessage({ type: 'restartTab', tabId, cols, rows });
	tab.term.focus();
}

function closeTab(tabId: string): void {
	const tab = tabs.get(tabId);
	if (!tab) {
		return;
	}

	const index = tabOrder.indexOf(tabId);
	if (index !== -1) {
		tabOrder.splice(index, 1);
	}

	tabs.delete(tabId);
	if (tab.emptyTerminalNumber !== undefined) {
		emptyTerminalNumbers.release(tab.emptyTerminalNumber);
	}
	tab.harnessPanel?.dispose();
	tab.term.dispose();
	tab.tabEl.remove();
	tab.stageEl.remove();

	vscode.postMessage({ type: 'closeTab', tabId });
	updateEmptyState();

	if (activeTabId === tabId) {
		const nextTabId = tabOrder[index] ?? tabOrder[index - 1];
		activateTab(nextTabId, true);
	}
}

function createTab(launchOptionIndex?: number, harnessId?: HarnessId): void {
	closeLaunchMenu();
	closeSettingsPanel();

	const option =
		typeof launchOptionIndex === 'number' ? launchOptions[launchOptionIndex] : undefined;
	const harnessInfo = harnessId
		? extensionSettings.allHarnesses.find((h) => h.id === harnessId) ??
			supportedHarnesses.find((h) => h.id === harnessId)
		: undefined;
	const tabId = `tab-${++tabIdSeq}`;

	let title: string;
	let emptyTerminalNumber: number | undefined;
	if (harnessInfo) {
		title = harnessInfo.displayName;
	} else if (option) {
		title = option.name;
	} else {
		emptyTerminalNumber = emptyTerminalNumbers.acquire();
		title = `Terminal ${emptyTerminalNumber}`;
	}

	const tabEl = document.createElement('div');
	tabEl.className = 'tab-item';
	tabEl.setAttribute('role', 'tab');
	tabEl.setAttribute('tabindex', '0');
	tabEl.setAttribute('aria-selected', 'false');
	tabEl.title = option ? `${option.name} (${option.command})` : title;

	const statusDotEl = document.createElement('span');
	statusDotEl.className = 'tab-status-dot';

	const titleEl = document.createElement('span');
	titleEl.className = 'tab-title';
	titleEl.textContent = title;

	const closeBtn = document.createElement('button');
	closeBtn.className = 'tab-close';
	closeBtn.type = 'button';
	closeBtn.title = 'Close Tab';
	closeBtn.setAttribute('aria-label', `Close ${title}`);
	closeBtn.textContent = '×';
	closeBtn.addEventListener('click', (event) => {
		event.stopPropagation();
		closeTab(tabId);
	});

	tabEl.addEventListener('click', () => {
		activateTab(tabId, true);
	});
	tabEl.addEventListener('auxclick', (event) => {
		if (event.button === 1) {
			event.preventDefault();
			closeTab(tabId);
		}
	});
	tabEl.addEventListener('keydown', (event) => {
		if (event.key === 'Enter' || event.key === ' ') {
			event.preventDefault();
			activateTab(tabId, true);
		}
	});

	tabEl.append(statusDotEl, titleEl, closeBtn);
	tabsListEl.append(tabEl);

	const stageEl = document.createElement('div');
	stageEl.className = 'tab-stage';

	const terminalPaneEl = document.createElement('div');
	terminalPaneEl.className = 'terminal-pane';

	const harnessPaneEl = document.createElement('div');
	harnessPaneEl.className = 'harness-pane';

	stageEl.append(terminalPaneEl, harnessPaneEl);
	terminalsHostEl.append(stageEl);

	const term = new Terminal({
		cursorBlink: appearanceConfig.cursorBlink,
		cursorStyle: appearanceConfig.cursorStyle,
		fontFamily: appearanceConfig.fontFamily,
		fontSize: appearanceConfig.fontSize,
		lineHeight: appearanceConfig.lineHeight,
		scrollback: 5000,
		theme: getComputedTerminalTheme(),
	});

	const fitAddon = new FitAddon();
	term.loadAddon(fitAddon);

	const useNativeGui = Boolean(harnessInfo && extensionSettings.enableHarnessGui);

	const tabState: TabState = {
		id: tabId,
		terminalTitle: useNativeGui ? 'Terminal' : title,
		emptyTerminalNumber,
		tabEl,
		titleEl,
		statusDotEl,
		stageEl,
		terminalPaneEl,
		harnessPaneEl,
		term,
		fitAddon,
		termOpened: false,
		mode: useNativeGui ? 'harness' : 'terminal',
		lastCols: 80,
		lastRows: 24,
		exited: false,
	};

	tabs.set(tabId, tabState);
	tabOrder.push(tabId);
	updateEmptyState();

	term.attachCustomKeyEventHandler((event) => {
		if (event.type !== 'keydown') {
			return true;
		}

		if (
			tabState.exited &&
			event.key === 'Enter' &&
			!event.ctrlKey &&
			!event.metaKey &&
			!event.altKey
		) {
			restartTab(tabId);
			return false;
		}

		const primaryMod = isMac ? event.metaKey : event.ctrlKey;
		const keyLower = event.key.toLowerCase();

		if (
			(primaryMod && event.shiftKey && keyLower === 'p') ||
			event.key === 'F1' ||
			(primaryMod && event.altKey && keyLower === 'b')
		) {
			return false;
		}

		if (
			(primaryMod && event.shiftKey && keyLower === 'c') ||
			(primaryMod && !event.shiftKey && !event.altKey && keyLower === 'c' && term.hasSelection())
		) {
			const selection = term.getSelection();
			if (selection.length > 0) {
				vscode.postMessage({ type: 'copy', text: selection });
				term.clearSelection();
			}
			return false;
		}

		if (primaryMod && !event.altKey && keyLower === 'v') {
			vscode.postMessage({ type: 'pasteRequest', tabId });
			return false;
		}

		return true;
	});

	term.onData((data) => {
		if (!tabState.exited) {
			vscode.postMessage({ type: 'input', tabId, data });
		}
	});

	activateTab(tabId, false);

	if (useNativeGui && harnessInfo) {
		enterHarnessMode(tabState, harnessInfo.displayName);
		vscode.postMessage({
			type: 'createTab',
			tabId,
			cols: 80,
			rows: 24,
			harnessId: harnessInfo.id,
		});
		return;
	}

	ensureTerminalOpened(tabState);
	const { cols, rows } = measureAndFitTab(tabState);
	tabState.lastCols = cols;
	tabState.lastRows = rows;

	vscode.postMessage({
		type: 'createTab',
		tabId,
		cols,
		rows,
		harnessId: harnessInfo?.id,
		launchOptionIndex: option ? launchOptionIndex : undefined,
	});

	term.focus();
}

function renderLaunchMenu(): void {
	launchMenuEl.replaceChildren();
	const menuButtons: HTMLButtonElement[] = [];

	const addMenuItem = (
		label: string,
		onSelect: () => void,
		options?: { secondary?: boolean }
	) => {
		const btn = document.createElement('button');
		btn.type = 'button';
		btn.className = options?.secondary ? 'menu-item secondary' : 'menu-item';
		btn.setAttribute('role', 'menuitem');

		const labelEl = document.createElement('span');
		labelEl.className = 'menu-item-label';
		labelEl.textContent = label;
		btn.append(labelEl);

		const idx = menuButtons.length;
		btn.addEventListener('mouseenter', () => {
			setMenuFocus(idx);
		});
		btn.addEventListener('click', (event) => {
			event.stopPropagation();
			onSelect();
		});

		menuButtons.push(btn);
		launchMenuEl.append(btn);
	};

	const addSeparator = () => {
		const sep = document.createElement('div');
		sep.className = 'menu-separator';
		sep.setAttribute('role', 'separator');
		launchMenuEl.append(sep);
	};

	let hasItemsAbove = false;

	if (extensionSettings.showEmptyTerminal) {
		addMenuItem('Empty terminal', () => createTab(undefined, undefined));
		hasItemsAbove = true;
	}

	if (supportedHarnesses.length > 0) {
		if (hasItemsAbove) {
			addSeparator();
		}
		for (const harness of supportedHarnesses) {
			addMenuItem(harness.displayName, () => createTab(undefined, harness.id));
		}
		hasItemsAbove = true;
	}

	if (launchOptions.length > 0) {
		if (hasItemsAbove) {
			addSeparator();
		}
		launchOptions.forEach((opt, index) => {
			addMenuItem(opt.name, () => createTab(index, undefined));
		});
		hasItemsAbove = true;
	}

	if (hasItemsAbove) {
		addSeparator();
	}
	addMenuItem(
		'Settings…',
		() => {
			openSettingsPanel();
		},
		{ secondary: true }
	);

	menuFocusedIndex = 0;
	updateMenuFocusClass();
}

function getMenuButtons(): HTMLButtonElement[] {
	return Array.from(launchMenuEl.querySelectorAll<HTMLButtonElement>('.menu-item'));
}

function updateMenuFocusClass(): void {
	const buttons = getMenuButtons();
	buttons.forEach((btn, idx) => {
		btn.classList.toggle('focused', idx === menuFocusedIndex);
	});
}

function setMenuFocus(index: number): void {
	const buttons = getMenuButtons();
	if (buttons.length === 0) {
		return;
	}
	menuFocusedIndex = (index + buttons.length) % buttons.length;
	updateMenuFocusClass();
	buttons[menuFocusedIndex].focus();
}

function positionLaunchMenu(anchor: HTMLElement): void {
	const anchorRect = anchor.getBoundingClientRect();
	const margin = 6;

	launchMenuEl.style.left = '0px';
	launchMenuEl.style.top = '0px';
	const menuRect = launchMenuEl.getBoundingClientRect();

	const left = Math.max(
		margin,
		Math.min(anchorRect.right - menuRect.width, window.innerWidth - menuRect.width - margin)
	);

	let top = anchorRect.bottom + 4;
	if (top + menuRect.height > window.innerHeight - margin) {
		top = Math.max(margin, anchorRect.top - menuRect.height - 4);
	}

	launchMenuEl.style.left = `${Math.round(left)}px`;
	launchMenuEl.style.top = `${Math.round(top)}px`;
}

function openLaunchMenu(anchor: HTMLButtonElement): void {
	if (menuOpen && menuAnchor === anchor) {
		closeLaunchMenu();
		return;
	}

	closeLaunchMenu();
	renderLaunchMenu();

	menuOpen = true;
	menuAnchor = anchor;
	anchor.setAttribute('aria-expanded', 'true');
	launchMenuEl.hidden = false;
	positionLaunchMenu(anchor);
	setMenuFocus(0);
}

function closeLaunchMenu(): void {
	if (!menuOpen) {
		return;
	}
	menuOpen = false;
	menuAnchor?.setAttribute('aria-expanded', 'false');
	menuAnchor = undefined;
	launchMenuEl.hidden = true;
}

newTabBtn.addEventListener('click', (event) => {
	event.stopPropagation();
	openLaunchMenu(newTabBtn);
});

document.addEventListener('click', (event) => {
	if (!menuOpen) {
		return;
	}
	const target = event.target as Node | null;
	if (target && (launchMenuEl.contains(target) || menuAnchor?.contains(target))) {
		return;
	}
	closeLaunchMenu();
});

document.addEventListener('keydown', (event) => {
	if (settingsOpen && event.key === 'Escape' && !menuOpen) {
		event.preventDefault();
		closeSettingsPanel();
		return;
	}
	if (!menuOpen) {
		return;
	}
	if (event.key === 'Escape') {
		event.preventDefault();
		const previousAnchor = menuAnchor;
		closeLaunchMenu();
		previousAnchor?.focus();
	} else if (event.key === 'ArrowDown') {
		event.preventDefault();
		setMenuFocus(menuFocusedIndex + 1);
	} else if (event.key === 'ArrowUp') {
		event.preventDefault();
		setMenuFocus(menuFocusedIndex - 1);
	}
});

window.addEventListener('blur', () => {
	closeLaunchMenu();
});

window.addEventListener('resize', () => {
	if (menuOpen && menuAnchor) {
		positionLaunchMenu(menuAnchor);
	}
});

const resizeObserver = new ResizeObserver(() => {
	scheduleFitActiveTab();
});
resizeObserver.observe(terminalsHostEl);

const themeObserver = new MutationObserver(() => {
	syncThemeToAllTabs();
});
themeObserver.observe(document.documentElement, {
	attributes: true,
	attributeFilter: ['style', 'class'],
});
themeObserver.observe(document.body, {
	attributes: true,
	attributeFilter: ['style', 'class'],
});

window.addEventListener('message', (event: MessageEvent<ExtensionToWebviewMessage>) => {
	const message = event.data;
	if (!message || typeof message !== 'object') {
		return;
	}

	switch (message.type) {
		case 'init': {
			applyExtensionSettings(message.settings);
			applyAppearanceConfig(message.config);
			updateEmptyState();
			return;
		}
		case 'config': {
			applyAppearanceConfig(message.config);
			return;
		}
		case 'settings': {
			applyExtensionSettings(message.settings);
			return;
		}
		case 'openSettingsView': {
			toggleSettingsPanel();
			return;
		}
		case 'launchOptions': {
			launchOptions = message.launchOptions;
			extensionSettings = { ...extensionSettings, launchOptions: message.launchOptions };
			settingsPanel.update(extensionSettings);
			renderEmptyStateActions();
			if (menuOpen && menuAnchor) {
				renderLaunchMenu();
				positionLaunchMenu(menuAnchor);
			}
			return;
		}
		case 'requestNewTab': {
			createTab(message.launchOptionIndex, message.harnessId);
			return;
		}
		case 'requestRestartActive': {
			if (activeTabId) {
				restartTab(activeTabId);
			}
			return;
		}
		case 'output': {
			tabs.get(message.tabId)?.term.write(message.data);
			return;
		}
		case 'paste': {
			const tab = tabs.get(message.tabId);
			if (tab && !tab.exited && tab.mode === 'terminal') {
				tab.term.paste(message.text);
			}
			return;
		}
		case 'clear': {
			const targetId = message.tabId ?? activeTabId;
			if (targetId) {
				const tab = tabs.get(targetId);
				if (tab?.mode === 'terminal') {
					tab.term.clear();
				}
			}
			return;
		}
		case 'focus': {
			if (activeTabId) {
				const tab = tabs.get(activeTabId);
				if (tab) {
					if (tab.mode === 'terminal') {
						fitActiveTab(true);
					}
					focusTab(tab);
				}
			}
			return;
		}
		case 'exit': {
			const tab = tabs.get(message.tabId);
			if (tab) {
				tab.exited = true;
				tab.tabEl.classList.add('exited');
				tab.term.write(
					`\r\n\x1b[2m[Process exited with code ${message.exitCode} — press Enter to restart]\x1b[0m\r\n`
				);
			}
			return;
		}
		case 'error': {
			const tab = tabs.get(message.tabId);
			if (tab) {
				tab.exited = true;
				tab.tabEl.classList.add('exited');
				tab.term.write(`\r\n\x1b[31m${message.message}\x1b[0m\r\n`);
			}
			return;
		}
		case 'enterHarness': {
			const tab = tabs.get(message.tabId);
			if (tab) {
				enterHarnessMode(tab, message.title);
			}
			return;
		}
		case 'harnessState': {
			const tab = tabs.get(message.tabId);
			if (tab?.harnessPanel) {
				tab.harnessPanel.update(message.state);
				updateTabFromHarnessState(tab, message.state);
			}
			return;
		}
		case 'exitHarness': {
			const tab = tabs.get(message.tabId);
			if (tab) {
				exitHarnessMode(tab);
			}
			return;
		}
	}
});

renderEmptyStateActions();
vscode.postMessage({ type: 'ready' });
