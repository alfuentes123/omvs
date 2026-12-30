import type {
	ApprovalCallbackDetail,
	ApprovalDecisionType,
	EffectDiff,
	ElicitationCallbackDetail,
	ElicitationFormField,
	PathGrantScope,
	PermissionOptionChoice,
	PublicCallbackEntry,
	PublicEffectEntry,
	PublicHistoryEntry,
	PublicMessageEntry,
	PublicReasoningEntry,
	UserAnswer,
	UserInputCallbackDetail,
	WorkspaceTrustDecision,
} from '../harnesses/vibe/wireTypes';
import type {
	HarnessAction,
	HarnessConfigOption,
	HarnessPlan,
	HarnessUiState,
	HarnessUsageCost,
} from '../protocol';
import { renderMarkdown } from './markdown';

export interface VibePanelHost {
	sendAction(action: HarnessAction): void;
	copyText(text: string): void;
	openSettings(query?: string): void;
	exitToTerminal(): void;
	switchToRawTui(): void;
}

interface SlashSuggestion {
	readonly command: string;
	readonly description: string;
	readonly inputHint?: string;
}

const DEFAULT_VIBE_SLASH_COMMANDS: readonly SlashSuggestion[] = [
	{ command: '/compact', description: 'Compact conversation context' },
	{ command: '/clear', description: 'Clear conversation history' },
	{ command: '/reload', description: 'Reload Vibe configuration' },
	{ command: '/retry', description: 'Retry the last failed or interrupted turn' },
	{ command: '/log', description: 'Show session log path' },
	{ command: '/usage', description: 'Show account plan and usage' },
	{ command: '/help', description: 'Show available commands' },
];

const APPROVAL_CHOICE_LABEL: Record<ApprovalDecisionType, { label: string; style: string }> = {
	approve: { label: 'Approve', style: 'primary' },
	approve_for_session: { label: 'Session', style: 'secondary' },
	approve_permanently: { label: 'Always', style: 'secondary' },
	deny: { label: 'Deny', style: 'danger' },
	cancel_turn: { label: 'Cancel Turn', style: 'danger' },
};

const TRUST_DECISION_LABEL: Record<WorkspaceTrustDecision, { label: string; style: string }> = {
	trust_cwd: { label: 'Trust Folder', style: 'primary' },
	trust_repo: { label: 'Trust Repo', style: 'primary' },
	decline: { label: 'Continue Untrusted', style: 'secondary' },
};

function formatTokens(count: number): string {
	if (count >= 1_000_000) {
		return `${(count / 1_000_000).toFixed(1)}M`;
	}
	if (count >= 1_000) {
		return `${(count / 1_000).toFixed(1)}k`;
	}
	return String(count);
}

function formatUsageCost(cost: HarnessUsageCost): string {
	if (cost.currency.toUpperCase() === 'USD') {
		return cost.amount < 0.01 && cost.amount > 0
			? `$${cost.amount.toFixed(4)}`
			: `$${cost.amount.toFixed(2)}`;
	}
	return `${cost.amount.toFixed(2)} ${cost.currency}`;
}

function formatDurationMs(ms: number | undefined): string {
	if (ms === undefined || ms <= 0) {
		return '';
	}
	if (ms < 1000) {
		return `${Math.round(ms)}ms`;
	}
	return `${(ms / 1000).toFixed(1)}s`;
}

function formatRelativeTime(timestampSecondsOrMs: number): string {
	const ms = timestampSecondsOrMs > 1e12 ? timestampSecondsOrMs : timestampSecondsOrMs * 1000;
	const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
	if (diffSec < 60) {
		return 'just now';
	}
	if (diffSec < 3600) {
		return `${Math.floor(diffSec / 60)}m ago`;
	}
	if (diffSec < 86400) {
		return `${Math.floor(diffSec / 3600)}h ago`;
	}
	return `${Math.floor(diffSec / 86400)}d ago`;
}

function extractMessageText(entry: PublicMessageEntry): string {
	const parts: string[] = [];
	for (const block of entry.content) {
		if (block.type === 'text') {
			parts.push(block.text);
		} else if (block.type === 'image') {
			parts.push(`[Image: ${block.attachment.alias}]`);
		} else if (block.type === 'resource') {
			parts.push('[Resource]');
		}
	}
	return parts.join('\n\n');
}

function formatEffectInput(entry: PublicEffectEntry): string {
	const input = entry.detail.input;
	if (input === null || input === undefined) {
		return '';
	}
	if (typeof input === 'string') {
		return input;
	}
	if (typeof input === 'object') {
		const rec = input as Record<string, unknown>;
		if ((entry.detail.kind === 'shell' || entry.detail.kind === 'execute') && typeof rec.command === 'string') {
			return `$ ${rec.command}`;
		}
		try {
			return JSON.stringify(input, null, 2);
		} catch {
			return String(input);
		}
	}
	return String(input);
}

function permissionOptionStyle(kind: string): string {
	if (kind === 'allow_once') {
		return 'primary';
	}
	if (kind === 'reject_once' || kind === 'reject_always') {
		return 'danger';
	}
	return 'secondary';
}

function permissionOptionDecisionType(kind: string): ApprovalDecisionType {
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

interface DiffLine {
	kind: 'context' | 'add' | 'remove';
	text: string;
}

function computeSimpleDiffLines(oldText: string | null | undefined, newText: string): DiffLine[] {
	const oldLines = oldText ? oldText.split(/\r?\n/) : [];
	const newLines = newText ? newText.split(/\r?\n/) : [];

	if (oldLines.length === 0) {
		return newLines.slice(0, 80).map((text) => ({ kind: 'add', text }));
	}

	// Trim common prefix and suffix to highlight changed hunk concisely.
	let prefix = 0;
	while (
		prefix < oldLines.length &&
		prefix < newLines.length &&
		oldLines[prefix] === newLines[prefix]
	) {
		prefix += 1;
	}

	let suffix = 0;
	while (
		suffix < oldLines.length - prefix &&
		suffix < newLines.length - prefix &&
		oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
	) {
		suffix += 1;
	}

	const lines: DiffLine[] = [];
	const contextStart = Math.max(0, prefix - 2);
	for (let i = contextStart; i < prefix; i++) {
		lines.push({ kind: 'context', text: oldLines[i] });
	}
	for (let i = prefix; i < oldLines.length - suffix; i++) {
		lines.push({ kind: 'remove', text: oldLines[i] });
	}
	for (let i = prefix; i < newLines.length - suffix; i++) {
		lines.push({ kind: 'add', text: newLines[i] });
	}
	const contextEnd = Math.min(oldLines.length, oldLines.length - suffix + 2);
	for (let i = oldLines.length - suffix; i < contextEnd; i++) {
		lines.push({ kind: 'context', text: oldLines[i] });
	}

	return lines.slice(0, 120);
}

interface QuestionDraft {
	selected: Set<string>;
	useOther: boolean;
	otherText: string;
}

interface RenderedEntryCache {
	signature: string;
	element: HTMLElement;
}

export class VibePanel {
	private readonly root: HTMLDivElement;
	private readonly contextBadgeEl: HTMLDivElement;
	private readonly contextTextEl: HTMLSpanElement;
	private readonly contextFillEl: HTMLDivElement;
	private readonly costBadgeEl: HTMLSpanElement;
	private readonly statusBadgesEl: HTMLDivElement;
	private readonly sessionsBtn: HTMLButtonElement;
	private readonly forkBtn: HTMLButtonElement;
	private readonly rawTuiBtn: HTMLButtonElement;
	private readonly sessionDrawerEl: HTMLDivElement;
	private readonly bannersEl: HTMLDivElement;
	private readonly planTrayEl: HTMLDivElement;
	private readonly streamWrapEl: HTMLDivElement;
	private readonly streamEl: HTMLDivElement;
	private readonly jumpBottomBtn: HTMLButtonElement;
	private readonly callbackTrayEl: HTMLDivElement;
	private readonly slashMenuEl: HTMLDivElement;
	private readonly composerInput: HTMLTextAreaElement;
	private readonly primaryActionBtn: HTMLButtonElement;
	private readonly stopBtn: HTMLButtonElement;
	private readonly retryBtn: HTMLButtonElement;
	private readonly modelSelect: HTMLSelectElement;
	private readonly effortSelect: HTMLSelectElement;
	private readonly policySelect: HTMLSelectElement;
	private readonly agentSelect: HTMLSelectElement;
	private readonly extraControlsEl: HTMLDivElement;

	private state: HarnessUiState | undefined;
	private sessionsOpen = false;
	private plansCollapsed = false;
	private autoScrollPinned = true;
	private readonly expandedIds = new Set<string>();
	private readonly entryCache = new Map<string, RenderedEntryCache>();
	private readonly approvalFeedback = new Map<string, string>();
	private readonly approvalPathScope = new Map<string, PathGrantScope>();
	private readonly questionDrafts = new Map<string, Map<number, QuestionDraft>>();
	private readonly elicitationDrafts = new Map<string, Map<string, unknown>>();
	private apiKeyDraft = '';
	private renameDraft = '';
	private lastCallbackSignature = '';
	private lastPlanSignature = '';
	private lastExtraControlsSignature = '';
	private lastStatusBadgesSignature = '';
	private slashSuggestions: SlashSuggestion[] = [];
	private slashActiveIndex = 0;

	constructor(
		private readonly container: HTMLElement,
		private readonly host: VibePanelHost
	) {
		this.root = document.createElement('div');
		this.root.className = 'vibe-panel';

		// Compact top toolbar
		const header = document.createElement('div');
		header.className = 'vibe-header';

		const headerActions = document.createElement('div');
		headerActions.className = 'vibe-header-actions';

		this.contextBadgeEl = document.createElement('div');
		this.contextBadgeEl.className = 'vibe-context-badge';
		this.contextBadgeEl.hidden = true;
		this.contextTextEl = document.createElement('span');
		this.contextTextEl.className = 'vibe-context-text';
		const barTrack = document.createElement('div');
		barTrack.className = 'vibe-context-bar';
		this.contextFillEl = document.createElement('div');
		this.contextFillEl.className = 'vibe-context-fill';
		barTrack.append(this.contextFillEl);
		this.contextBadgeEl.append(this.contextTextEl, barTrack);

		this.costBadgeEl = document.createElement('span');
		this.costBadgeEl.className = 'vibe-cost-badge';
		this.costBadgeEl.hidden = true;

		this.statusBadgesEl = document.createElement('div');
		this.statusBadgesEl.className = 'vibe-status-badges';
		this.statusBadgesEl.hidden = true;

		this.sessionsBtn = this.makeHeaderBtn('Sessions', 'Browse & switch sessions', () => {
			this.sessionsOpen = !this.sessionsOpen;
			if (this.sessionsOpen) {
				this.host.sendAction({ type: 'listSessions' });
			}
			this.renderSessionDrawer();
		});

		this.forkBtn = this.makeHeaderBtn('Fork', 'Fork current conversation into a parallel session', () => {
			this.host.sendAction({ type: 'forkSession' });
		});
		this.forkBtn.hidden = true;

		this.rawTuiBtn = this.makeHeaderBtn('Raw TUI', 'Switch to raw terminal TUI', () => {
			this.host.switchToRawTui();
		});

		const headerLeft = document.createElement('div');
		headerLeft.className = 'vibe-header-left';
		headerLeft.append(
			this.contextBadgeEl,
			this.costBadgeEl,
			this.statusBadgesEl,
			this.sessionsBtn,
			this.forkBtn
		);

		headerActions.append(headerLeft, this.rawTuiBtn);
		header.append(headerActions);

		// Session drawer
		this.sessionDrawerEl = document.createElement('div');
		this.sessionDrawerEl.className = 'vibe-session-drawer';
		this.sessionDrawerEl.hidden = true;

		// Banners (trust / auth / warnings / notices / errors)
		this.bannersEl = document.createElement('div');
		this.bannersEl.className = 'vibe-banners';

		// Live execution plan tray (Antigravity ACP plans)
		this.planTrayEl = document.createElement('div');
		this.planTrayEl.className = 'vibe-plan-tray';
		this.planTrayEl.hidden = true;

		// Conversation stream
		this.streamWrapEl = document.createElement('div');
		this.streamWrapEl.className = 'vibe-stream-wrap';

		this.streamEl = document.createElement('div');
		this.streamEl.className = 'vibe-stream';
		this.streamEl.addEventListener('scroll', () => {
			const distance =
				this.streamEl.scrollHeight -
				this.streamEl.scrollTop -
				this.streamEl.clientHeight;
			this.autoScrollPinned = distance <= 40;
			this.jumpBottomBtn.hidden = this.autoScrollPinned;
		});

		this.jumpBottomBtn = document.createElement('button');
		this.jumpBottomBtn.type = 'button';
		this.jumpBottomBtn.className = 'vibe-jump-bottom';
		this.jumpBottomBtn.textContent = '↓ Latest';
		this.jumpBottomBtn.hidden = true;
		this.jumpBottomBtn.addEventListener('click', () => {
			this.autoScrollPinned = true;
			this.jumpBottomBtn.hidden = true;
			this.scrollToBottom();
		});

		this.streamWrapEl.append(this.streamEl, this.jumpBottomBtn);

		// Sticky interactive callback tray
		this.callbackTrayEl = document.createElement('div');
		this.callbackTrayEl.className = 'vibe-callback-tray';
		this.callbackTrayEl.hidden = true;

		// Composer footer
		const footer = document.createElement('div');
		footer.className = 'vibe-footer';

		this.slashMenuEl = document.createElement('div');
		this.slashMenuEl.className = 'vibe-slash-menu';
		this.slashMenuEl.hidden = true;

		const composerBox = document.createElement('div');
		composerBox.className = 'vibe-composer-box';

		this.composerInput = document.createElement('textarea');
		this.composerInput.className = 'vibe-composer-input';
		this.composerInput.rows = 1;
		this.composerInput.placeholder = 'Ask AI harness… (type / for commands)';
		this.composerInput.setAttribute('aria-label', 'Message prompt');
		this.composerInput.addEventListener('input', () => {
			this.resizeComposer();
			this.updateSlashMenu();
		});
		this.composerInput.addEventListener('keydown', (event) => {
			this.handleComposerKeyDown(event);
		});

		const composerActions = document.createElement('div');
		composerActions.className = 'vibe-composer-actions';

		this.retryBtn = document.createElement('button');
		this.retryBtn.type = 'button';
		this.retryBtn.className = 'vibe-btn secondary';
		this.retryBtn.textContent = 'Retry';
		this.retryBtn.hidden = true;
		this.retryBtn.addEventListener('click', () => {
			this.host.sendAction({ type: 'retryTurn' });
		});

		this.stopBtn = document.createElement('button');
		this.stopBtn.type = 'button';
		this.stopBtn.className = 'vibe-btn danger';
		this.stopBtn.textContent = 'Stop';
		this.stopBtn.hidden = true;
		this.stopBtn.addEventListener('click', () => {
			this.host.sendAction({ type: 'interruptTurn' });
		});

		this.primaryActionBtn = document.createElement('button');
		this.primaryActionBtn.type = 'button';
		this.primaryActionBtn.className = 'vibe-btn primary';
		this.primaryActionBtn.textContent = 'Send';
		this.primaryActionBtn.addEventListener('click', () => {
			this.submitComposer();
		});

		composerActions.append(this.retryBtn, this.stopBtn, this.primaryActionBtn);
		composerBox.append(this.composerInput, composerActions);

		// Controls strip (Model, Effort, Mode/Permissions, Agent, extra ACP config options)
		const controls = document.createElement('div');
		controls.className = 'vibe-controls';

		this.modelSelect = this.makeControlSelect('Model');
		this.modelSelect.addEventListener('change', () => {
			const modelAlias = this.modelSelect.value;
			if (!modelAlias || !this.state) {
				return;
			}
			const chosen = this.state.models.find((m) => m.alias === modelAlias);
			const currentEffort = this.state.activeModel?.thinking;
			const nextEffort =
				chosen && currentEffort && chosen.thinkingLevels.includes(currentEffort)
					? currentEffort
					: chosen?.thinking;
			this.host.sendAction({
				type: 'setModel',
				modelAlias,
				reasoningEffort: nextEffort,
				sessionOnly: false,
			});
		});

		this.effortSelect = this.makeControlSelect('Thinking effort');
		this.effortSelect.addEventListener('change', () => {
			const reasoningEffort = this.effortSelect.value;
			const modelAlias = this.state?.activeModel?.alias;
			if (!modelAlias || !reasoningEffort) {
				return;
			}
			this.host.sendAction({
				type: 'setModel',
				modelAlias,
				reasoningEffort,
				sessionOnly: false,
			});
		});

		this.policySelect = this.makeControlSelect('Mode / Approval policy');
		this.policySelect.addEventListener('change', () => {
			const policyName = this.policySelect.value;
			if (!policyName) {
				return;
			}
			this.host.sendAction({ type: 'setApprovalPolicy', policyName });
		});

		this.agentSelect = this.makeControlSelect('Agent');
		this.agentSelect.hidden = true;
		this.agentSelect.addEventListener('change', () => {
			const agentName = this.agentSelect.value;
			if (!agentName) {
				return;
			}
			this.host.sendAction({ type: 'setAgent', agentName });
		});

		this.extraControlsEl = document.createElement('div');
		this.extraControlsEl.className = 'vibe-extra-controls';
		this.extraControlsEl.hidden = true;

		controls.append(this.modelSelect, this.effortSelect, this.policySelect, this.agentSelect);
		footer.append(this.slashMenuEl, composerBox, controls, this.extraControlsEl);

		this.root.append(
			header,
			this.sessionDrawerEl,
			this.bannersEl,
			this.planTrayEl,
			this.streamWrapEl,
			this.callbackTrayEl,
			footer
		);
		this.container.replaceChildren(this.root);
	}

	public update(state: HarnessUiState): void {
		this.state = state;
		this.renderHeader(state);
		this.renderSessionDrawer();
		this.renderBanners(state);
		this.renderPlans(state);
		this.renderStream(state);
		this.renderCallbacks(state);
		this.renderFooter(state);
	}

	public focusComposer(): void {
		this.composerInput.focus();
	}

	public dispose(): void {
		this.entryCache.clear();
		this.root.remove();
	}

	private getDisplayName(state: HarnessUiState): string {
		return state.displayName || 'Mistral Vibe';
	}

	private makeHeaderBtn(
		label: string,
		tooltip: string,
		onClick: () => void
	): HTMLButtonElement {
		const btn = document.createElement('button');
		btn.type = 'button';
		btn.className = 'vibe-header-btn';
		btn.textContent = label;
		btn.title = tooltip;
		btn.addEventListener('click', onClick);
		return btn;
	}

	private makeControlSelect(ariaLabel: string): HTMLSelectElement {
		const select = document.createElement('select');
		select.className = 'vibe-control-select';
		select.setAttribute('aria-label', ariaLabel);
		select.title = ariaLabel;
		return select;
	}

	private renderHeader(state: HarnessUiState): void {
		const displayName = this.getDisplayName(state);
		this.rawTuiBtn.title = `Switch to raw ${displayName} terminal TUI`;

		const contextTokens = state.stats?.contextTokens ?? 0;
		const contextWindow = state.contextWindow;
		if (contextWindow > 0) {
			const pct = Math.min(100, Math.round((contextTokens / contextWindow) * 100));
			this.contextBadgeEl.hidden = false;
			this.contextTextEl.textContent = `${formatTokens(contextTokens)} / ${formatTokens(contextWindow)}`;
			this.contextBadgeEl.title = `Context usage: ${contextTokens.toLocaleString()} / ${contextWindow.toLocaleString()} tokens (${pct}%)`;
			this.contextFillEl.style.width = `${pct}%`;
			this.contextFillEl.classList.toggle('warn', pct >= 75 && pct < 90);
			this.contextFillEl.classList.toggle('high', pct >= 90);
		} else {
			this.contextBadgeEl.hidden = true;
		}

		if (state.usageCost && Number.isFinite(state.usageCost.amount) && state.usageCost.amount > 0) {
			this.costBadgeEl.hidden = false;
			this.costBadgeEl.textContent = formatUsageCost(state.usageCost);
			this.costBadgeEl.title = `Cumulative session usage: ${formatUsageCost(state.usageCost)}`;
		} else {
			this.costBadgeEl.hidden = true;
		}

		const badges = state.statusBadges ?? [];
		const badgeSig = JSON.stringify(badges);
		if (badgeSig !== this.lastStatusBadgesSignature) {
			this.lastStatusBadgesSignature = badgeSig;
			if (badges.length === 0) {
				this.statusBadgesEl.hidden = true;
				this.statusBadgesEl.replaceChildren();
			} else {
				this.statusBadgesEl.hidden = false;
				this.statusBadgesEl.replaceChildren();
				for (const badge of badges) {
					const pill = document.createElement('span');
					pill.className = `vibe-status-badge ${badge.tone ?? 'neutral'}`;
					pill.textContent = badge.label;
					if (badge.title) {
						pill.title = badge.title;
					}
					this.statusBadgesEl.append(pill);
				}
			}
		}

		this.sessionsBtn.disabled =
			state.status === 'connecting' || state.status === 'error' || state.status === 'needs_auth';

		const showFork = Boolean(state.capabilities?.canForkSession && state.sessionId);
		this.forkBtn.hidden = !showFork;
		this.forkBtn.disabled = state.status !== 'ready' || state.isRunning;
	}

	private renderSessionDrawer(): void {
		const state = this.state;
		const forceShow = state?.status === 'picking_session';
		if (!state || (!this.sessionsOpen && !forceShow)) {
			this.sessionDrawerEl.hidden = true;
			return;
		}

		this.sessionDrawerEl.hidden = false;
		this.sessionDrawerEl.replaceChildren();

		const drawerHeader = document.createElement('div');
		drawerHeader.className = 'vibe-drawer-header';

		const label = document.createElement('span');
		label.className = 'vibe-drawer-title';
		label.textContent = forceShow ? 'Resume a session' : 'Sessions';

		const actions = document.createElement('div');
		actions.className = 'vibe-drawer-actions';

		const newBtn = document.createElement('button');
		newBtn.type = 'button';
		newBtn.className = 'vibe-btn primary small';
		newBtn.textContent = 'New Session';
		newBtn.addEventListener('click', () => {
			this.sessionsOpen = false;
			this.renderSessionDrawer();
			this.host.sendAction({ type: 'newSession' });
		});
		actions.append(newBtn);

		if (state.capabilities?.canForkSession && state.sessionId && !forceShow) {
			const forkBtn = document.createElement('button');
			forkBtn.type = 'button';
			forkBtn.className = 'vibe-btn secondary small';
			forkBtn.textContent = 'Fork';
			forkBtn.disabled = state.isRunning;
			forkBtn.addEventListener('click', () => {
				this.sessionsOpen = false;
				this.renderSessionDrawer();
				this.host.sendAction({ type: 'forkSession' });
			});
			actions.append(forkBtn);
		}

		if (state.capabilities?.canCompactSession && state.sessionId && !forceShow) {
			const compactBtn = document.createElement('button');
			compactBtn.type = 'button';
			compactBtn.className = 'vibe-btn secondary small';
			compactBtn.textContent = 'Compact';
			compactBtn.title = 'Compact session context';
			compactBtn.disabled = state.isRunning;
			compactBtn.addEventListener('click', () => {
				this.sessionsOpen = false;
				this.renderSessionDrawer();
				this.host.sendAction({ type: 'compactSession' });
			});
			actions.append(compactBtn);
		}

		if (!forceShow) {
			const closeBtn = document.createElement('button');
			closeBtn.type = 'button';
			closeBtn.className = 'vibe-btn secondary small';
			closeBtn.textContent = 'Close';
			closeBtn.addEventListener('click', () => {
				this.sessionsOpen = false;
				this.renderSessionDrawer();
			});
			actions.append(closeBtn);
		}

		drawerHeader.append(label, actions);
		this.sessionDrawerEl.append(drawerHeader);

		if (state.capabilities?.canRenameSession && state.sessionId && !forceShow) {
			const renameForm = document.createElement('form');
			renameForm.className = 'vibe-rename-form';

			const renameInputId = `omvs-rename-${state.sessionId.slice(0, 8)}`;
			const renameLabel = document.createElement('label');
			renameLabel.htmlFor = renameInputId;
			renameLabel.className = 'visually-hidden';
			renameLabel.textContent = 'Rename current session';

			const renameInput = document.createElement('input');
			renameInput.id = renameInputId;
			renameInput.type = 'text';
			renameInput.className = 'vibe-callback-input';
			renameInput.placeholder = 'Rename current session…';
			renameInput.value = this.renameDraft || (state.title !== this.getDisplayName(state) ? state.title : '');
			renameInput.addEventListener('input', () => {
				this.renameDraft = renameInput.value;
			});

			const saveBtn = document.createElement('button');
			saveBtn.type = 'submit';
			saveBtn.className = 'vibe-btn secondary small';
			saveBtn.textContent = 'Rename';

			renameForm.addEventListener('submit', (event) => {
				event.preventDefault();
				const nextTitle = renameInput.value.trim();
				if (!nextTitle) {
					return;
				}
				this.renameDraft = '';
				this.host.sendAction({ type: 'renameSession', title: nextTitle });
			});

			renameForm.append(renameLabel, renameInput, saveBtn);
			this.sessionDrawerEl.append(renameForm);
		}

		const listEl = document.createElement('div');
		listEl.className = 'vibe-session-list';

		const sessions = state.sessionList;
		if (!sessions) {
			const loading = document.createElement('div');
			loading.className = 'vibe-session-empty';
			loading.textContent = 'Loading sessions…';
			listEl.append(loading);
		} else if (sessions.length === 0) {
			const empty = document.createElement('div');
			empty.className = 'vibe-session-empty';
			empty.textContent = 'No saved sessions for this folder.';
			listEl.append(empty);
		} else {
			const canDelete = Boolean(state.capabilities?.canDeleteSession);
			for (const item of sessions) {
				const row = document.createElement('button');
				row.type = 'button';
				row.className = 'vibe-session-item';
				if (item.id === state.sessionId) {
					row.classList.add('current');
				}

				const titleSpan = document.createElement('span');
				titleSpan.className = 'vibe-session-item-title';
				titleSpan.textContent = item.title?.trim() || item.preview?.trim() || item.id.slice(0, 8);

				const metaSpan = document.createElement('span');
				metaSpan.className = 'vibe-session-item-meta';
				metaSpan.textContent = formatRelativeTime(item.bumpedAt ?? item.updatedAt);

				row.append(titleSpan, metaSpan);
				row.addEventListener('click', () => {
					this.sessionsOpen = false;
					if (item.id !== state.sessionId || forceShow) {
						this.host.sendAction({ type: 'resumeSession', sessionId: item.id });
					} else {
						this.renderSessionDrawer();
					}
				});

				if (canDelete) {
					const rowWrap = document.createElement('div');
					rowWrap.className = 'vibe-session-row';

					const deleteBtn = document.createElement('button');
					deleteBtn.type = 'button';
					deleteBtn.className = 'vibe-session-delete';
					deleteBtn.textContent = '×';
					deleteBtn.title = 'Delete session';
					deleteBtn.setAttribute(
						'aria-label',
						`Delete session ${item.title?.trim() || item.id.slice(0, 8)}`
					);
					deleteBtn.disabled = state.isRunning && item.id === state.sessionId;
					deleteBtn.addEventListener('click', () => {
						this.host.sendAction({ type: 'deleteSession', sessionId: item.id });
					});

					rowWrap.append(row, deleteBtn);
					listEl.append(rowWrap);
				} else {
					listEl.append(row);
				}
			}
		}

		this.sessionDrawerEl.append(listEl);
	}

	private renderBanners(state: HarnessUiState): void {
		const displayName = this.getDisplayName(state);
		this.bannersEl.replaceChildren();

		if (state.status === 'needs_trust' && state.trustDetails) {
			const card = document.createElement('div');
			card.className = 'vibe-banner trust';

			const heading = document.createElement('div');
			heading.className = 'vibe-banner-title';
			heading.textContent = 'Trust this workspace?';

			const body = document.createElement('div');
			body.className = 'vibe-banner-body';
			body.textContent = `${displayName} found project configuration in ${state.trustDetails.cwd}. Choose whether to trust this workspace.`;

			card.append(heading, body);

			const detected = [
				...(state.trustDetails.detectedFiles ?? []),
				...(state.trustDetails.repoDetectedFiles ?? []),
			];
			if (detected.length > 0) {
				const filesEl = document.createElement('div');
				filesEl.className = 'vibe-banner-meta';
				filesEl.textContent = `Detected: ${detected.slice(0, 5).join(', ')}`;
				card.append(filesEl);
			}

			const btnRow = document.createElement('div');
			btnRow.className = 'vibe-banner-actions';
			for (const decision of state.trustDetails.availableDecisions) {
				const meta = TRUST_DECISION_LABEL[decision] ?? {
					label: decision,
					style: 'secondary',
				};
				const btn = document.createElement('button');
				btn.type = 'button';
				btn.className = `vibe-btn ${meta.style} small`;
				btn.textContent = meta.label;
				btn.addEventListener('click', () => {
					this.host.sendAction({ type: 'resolveTrust', decision });
				});
				btnRow.append(btn);
			}
			card.append(btnRow);
			this.bannersEl.append(card);
		}

		if (state.status === 'needs_auth' && state.authDetails) {
			const card = document.createElement('div');
			card.className = 'vibe-banner auth';

			const heading = document.createElement('div');
			heading.className = 'vibe-banner-title';
			heading.textContent = `Sign in to ${displayName}`;

			const body = document.createElement('div');
			body.className = 'vibe-banner-body';
			body.textContent =
				state.authDetails.message ||
				`Authenticate with ${displayName} to start a session.`;

			card.append(heading, body);

			if (state.authDetails.isAuthenticating) {
				const progress = document.createElement('div');
				progress.className = 'vibe-banner-meta';
				progress.setAttribute('role', 'status');
				progress.textContent = 'Waiting for authentication to complete…';
				card.append(progress);
			}

			const nonApiMethods = state.authDetails.methods.filter(
				(m) => m.id !== 'gemini-api-key' && m.type !== 'terminal'
			);
			const terminalMethods = state.authDetails.methods.filter((m) => m.type === 'terminal');
			const apiKeyMethod = state.authDetails.methods.find((m) => m.id === 'gemini-api-key');

			for (const terminalMethod of terminalMethods) {
				if (terminalMethod.description) {
					const hint = document.createElement('div');
					hint.className = 'vibe-banner-meta';
					hint.textContent = `${terminalMethod.name}: ${terminalMethod.description}`;
					card.append(hint);
				}
			}

			if (nonApiMethods.length > 0) {
				const btnRow = document.createElement('div');
				btnRow.className = 'vibe-banner-actions';
				nonApiMethods.forEach((method, idx) => {
					const btn = document.createElement('button');
					btn.type = 'button';
					btn.className = `vibe-btn ${idx === 0 ? 'primary' : 'secondary'} small`;
					btn.textContent = method.name || method.id;
					if (method.description) {
						btn.title = method.description;
					}
					btn.disabled = Boolean(state.authDetails?.isAuthenticating);
					btn.addEventListener('click', () => {
						this.host.sendAction({ type: 'authenticate', methodId: method.id });
					});
					btnRow.append(btn);
				});
				card.append(btnRow);
			}

			if (apiKeyMethod) {
				const apiForm = document.createElement('form');
				apiForm.className = 'vibe-auth-apikey-form';

				const inputId = 'omvs-agy-api-key';
				const label = document.createElement('label');
				label.htmlFor = inputId;
				label.className = 'vibe-banner-meta';
				label.textContent = 'Gemini API key (leave empty to use GEMINI_API_KEY env):';

				const row = document.createElement('div');
				row.className = 'vibe-auth-apikey-row';

				const keyInput = document.createElement('input');
				keyInput.id = inputId;
				keyInput.type = 'password';
				keyInput.className = 'vibe-callback-input';
				keyInput.autocomplete = 'off';
				keyInput.placeholder = 'Optional API key…';
				keyInput.value = this.apiKeyDraft;
				keyInput.disabled = Boolean(state.authDetails.isAuthenticating);
				keyInput.addEventListener('input', () => {
					this.apiKeyDraft = keyInput.value;
				});

				const useKeyBtn = document.createElement('button');
				useKeyBtn.type = 'submit';
				useKeyBtn.className = 'vibe-btn secondary small';
				useKeyBtn.textContent = apiKeyMethod.name || 'Use API key';
				useKeyBtn.disabled = Boolean(state.authDetails.isAuthenticating);

				apiForm.addEventListener('submit', (event) => {
					event.preventDefault();
					const key = this.apiKeyDraft.trim();
					this.apiKeyDraft = '';
					this.host.sendAction({
						type: 'authenticate',
						methodId: apiKeyMethod.id,
						apiKey: key || undefined,
					});
				});

				row.append(keyInput, useKeyBtn);
				apiForm.append(label, row);
				card.append(apiForm);
			}

			const fallbackRow = document.createElement('div');
			fallbackRow.className = 'vibe-banner-actions';

			const retryBtn = document.createElement('button');
			retryBtn.type = 'button';
			retryBtn.className = 'vibe-btn secondary small';
			retryBtn.textContent = 'Retry';
			retryBtn.disabled = Boolean(state.authDetails.isAuthenticating);
			retryBtn.addEventListener('click', () => {
				this.host.sendAction({ type: 'retryConnect' });
			});

			const tuiBtn = document.createElement('button');
			tuiBtn.type = 'button';
			tuiBtn.className = 'vibe-btn secondary small';
			tuiBtn.textContent = 'Sign in via Raw TUI';
			tuiBtn.addEventListener('click', () => {
				this.host.switchToRawTui();
			});

			fallbackRow.append(retryBtn, tuiBtn);
			card.append(fallbackRow);
			this.bannersEl.append(card);
		}

		if (state.status === 'error' && state.errorMessage) {
			const card = document.createElement('div');
			card.className = 'vibe-banner error';

			const title = document.createElement('div');
			title.className = 'vibe-banner-title';
			title.textContent = `${displayName} unavailable`;

			const pre = document.createElement('pre');
			pre.className = 'vibe-error-text';
			pre.textContent = state.errorMessage;

			const btnRow = document.createElement('div');
			btnRow.className = 'vibe-banner-actions';

			const retryBtn = document.createElement('button');
			retryBtn.type = 'button';
			retryBtn.className = 'vibe-btn primary small';
			retryBtn.textContent = 'Retry';
			retryBtn.addEventListener('click', () => {
				this.host.sendAction({ type: 'retryConnect' });
			});

			const settingsBtn = document.createElement('button');
			settingsBtn.type = 'button';
			settingsBtn.className = 'vibe-btn secondary small';
			settingsBtn.textContent = 'Open Settings';
			settingsBtn.addEventListener('click', () => {
				this.host.openSettings(state.settingsQuery ?? 'omvs.vibe.executablePath');
			});

			const tuiBtn = document.createElement('button');
			tuiBtn.type = 'button';
			tuiBtn.className = 'vibe-btn secondary small';
			tuiBtn.textContent = 'Raw TUI';
			tuiBtn.addEventListener('click', () => {
				this.host.switchToRawTui();
			});

			btnRow.append(retryBtn, settingsBtn, tuiBtn);
			if (state.hasUnderlyingTerminal) {
				const backBtn = document.createElement('button');
				backBtn.type = 'button';
				backBtn.className = 'vibe-btn secondary small';
				backBtn.textContent = 'Back to Terminal';
				backBtn.addEventListener('click', () => {
					this.host.exitToTerminal();
				});
				btnRow.append(backBtn);
			}

			card.append(title, pre, btnRow);
			this.bannersEl.append(card);
		}

		if (state.retrying) {
			const retryBanner = document.createElement('div');
			retryBanner.className = 'vibe-banner warning';
			retryBanner.textContent = `Retrying (${state.retrying.category}): ${state.retrying.detail}`;
			this.bannersEl.append(retryBanner);
		}

		for (const warning of state.validationWarnings) {
			const warnEl = document.createElement('div');
			warnEl.className = 'vibe-banner warning';
			warnEl.textContent = warning;
			this.bannersEl.append(warnEl);
		}

		for (const notice of state.notices) {
			const noticeEl = document.createElement('div');
			noticeEl.className = `vibe-banner ${notice.level} dismissible`;

			const text = document.createElement('div');
			text.className = 'vibe-banner-body prewrap';
			text.textContent = notice.message;

			const closeBtn = document.createElement('button');
			closeBtn.type = 'button';
			closeBtn.className = 'vibe-notice-dismiss';
			closeBtn.textContent = '×';
			closeBtn.title = 'Dismiss';
			closeBtn.setAttribute('aria-label', 'Dismiss notice');
			closeBtn.addEventListener('click', () => {
				this.host.sendAction({ type: 'dismissNotice', id: notice.id });
			});

			noticeEl.append(text, closeBtn);
			this.bannersEl.append(noticeEl);
		}
	}

	private renderPlans(state: HarnessUiState): void {
		const plans = state.plans ?? [];
		if (plans.length === 0) {
			if (!this.planTrayEl.hidden) {
				this.planTrayEl.hidden = true;
				this.planTrayEl.replaceChildren();
			}
			this.lastPlanSignature = '';
			return;
		}

		const sig = `${this.plansCollapsed ? '1' : '0'}:${JSON.stringify(plans)}`;
		if (sig === this.lastPlanSignature && !this.planTrayEl.hidden) {
			return;
		}
		this.lastPlanSignature = sig;
		this.planTrayEl.hidden = false;
		this.planTrayEl.replaceChildren();

		const summaryText = this.summarizePlans(plans);

		const toggleBtn = document.createElement('button');
		toggleBtn.type = 'button';
		toggleBtn.className = 'vibe-plan-toggle';
		toggleBtn.setAttribute('aria-expanded', this.plansCollapsed ? 'false' : 'true');

		const chevron = document.createElement('span');
		chevron.className = 'vibe-disclosure-chevron';
		chevron.textContent = this.plansCollapsed ? '▸' : '▾';

		const label = document.createElement('span');
		label.className = 'vibe-plan-title';
		label.textContent = summaryText;

		toggleBtn.append(chevron, label);
		toggleBtn.addEventListener('click', () => {
			this.plansCollapsed = !this.plansCollapsed;
			this.lastPlanSignature = '';
			if (this.state) {
				this.renderPlans(this.state);
			}
		});
		this.planTrayEl.append(toggleBtn);

		if (this.plansCollapsed) {
			return;
		}

		const body = document.createElement('div');
		body.className = 'vibe-plan-body';

		for (const plan of plans) {
			if (plan.type === 'items') {
				const list = document.createElement('ol');
				list.className = 'vibe-plan-list';
				for (const item of plan.entries) {
					const li = document.createElement('li');
					li.className = `vibe-plan-item status-${item.status}`;

					const statusIcon = document.createElement('span');
					statusIcon.className = 'vibe-plan-icon';
					statusIcon.setAttribute('aria-hidden', 'true');
					statusIcon.textContent =
						item.status === 'completed'
							? '✓'
							: item.status === 'in_progress'
								? '◉'
								: '○';

					const textSpan = document.createElement('span');
					textSpan.className = 'vibe-plan-text';
					textSpan.textContent = item.content;

					li.append(statusIcon, textSpan);
					if (item.priority) {
						const prio = document.createElement('span');
						prio.className = `vibe-plan-priority priority-${item.priority}`;
						prio.textContent = item.priority;
						li.append(prio);
					}
					list.append(li);
				}
				body.append(list);
			} else if (plan.type === 'markdown') {
				const mdWrap = document.createElement('div');
				mdWrap.className = 'vibe-plan-markdown md-root';
				if (plan.path) {
					const pathBadge = document.createElement('div');
					pathBadge.className = 'vibe-plan-path';
					pathBadge.textContent = plan.path;
					mdWrap.append(pathBadge);
				}
				mdWrap.append(renderMarkdown(plan.content, (code) => this.host.copyText(code)));
				body.append(mdWrap);
			}
		}

		this.planTrayEl.append(body);
	}

	private summarizePlans(plans: readonly HarnessPlan[]): string {
		let total = 0;
		let completed = 0;
		for (const plan of plans) {
			if (plan.type === 'items') {
				total += plan.entries.length;
				completed += plan.entries.filter((e) => e.status === 'completed').length;
			}
		}
		if (total > 0) {
			return `Plan · ${completed}/${total} completed`;
		}
		return plans.length === 1 ? 'Execution Plan' : `Execution Plans (${plans.length})`;
	}

	private renderStream(state: HarnessUiState): void {
		const displayName = this.getDisplayName(state);

		if (state.status === 'connecting' && state.history.length === 0) {
			this.entryCache.clear();
			const connecting = document.createElement('div');
			connecting.className = 'vibe-placeholder';
			connecting.textContent = `Connecting to ${displayName} in ${state.cwd}…`;
			this.streamEl.replaceChildren(connecting);
			return;
		}

		if (state.history.length === 0) {
			this.entryCache.clear();
			const empty = document.createElement('div');
			empty.className = 'vibe-placeholder';

			const heading = document.createElement('div');
			heading.className = 'vibe-placeholder-title';
			heading.textContent = displayName;

			const sub = document.createElement('div');
			sub.className = 'vibe-placeholder-sub';
			sub.textContent = state.activeModel
				? `${state.activeModel.displayName} • ${state.cwd}`
				: state.cwd;

			empty.append(heading, sub);
			this.streamEl.replaceChildren(empty);
			return;
		}

		const visibleEntries = state.history.filter((entry) => {
			if (entry.type === 'message' && entry.role === 'system') {
				return false;
			}
			// Callbacks are shown interactively in the sticky tray while open.
			if (entry.type === 'callback' && entry.state.status === 'open') {
				return false;
			}
			return true;
		});

		const activeIds = new Set<string>();
		const nodes: HTMLElement[] = [];

		for (const entry of visibleEntries) {
			activeIds.add(entry.id);
			const sig = this.computeEntrySignature(entry);
			const cached = this.entryCache.get(entry.id);
			if (cached && cached.signature === sig) {
				nodes.push(cached.element);
			} else {
				const element = this.renderHistoryEntry(entry);
				this.entryCache.set(entry.id, { signature: sig, element });
				nodes.push(element);
			}
		}

		for (const id of [...this.entryCache.keys()]) {
			if (!activeIds.has(id)) {
				this.entryCache.delete(id);
			}
		}

		if (state.lastTurnError && !state.isRunning) {
			const errBox = document.createElement('div');
			errBox.className = 'vibe-turn-error';
			errBox.textContent = `Turn error: ${state.lastTurnError}`;
			nodes.push(errBox);
		}

		if (state.isRunning) {
			const working = document.createElement('div');
			working.className = 'vibe-working-indicator';
			working.setAttribute('role', 'status');
			working.textContent =
				state.activeCallbacks.length > 0
					? 'Waiting for input…'
					: `${displayName} is working…`;
			nodes.push(working);
		}

		// Sync DOM children cleanly while reusing existing cached nodes.
		this.streamEl.replaceChildren(...nodes);

		if (this.autoScrollPinned) {
			this.scrollToBottom();
		}
	}

	private computeEntrySignature(entry: PublicHistoryEntry): string {
		const isExpanded = this.expandedIds.has(entry.id) ? '1' : '0';
		switch (entry.type) {
			case 'message': {
				const text = extractMessageText(entry);
				return `m:${entry.updatedAt}:${entry.generationStatus}:${entry.outcome?.type ?? ''}:${text.length}:${text.slice(-32)}`;
			}
			case 'reasoning': {
				return `r:${isExpanded}:${entry.updatedAt}:${entry.generationStatus}:${entry.text.length}`;
			}
			case 'effect': {
				const outLen = 'outputText' in entry.state && entry.state.outputText ? entry.state.outputText.length : 0;
				const diffCount = entry.detail.diffs?.length ?? 0;
				return `e:${isExpanded}:${entry.updatedAt}:${entry.state.status}:${outLen}:${diffCount}:${entry.title}`;
			}
			case 'callback': {
				return `c:${entry.updatedAt}:${entry.state.status}`;
			}
			case 'checkpoint': {
				return `k:${entry.updatedAt}:${entry.kind}:${entry.message ?? ''}`;
			}
			case 'notice': {
				return `n:${entry.updatedAt}:${entry.level}:${entry.message}`;
			}
			case 'agent_result': {
				return `a:${isExpanded}:${entry.updatedAt}:${entry.outcome}:${entry.output?.length ?? 0}`;
			}
		}
	}

	private renderHistoryEntry(entry: PublicHistoryEntry): HTMLElement {
		switch (entry.type) {
			case 'message':
				return this.renderMessageEntry(entry);
			case 'reasoning':
				return this.renderReasoningEntry(entry);
			case 'effect':
				return this.renderEffectEntry(entry);
			case 'callback':
				return this.renderSettledCallbackEntry(entry);
			case 'checkpoint': {
				const el = document.createElement('div');
				el.className = 'vibe-checkpoint';
				el.textContent = entry.message || `Checkpoint: ${entry.kind}`;
				return el;
			}
			case 'notice': {
				const el = document.createElement('div');
				el.className = `vibe-history-notice ${entry.level}`;
				el.textContent = entry.message;
				return el;
			}
			case 'agent_result': {
				const card = document.createElement('div');
				card.className = `vibe-card agent-result ${entry.outcome}`;
				const head = document.createElement('div');
				head.className = 'vibe-card-head';
				head.textContent = `Subagent ${entry.agentPath} (${entry.outcome})`;
				card.append(head);
				if (entry.output || entry.message) {
					const body = document.createElement('div');
					body.className = 'vibe-card-body md-root';
					body.append(
						renderMarkdown(entry.output ?? entry.message ?? '', (code) =>
							this.host.copyText(code)
						)
					);
					card.append(body);
				}
				return card;
			}
		}
	}

	private renderMessageEntry(entry: PublicMessageEntry): HTMLElement {
		const el = document.createElement('div');
		el.className = `vibe-msg ${entry.role}`;
		if (entry.outcome?.type === 'discarded') {
			el.classList.add('discarded');
		}

		const text = extractMessageText(entry);
		if (entry.role === 'user') {
			const bubble = document.createElement('div');
			bubble.className = 'vibe-user-bubble';
			bubble.textContent = text;
			el.append(bubble);
		} else {
			const body = document.createElement('div');
			body.className = 'vibe-assistant-body md-root';
			body.append(renderMarkdown(text, (code) => this.host.copyText(code)));
			el.append(body);
		}

		return el;
	}

	private renderReasoningEntry(entry: PublicReasoningEntry): HTMLElement {
		const expanded = this.expandedIds.has(entry.id);
		const card = document.createElement('div');
		card.className = 'vibe-disclosure reasoning';

		const toggle = document.createElement('button');
		toggle.type = 'button';
		toggle.className = 'vibe-disclosure-toggle';
		toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');

		const chevron = document.createElement('span');
		chevron.className = 'vibe-disclosure-chevron';
		chevron.textContent = expanded ? '▾' : '▸';

		const label = document.createElement('span');
		label.textContent =
			entry.generationStatus === 'in_progress' ? 'Thinking…' : 'Thought';

		toggle.append(chevron, label);
		toggle.addEventListener('click', () => {
			if (this.expandedIds.has(entry.id)) {
				this.expandedIds.delete(entry.id);
			} else {
				this.expandedIds.add(entry.id);
			}
			if (this.state) {
				this.renderStream(this.state);
			}
		});

		card.append(toggle);

		if (expanded && entry.text) {
			const body = document.createElement('div');
			body.className = 'vibe-reasoning-body';
			body.textContent = entry.text;
			card.append(body);
		}

		return card;
	}

	private renderEffectEntry(entry: PublicEffectEntry): HTMLElement {
		const expanded = this.expandedIds.has(entry.id);
		const card = document.createElement('div');
		card.className = `vibe-disclosure effect status-${entry.state.status}`;

		const toggle = document.createElement('button');
		toggle.type = 'button';
		toggle.className = 'vibe-disclosure-toggle';
		toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');

		const chevron = document.createElement('span');
		chevron.className = 'vibe-disclosure-chevron';
		chevron.textContent = expanded ? '▾' : '▸';

		const kindBadge = document.createElement('span');
		kindBadge.className = 'vibe-effect-kind';
		kindBadge.textContent = entry.detail.kind.replace(/_/g, ' ');

		const summary = document.createElement('span');
		summary.className = 'vibe-effect-summary';
		summary.textContent = entry.detail.display?.summary || entry.title || entry.detail.toolName;

		const statusBadge = document.createElement('span');
		statusBadge.className = `vibe-effect-status ${entry.state.status}`;
		const duration =
			'durationMs' in entry.state ? formatDurationMs(entry.state.durationMs) : '';
		statusBadge.textContent = duration
			? `${entry.state.status} · ${duration}`
			: entry.state.status;

		toggle.append(chevron, kindBadge, summary, statusBadge);
		toggle.addEventListener('click', () => {
			if (this.expandedIds.has(entry.id)) {
				this.expandedIds.delete(entry.id);
			} else {
				this.expandedIds.add(entry.id);
			}
			if (this.state) {
				this.renderStream(this.state);
			}
		});

		card.append(toggle);

		if (expanded) {
			const body = document.createElement('div');
			body.className = 'vibe-effect-body';

			const locations = entry.detail.locations ?? [];
			if (locations.length > 0) {
				const locRow = document.createElement('div');
				locRow.className = 'vibe-effect-locations';
				for (const loc of locations) {
					const chip = document.createElement('span');
					chip.className = 'vibe-location-chip';
					chip.textContent = loc.line ? `${loc.path}:${loc.line}` : loc.path;
					locRow.append(chip);
				}
				body.append(locRow);
			}

			const inputText = formatEffectInput(entry);
			if (inputText) {
				const inputLabel = document.createElement('div');
				inputLabel.className = 'vibe-effect-section-label';
				inputLabel.textContent = 'Input';
				const inputPre = document.createElement('pre');
				inputPre.className = 'vibe-effect-pre';
				inputPre.textContent = inputText;
				body.append(inputLabel, inputPre);
			}

			const diffs = entry.detail.diffs ?? [];
			for (const diff of diffs) {
				body.append(this.renderDiffBlock(diff));
			}

			const outputText =
				'outputText' in entry.state && entry.state.outputText
					? entry.state.outputText
					: 'display' in entry.state && entry.state.display?.message
						? entry.state.display.message
						: '';

			if (outputText) {
				const outLabel = document.createElement('div');
				outLabel.className = 'vibe-effect-section-label';
				outLabel.textContent = 'Output';
				const outPre = document.createElement('pre');
				outPre.className = 'vibe-effect-pre';
				outPre.textContent = outputText;
				body.append(outLabel, outPre);
			}

			if (entry.state.status === 'failed' && entry.state.error?.message) {
				const errPre = document.createElement('pre');
				errPre.className = 'vibe-effect-pre error';
				errPre.textContent = entry.state.error.message;
				body.append(errPre);
			} else if (
				(entry.state.status === 'cancelled' || entry.state.status === 'skipped') &&
				entry.state.reason
			) {
				const reasonEl = document.createElement('div');
				reasonEl.className = 'vibe-effect-reason';
				reasonEl.textContent = entry.state.reason;
				body.append(reasonEl);
			}

			card.append(body);
		}

		return card;
	}

	private renderDiffBlock(diff: EffectDiff): HTMLElement {
		const wrap = document.createElement('div');
		wrap.className = 'vibe-diff-block';

		const head = document.createElement('div');
		head.className = 'vibe-diff-head';
		head.textContent = diff.path;
		wrap.append(head);

		const code = document.createElement('pre');
		code.className = 'vibe-diff-pre';
		const lines = computeSimpleDiffLines(diff.oldText, diff.newText);
		for (const line of lines) {
			const span = document.createElement('span');
			span.className = `vibe-diff-line ${line.kind}`;
			const prefix = line.kind === 'add' ? '+ ' : line.kind === 'remove' ? '- ' : '  ';
			span.textContent = `${prefix}${line.text}\n`;
			code.append(span);
		}
		wrap.append(code);
		return wrap;
	}

	private renderSettledCallbackEntry(entry: PublicCallbackEntry): HTMLElement {
		const el = document.createElement('div');
		el.className = 'vibe-callback-settled';
		if (entry.state.status === 'answered') {
			const out = entry.state.output;
			let detail: string;
			if (out.type === 'approval') {
				detail = out.decision.type.replace(/_/g, ' ');
			} else if (out.type === 'elicitation') {
				detail = out.action;
			} else {
				detail = out.result.cancelled ? 'cancelled' : 'answered';
			}
			el.textContent = `${entry.title}: ${detail}`;
		} else {
			el.textContent = `${entry.title}: ${entry.state.status}`;
		}
		return el;
	}

	private renderCallbacks(state: HarnessUiState): void {
		const active = state.activeCallbacks;
		const sig = active.map((cb) => `${cb.callbackId}:${cb.state.status}`).join('|');

		if (active.length === 0) {
			if (!this.callbackTrayEl.hidden) {
				this.callbackTrayEl.hidden = true;
				this.callbackTrayEl.replaceChildren();
			}
			this.lastCallbackSignature = '';
			return;
		}

		// Avoid clobbering focused inputs inside the callback tray if the set of open callbacks hasn't changed.
		if (sig === this.lastCallbackSignature && !this.callbackTrayEl.hidden) {
			return;
		}
		this.lastCallbackSignature = sig;
		this.callbackTrayEl.hidden = false;
		this.callbackTrayEl.replaceChildren();

		for (const cb of active) {
			if (cb.detail.kind === 'approval') {
				this.callbackTrayEl.append(this.buildApprovalCard(cb, cb.detail));
			} else if (cb.detail.kind === 'user_input') {
				this.callbackTrayEl.append(this.buildQuestionCard(cb, cb.detail));
			} else if (cb.detail.kind === 'elicitation') {
				this.callbackTrayEl.append(this.buildElicitationCard(cb, cb.detail));
			}
		}
	}

	private buildApprovalCard(
		cb: PublicCallbackEntry,
		detail: ApprovalCallbackDetail
	): HTMLElement {
		const card = document.createElement('div');
		card.className = 'vibe-callback-card approval';

		const head = document.createElement('div');
		head.className = 'vibe-callback-head';
		const title = document.createElement('span');
		title.className = 'vibe-callback-title';
		title.textContent = `Approve ${detail.effect.toolName}`;
		head.append(title);

		if (detail.gate) {
			const gate = document.createElement('span');
			gate.className = 'vibe-callback-gate';
			gate.textContent = detail.gate;
			head.append(gate);
		} else if (detail.effect.kind) {
			const gate = document.createElement('span');
			gate.className = 'vibe-callback-gate';
			gate.textContent = detail.effect.kind.replace(/_/g, ' ');
			head.append(gate);
		}
		card.append(head);

		const summary = document.createElement('div');
		summary.className = 'vibe-callback-summary';
		summary.textContent = detail.effect.display?.summary || cb.title;
		card.append(summary);

		const locations = detail.effect.locations ?? [];
		if (locations.length > 0) {
			const locRow = document.createElement('div');
			locRow.className = 'vibe-effect-locations';
			for (const loc of locations) {
				const chip = document.createElement('span');
				chip.className = 'vibe-location-chip';
				chip.textContent = loc.line ? `${loc.path}:${loc.line}` : loc.path;
				locRow.append(chip);
			}
			card.append(locRow);
		}

		const diffs = detail.effect.diffs ?? [];
		if (diffs.length > 0) {
			card.append(this.renderDiffBlock(diffs[0]));
		}

		if (detail.reason) {
			const reason = document.createElement('div');
			reason.className = 'vibe-callback-reason';
			reason.textContent = detail.reason;
			card.append(reason);
		}

		if (detail.outsideDefaultScope) {
			const warn = document.createElement('div');
			warn.className = 'vibe-callback-warning';
			warn.textContent = detail.resolvedPath
				? `Outside workspace scope: ${detail.resolvedPath}`
				: 'Target is outside the default workspace scope.';
			card.append(warn);
		}

		const hasAcpPermissionOptions =
			Array.isArray(detail.permissionOptions) && detail.permissionOptions.length > 0;

		if (!hasAcpPermissionOptions) {
			const pathScopeChoices = detail.pathScopeChoices ?? [];
			if (pathScopeChoices.length > 0) {
				if (!this.approvalPathScope.has(cb.callbackId)) {
					this.approvalPathScope.set(cb.callbackId, pathScopeChoices[0]);
				}
				const scopeRow = document.createElement('label');
				scopeRow.className = 'vibe-callback-scope';
				const scopeLabel = document.createElement('span');
				scopeLabel.textContent = 'Scope:';
				const scopeSelect = document.createElement('select');
				scopeSelect.className = 'vibe-control-select';
				for (const scope of pathScopeChoices) {
					const opt = document.createElement('option');
					opt.value = scope;
					opt.textContent =
						scope === 'directory_recursive' ? 'This folder (recursive)' : 'This file only';
					opt.selected = this.approvalPathScope.get(cb.callbackId) === scope;
					scopeSelect.append(opt);
				}
				scopeSelect.addEventListener('change', () => {
					this.approvalPathScope.set(cb.callbackId, scopeSelect.value as PathGrantScope);
				});
				scopeRow.append(scopeLabel, scopeSelect);
				card.append(scopeRow);
			}

			const feedbackInput = document.createElement('input');
			feedbackInput.type = 'text';
			feedbackInput.className = 'vibe-callback-input';
			feedbackInput.placeholder = 'Optional note / feedback…';
			feedbackInput.value = this.approvalFeedback.get(cb.callbackId) ?? '';
			feedbackInput.addEventListener('input', () => {
				this.approvalFeedback.set(cb.callbackId, feedbackInput.value);
			});
			card.append(feedbackInput);
		}

		const actions = document.createElement('div');
		actions.className = 'vibe-callback-actions';

		if (hasAcpPermissionOptions && detail.permissionOptions) {
			for (const opt of detail.permissionOptions as PermissionOptionChoice[]) {
				const btn = document.createElement('button');
				btn.type = 'button';
				btn.className = `vibe-btn ${permissionOptionStyle(opt.kind)} small`;
				btn.textContent = opt.name;
				btn.addEventListener('click', () => {
					this.host.sendAction({
						type: 'answerApproval',
						callbackId: cb.callbackId,
						decisionType: permissionOptionDecisionType(opt.kind),
						optionId: opt.optionId,
					});
				});
				actions.append(btn);
			}
		} else {
			const choices: ApprovalDecisionType[] =
				detail.choices.length > 0 ? detail.choices : ['approve', 'deny'];

			for (const choice of choices) {
				const meta = APPROVAL_CHOICE_LABEL[choice] ?? { label: choice, style: 'secondary' };
				const btn = document.createElement('button');
				btn.type = 'button';
				btn.className = `vibe-btn ${meta.style} small`;
				btn.textContent = meta.label;
				btn.addEventListener('click', () => {
					const fb = this.approvalFeedback.get(cb.callbackId)?.trim() || null;
					const pathScope = this.approvalPathScope.get(cb.callbackId) ?? null;
					this.approvalFeedback.delete(cb.callbackId);
					this.approvalPathScope.delete(cb.callbackId);
					this.host.sendAction({
						type: 'answerApproval',
						callbackId: cb.callbackId,
						decisionType: choice,
						pathScope,
						allowOutsideDefaultScope: Boolean(detail.outsideDefaultScope),
						feedback: fb,
					});
				});
				actions.append(btn);
			}
		}

		card.append(actions);
		return card;
	}

	private buildElicitationCard(
		cb: PublicCallbackEntry,
		detail: ElicitationCallbackDetail
	): HTMLElement {
		const form = document.createElement('form');
		form.className = 'vibe-callback-card elicitation';

		let draft = this.elicitationDrafts.get(cb.callbackId);
		if (!draft) {
			draft = new Map<string, unknown>();
			for (const field of detail.fields) {
				if (field.defaultValue !== undefined) {
					draft.set(field.name, field.defaultValue);
				} else if (field.fieldType === 'boolean') {
					draft.set(field.name, false);
				} else if (field.fieldType === 'multi_enum') {
					draft.set(field.name, []);
				} else if (field.fieldType === 'enum' && field.options && field.options.length > 0) {
					draft.set(field.name, field.options[0].value);
				} else {
					draft.set(field.name, '');
				}
			}
			this.elicitationDrafts.set(cb.callbackId, draft);
		}

		const title = document.createElement('div');
		title.className = 'vibe-question-title';
		title.textContent = detail.message;
		form.append(title);

		detail.fields.forEach((field, idx) => {
			form.append(this.buildElicitationField(cb.callbackId, field, idx, draft));
		});

		const actions = document.createElement('div');
		actions.className = 'vibe-callback-actions';

		const submitBtn = document.createElement('button');
		submitBtn.type = 'submit';
		submitBtn.className = 'vibe-btn primary small';
		submitBtn.textContent = 'Submit';

		const declineBtn = document.createElement('button');
		declineBtn.type = 'button';
		declineBtn.className = 'vibe-btn secondary small';
		declineBtn.textContent = 'Decline';
		declineBtn.addEventListener('click', () => {
			this.elicitationDrafts.delete(cb.callbackId);
			this.host.sendAction({
				type: 'answerElicitation',
				callbackId: cb.callbackId,
				action: 'decline',
			});
		});

		const cancelBtn = document.createElement('button');
		cancelBtn.type = 'button';
		cancelBtn.className = 'vibe-btn secondary small';
		cancelBtn.textContent = 'Cancel';
		cancelBtn.addEventListener('click', () => {
			this.elicitationDrafts.delete(cb.callbackId);
			this.host.sendAction({
				type: 'answerElicitation',
				callbackId: cb.callbackId,
				action: 'cancel',
			});
		});

		form.addEventListener('submit', (event) => {
			event.preventDefault();
			const content: Record<string, unknown> = {};
			for (const field of detail.fields) {
				const rawVal = draft.get(field.name);
				if (field.fieldType === 'number' || field.fieldType === 'integer') {
					const num = typeof rawVal === 'number' ? rawVal : Number(rawVal);
					if (!Number.isNaN(num)) {
						content[field.name] = field.fieldType === 'integer' ? Math.trunc(num) : num;
					}
				} else if (field.fieldType === 'boolean') {
					content[field.name] = Boolean(rawVal);
				} else if (field.fieldType === 'multi_enum') {
					content[field.name] = Array.isArray(rawVal) ? [...rawVal] : [];
				} else {
					const strVal = typeof rawVal === 'string' ? rawVal : String(rawVal ?? '');
					if (strVal.length > 0 || field.required) {
						content[field.name] = strVal;
					}
				}
			}
			this.elicitationDrafts.delete(cb.callbackId);
			this.host.sendAction({
				type: 'answerElicitation',
				callbackId: cb.callbackId,
				action: 'accept',
				content,
			});
		});

		actions.append(submitBtn, declineBtn, cancelBtn);
		form.append(actions);
		return form;
	}

	private buildElicitationField(
		callbackId: string,
		field: ElicitationFormField,
		index: number,
		draft: Map<string, unknown>
	): HTMLElement {
		const fieldId = `elicit-${callbackId}-${index}`;

		if (field.fieldType === 'boolean') {
			const wrap = document.createElement('div');
			wrap.className = 'vibe-elicit-field checkbox';

			const input = document.createElement('input');
			input.type = 'checkbox';
			input.id = fieldId;
			input.name = field.name;
			input.checked = Boolean(draft.get(field.name));
			input.addEventListener('change', () => {
				draft.set(field.name, input.checked);
			});

			const label = document.createElement('label');
			label.htmlFor = fieldId;
			label.className = 'vibe-elicit-label';
			label.textContent = field.title;

			wrap.append(input, label);
			if (field.description) {
				const desc = document.createElement('div');
				desc.className = 'vibe-question-context';
				desc.textContent = field.description;
				wrap.append(desc);
			}
			return wrap;
		}

		if (field.fieldType === 'multi_enum' && field.options && field.options.length > 0) {
			const fieldset = document.createElement('fieldset');
			fieldset.className = 'vibe-elicit-fieldset';
			const legend = document.createElement('legend');
			legend.className = 'vibe-elicit-label';
			legend.textContent = field.required ? `${field.title} *` : field.title;
			fieldset.append(legend);

			if (field.description) {
				const desc = document.createElement('div');
				desc.className = 'vibe-question-context';
				desc.textContent = field.description;
				fieldset.append(desc);
			}

			const currentArr = Array.isArray(draft.get(field.name))
				? (draft.get(field.name) as string[])
				: [];
			const selectedSet = new Set<string>(currentArr);

			const optionsWrap = document.createElement('div');
			optionsWrap.className = 'vibe-question-options';
			field.options.forEach((opt, optIdx) => {
				const optId = `${fieldId}-opt-${optIdx}`;
				const row = document.createElement('div');
				row.className = 'vibe-question-option';

				const check = document.createElement('input');
				check.type = 'checkbox';
				check.id = optId;
				check.name = field.name;
				check.value = opt.value;
				check.checked = selectedSet.has(opt.value);
				check.addEventListener('change', () => {
					if (check.checked) {
						selectedSet.add(opt.value);
					} else {
						selectedSet.delete(opt.value);
					}
					draft.set(field.name, [...selectedSet]);
				});

				const optLabel = document.createElement('label');
				optLabel.htmlFor = optId;
				optLabel.textContent = opt.label;
				row.append(check, optLabel);
				optionsWrap.append(row);
			});

			fieldset.append(optionsWrap);
			return fieldset;
		}

		if (field.fieldType === 'enum' && field.options && field.options.length > 0) {
			if (field.options.length <= 5) {
				const fieldset = document.createElement('fieldset');
				fieldset.className = 'vibe-elicit-fieldset';
				const legend = document.createElement('legend');
				legend.className = 'vibe-elicit-label';
				legend.textContent = field.required ? `${field.title} *` : field.title;
				fieldset.append(legend);

				if (field.description) {
					const desc = document.createElement('div');
					desc.className = 'vibe-question-context';
					desc.textContent = field.description;
					fieldset.append(desc);
				}

				const currentVal = String(draft.get(field.name) ?? field.options[0].value);
				const optionsWrap = document.createElement('div');
				optionsWrap.className = 'vibe-question-options';
				field.options.forEach((opt, optIdx) => {
					const optId = `${fieldId}-opt-${optIdx}`;
					const row = document.createElement('div');
					row.className = 'vibe-question-option';

					const radio = document.createElement('input');
					radio.type = 'radio';
					radio.id = optId;
					radio.name = `${callbackId}-${field.name}`;
					radio.value = opt.value;
					radio.checked = opt.value === currentVal;
					if (field.required) {
						radio.required = true;
					}
					radio.addEventListener('change', () => {
						if (radio.checked) {
							draft.set(field.name, opt.value);
						}
					});

					const optLabel = document.createElement('label');
					optLabel.htmlFor = optId;
					optLabel.textContent = opt.label;
					row.append(radio, optLabel);
					optionsWrap.append(row);
				});
				fieldset.append(optionsWrap);
				return fieldset;
			}

			const wrap = document.createElement('div');
			wrap.className = 'vibe-elicit-field';
			const label = document.createElement('label');
			label.htmlFor = fieldId;
			label.className = 'vibe-elicit-label';
			label.textContent = field.required ? `${field.title} *` : field.title;
			wrap.append(label);

			const select = document.createElement('select');
			select.id = fieldId;
			select.name = field.name;
			select.className = 'vibe-control-select';
			if (field.required) {
				select.required = true;
			}
			const currentVal = String(draft.get(field.name) ?? '');
			for (const opt of field.options) {
				const optionEl = document.createElement('option');
				optionEl.value = opt.value;
				optionEl.textContent = opt.label;
				optionEl.selected = opt.value === currentVal;
				select.append(optionEl);
			}
			select.addEventListener('change', () => {
				draft.set(field.name, select.value);
			});
			wrap.append(select);
			return wrap;
		}

		const wrap = document.createElement('div');
		wrap.className = 'vibe-elicit-field';

		const label = document.createElement('label');
		label.htmlFor = fieldId;
		label.className = 'vibe-elicit-label';
		label.textContent = field.required ? `${field.title} *` : field.title;
		wrap.append(label);

		let descId: string | undefined;
		if (field.description) {
			descId = `${fieldId}-desc`;
			const desc = document.createElement('div');
			desc.id = descId;
			desc.className = 'vibe-question-context';
			desc.textContent = field.description;
			wrap.append(desc);
		}

		const input = document.createElement('input');
		input.id = fieldId;
		input.name = field.name;
		input.className = 'vibe-callback-input';
		if (field.fieldType === 'number' || field.fieldType === 'integer') {
			input.type = 'number';
			input.step = field.fieldType === 'integer' ? '1' : 'any';
			if (field.minimum !== undefined) {
				input.min = String(field.minimum);
			}
			if (field.maximum !== undefined) {
				input.max = String(field.maximum);
			}
		} else if (field.format === 'email') {
			input.type = 'email';
		} else if (field.format === 'uri') {
			input.type = 'url';
		} else if (field.format === 'date') {
			input.type = 'date';
		} else {
			input.type = 'text';
		}
		if (field.required) {
			input.required = true;
		}
		if (field.minLength !== undefined) {
			input.minLength = field.minLength;
		}
		if (field.maxLength !== undefined) {
			input.maxLength = field.maxLength;
		}
		if (descId) {
			input.setAttribute('aria-describedby', descId);
		}
		input.value = String(draft.get(field.name) ?? '');
		input.addEventListener('input', () => {
			draft.set(field.name, input.value);
		});
		wrap.append(input);
		return wrap;
	}

	private buildQuestionCard(
		cb: PublicCallbackEntry,
		detail: UserInputCallbackDetail
	): HTMLElement {
		const card = document.createElement('div');
		card.className = 'vibe-callback-card question';

		let perQuestionDrafts = this.questionDrafts.get(cb.callbackId);
		if (!perQuestionDrafts) {
			perQuestionDrafts = new Map<number, QuestionDraft>();
			this.questionDrafts.set(cb.callbackId, perQuestionDrafts);
		}

		const questions = detail.request.questions;
		questions.forEach((q, qIdx) => {
			let draft = perQuestionDrafts.get(qIdx);
			if (!draft) {
				const recommended = q.options.find((opt) => opt.recommended);
				draft = {
					selected: new Set<string>(recommended ? [recommended.label] : []),
					useOther: false,
					otherText: '',
				};
				perQuestionDrafts.set(qIdx, draft);
			}

			const qBlock = document.createElement('div');
			qBlock.className = 'vibe-question-block';

			if (q.header) {
				const chip = document.createElement('span');
				chip.className = 'vibe-question-chip';
				chip.textContent = q.header;
				qBlock.append(chip);
			}

			const qTitle = document.createElement('div');
			qTitle.className = 'vibe-question-title';
			qTitle.textContent = q.question;
			qBlock.append(qTitle);

			if (q.context) {
				const qCtx = document.createElement('div');
				qCtx.className = 'vibe-question-context';
				qCtx.textContent = q.context;
				qBlock.append(qCtx);
			}

			const optionsList = document.createElement('div');
			optionsList.className = 'vibe-question-options';
			const groupName = `vibe-q-${cb.callbackId}-${qIdx}`;

			for (const opt of q.options) {
				const label = document.createElement('label');
				label.className = 'vibe-question-option';

				const input = document.createElement('input');
				input.type = q.multiSelect ? 'checkbox' : 'radio';
				input.name = groupName;
				input.value = opt.label;
				input.checked = draft.selected.has(opt.label);
				input.addEventListener('change', () => {
					if (q.multiSelect) {
						if (input.checked) {
							draft.selected.add(opt.label);
						} else {
							draft.selected.delete(opt.label);
						}
					} else {
						draft.selected.clear();
						draft.selected.add(opt.label);
						draft.useOther = false;
					}
				});

				const textWrap = document.createElement('span');
				textWrap.className = 'vibe-question-option-text';

				const mainLine = document.createElement('span');
				mainLine.className = 'vibe-question-option-label';
				mainLine.textContent = opt.label;
				if (opt.recommended) {
					const badge = document.createElement('span');
					badge.className = 'vibe-recommended-badge';
					badge.textContent = 'Recommended';
					mainLine.append(' ', badge);
				}
				textWrap.append(mainLine);

				if (opt.description) {
					const desc = document.createElement('span');
					desc.className = 'vibe-question-option-desc';
					desc.textContent = opt.description;
					textWrap.append(desc);
				}

				label.append(input, textWrap);
				optionsList.append(label);
			}

			if (!q.hideOther) {
				const otherWrap = document.createElement('div');
				otherWrap.className = 'vibe-question-other';

				const otherLabel = document.createElement('label');
				otherLabel.className = 'vibe-question-option';
				const otherCheck = document.createElement('input');
				otherCheck.type = q.multiSelect ? 'checkbox' : 'radio';
				otherCheck.name = groupName;
				otherCheck.checked = draft.useOther;
				otherCheck.addEventListener('change', () => {
					if (!q.multiSelect) {
						draft.selected.clear();
					}
					draft.useOther = otherCheck.checked;
				});
				const otherSpan = document.createElement('span');
				otherSpan.textContent = 'Other:';
				otherLabel.append(otherCheck, otherSpan);

				const otherInput = document.createElement('input');
				otherInput.type = 'text';
				otherInput.className = 'vibe-callback-input';
				otherInput.placeholder = 'Type a custom answer…';
				otherInput.value = draft.otherText;
				otherInput.addEventListener('input', () => {
					draft.otherText = otherInput.value;
					if (otherInput.value.trim().length > 0) {
						draft.useOther = true;
						otherCheck.checked = true;
						if (!q.multiSelect) {
							draft.selected.clear();
						}
					}
				});

				otherWrap.append(otherLabel, otherInput);
				optionsList.append(otherWrap);
			}

			qBlock.append(optionsList);
			card.append(qBlock);
		});

		if (detail.request.footerNote) {
			const note = document.createElement('div');
			note.className = 'vibe-question-footer-note';
			note.textContent = detail.request.footerNote;
			card.append(note);
		}

		const actions = document.createElement('div');
		actions.className = 'vibe-callback-actions';

		const submitBtn = document.createElement('button');
		submitBtn.type = 'button';
		submitBtn.className = 'vibe-btn primary small';
		submitBtn.textContent = 'Submit';
		submitBtn.addEventListener('click', () => {
			const answers: UserAnswer[] = questions.map((q, qIdx) => {
				const draft = perQuestionDrafts.get(qIdx);
				const chosen = draft ? [...draft.selected] : [];
				const custom = draft?.useOther ? draft.otherText.trim() : '';
				if (custom.length > 0) {
					chosen.push(custom);
				}
				return {
					question: q.question,
					answer: chosen.join(', '),
					isOther: Boolean(draft?.useOther && custom.length > 0 && draft.selected.size === 0),
				};
			});
			this.questionDrafts.delete(cb.callbackId);
			this.host.sendAction({
				type: 'answerQuestion',
				callbackId: cb.callbackId,
				answers,
				cancelled: false,
			});
		});

		const cancelBtn = document.createElement('button');
		cancelBtn.type = 'button';
		cancelBtn.className = 'vibe-btn secondary small';
		cancelBtn.textContent = 'Cancel';
		cancelBtn.addEventListener('click', () => {
			this.questionDrafts.delete(cb.callbackId);
			this.host.sendAction({
				type: 'answerQuestion',
				callbackId: cb.callbackId,
				answers: [],
				cancelled: true,
			});
		});

		actions.append(submitBtn, cancelBtn);
		card.append(actions);
		return card;
	}

	private renderFooter(state: HarnessUiState): void {
		const displayName = this.getDisplayName(state);
		const ready = state.status === 'ready';
		const canSteer = state.capabilities?.supportsSteer !== false;
		const canSend = ready && (!state.isRunning || canSteer);
		this.composerInput.disabled = !canSend;
		this.composerInput.placeholder = state.isRunning
			? canSteer
				? 'Steer running turn…'
				: 'Wait for current turn to finish (or click Stop)…'
			: state.composerPlaceholder || `Ask ${displayName}… (type / for commands)`;

		this.primaryActionBtn.disabled = !canSend;
		this.primaryActionBtn.textContent = state.isRunning && canSteer ? 'Steer' : 'Send';
		this.stopBtn.hidden = !state.isRunning;
		this.retryBtn.hidden = !ready || state.isRunning || !state.canRetry;

		// Models dropdown
		this.syncSelectOptions(
			this.modelSelect,
			state.models.map((m) => ({
				value: m.alias,
				label: m.displayName || m.alias,
			})),
			state.activeModel?.alias
		);
		this.modelSelect.hidden = state.models.length === 0;
		this.modelSelect.disabled = !ready || state.models.length === 0;

		// Thinking / effort dropdown
		const thinkingLevels = state.activeModel?.thinkingLevels ?? [];
		this.syncSelectOptions(
			this.effortSelect,
			thinkingLevels.map((lvl) => ({
				value: lvl,
				label: `Effort: ${lvl}`,
			})),
			state.activeModel?.thinking
		);
		this.effortSelect.hidden = thinkingLevels.length === 0;
		this.effortSelect.disabled = !ready || thinkingLevels.length === 0;

		// Mode / approval policy dropdown
		const modeLabel =
			state.modeLabel ||
			(state.harnessId === 'antigravity'
				? 'Execution mode (Shift+Tab to cycle)'
				: 'Approval policy');
		this.policySelect.setAttribute('aria-label', modeLabel);
		this.policySelect.title = modeLabel;
		this.syncSelectOptions(
			this.policySelect,
			state.approvalPolicies.map((p) => ({
				value: p.name,
				label: p.displayName || p.name,
			})),
			state.activeApprovalPolicy?.name
		);
		this.policySelect.hidden = state.approvalPolicies.length === 0;
		this.policySelect.disabled = !ready || state.approvalPolicies.length === 0;
		const safety = state.activeApprovalPolicy?.safety ?? 'neutral';
		this.policySelect.dataset.safety = safety;

		// Agent dropdown (only shown when multiple top-level agents exist)
		const topLevelAgents = state.agents.filter((a) => a.agentType === 'agent');
		if (topLevelAgents.length > 1) {
			this.agentSelect.hidden = false;
			this.syncSelectOptions(
				this.agentSelect,
				topLevelAgents.map((a) => ({
					value: a.name,
					label: `Agent: ${a.displayName || a.name}`,
				})),
				state.activeAgent?.name
			);
			this.agentSelect.disabled = !ready;
		} else {
			this.agentSelect.hidden = true;
		}

		// Extra ACP config options (e.g., speed, boolean flags, context size)
		this.renderExtraConfigOptions(state.configOptions ?? [], ready);
	}

	private renderExtraConfigOptions(
		options: readonly HarnessConfigOption[],
		ready: boolean
	): void {
		if (options.length === 0) {
			if (!this.extraControlsEl.hidden) {
				this.extraControlsEl.hidden = true;
				this.extraControlsEl.replaceChildren();
			}
			this.lastExtraControlsSignature = '';
			return;
		}

		const sig = `${ready ? '1' : '0'}:${JSON.stringify(options)}`;
		if (sig === this.lastExtraControlsSignature && !this.extraControlsEl.hidden) {
			return;
		}
		this.lastExtraControlsSignature = sig;
		this.extraControlsEl.hidden = false;
		this.extraControlsEl.replaceChildren();

		for (const opt of options) {
			if (opt.type === 'select') {
				const select = this.makeControlSelect(opt.name);
				if (opt.description) {
					select.title = `${opt.name}: ${opt.description}`;
				}
				this.syncSelectOptions(
					select,
					opt.options.map((choice) => ({
						value: choice.value,
						label: `${opt.name}: ${choice.name}`,
					})),
					opt.currentValue
				);
				select.disabled = !ready;
				select.addEventListener('change', () => {
					this.host.sendAction({
						type: 'setConfigOption',
						configId: opt.id,
						value: select.value,
					});
				});
				this.extraControlsEl.append(select);
			} else if (opt.type === 'boolean') {
				const toggleId = `omvs-cfg-${opt.id}`;
				const label = document.createElement('label');
				label.htmlFor = toggleId;
				label.className = 'vibe-config-toggle';
				if (opt.description) {
					label.title = opt.description;
				}

				const checkbox = document.createElement('input');
				checkbox.type = 'checkbox';
				checkbox.id = toggleId;
				checkbox.checked = opt.currentValue;
				checkbox.disabled = !ready;
				checkbox.addEventListener('change', () => {
					this.host.sendAction({
						type: 'setConfigOption',
						configId: opt.id,
						value: checkbox.checked,
					});
				});

				const text = document.createElement('span');
				text.textContent = opt.name;
				label.append(checkbox, text);
				this.extraControlsEl.append(label);
			}
		}
	}

	private syncSelectOptions(
		select: HTMLSelectElement,
		items: ReadonlyArray<{ value: string; label: string }>,
		selectedValue: string | undefined
	): void {
		const existingKey = Array.from(select.options)
			.map((o) => `${o.value}=${o.textContent ?? ''}`)
			.join('\0');
		const nextKey = items.map((i) => `${i.value}=${i.label}`).join('\0');

		if (existingKey !== nextKey) {
			select.replaceChildren();
			for (const item of items) {
				const opt = document.createElement('option');
				opt.value = item.value;
				opt.textContent = item.label;
				select.append(opt);
			}
		}

		if (selectedValue !== undefined && select.value !== selectedValue) {
			select.value = selectedValue;
		}
	}

	private getAllSlashSuggestions(): SlashSuggestion[] {
		const merged = new Map<string, SlashSuggestion>();
		const builtins: readonly SlashSuggestion[] = this.state?.builtinCommands
			? this.state.builtinCommands.map((c) => ({
					command: c.name.startsWith('/') ? c.name : `/${c.name}`,
					description: c.description,
					inputHint: c.inputHint ?? undefined,
				}))
			: DEFAULT_VIBE_SLASH_COMMANDS;

		for (const item of builtins) {
			merged.set(item.command, item);
		}
		for (const cmd of this.state?.commands ?? []) {
			const name = cmd.name.startsWith('/') ? cmd.name : `/${cmd.name}`;
			if (!merged.has(name)) {
				merged.set(name, {
					command: name,
					description: cmd.description,
					inputHint: cmd.inputHint ?? undefined,
				});
			}
		}
		for (const skill of this.state?.skills ?? []) {
			if (skill.userInvocable !== false && skill.enabled !== false) {
				const name = `/${skill.name}`;
				if (!merged.has(name)) {
					merged.set(name, { command: name, description: skill.description });
				}
			}
		}
		return [...merged.values()];
	}

	private updateSlashMenu(): void {
		const raw = this.composerInput.value;
		if (!raw.startsWith('/') || raw.includes('\n') || raw.includes(' ')) {
			this.closeSlashMenu();
			return;
		}

		const query = raw.toLowerCase();
		this.slashSuggestions = this.getAllSlashSuggestions()
			.filter((item) => item.command.toLowerCase().startsWith(query))
			.slice(0, 8);

		if (this.slashSuggestions.length === 0) {
			this.closeSlashMenu();
			return;
		}

		this.slashActiveIndex = Math.min(this.slashActiveIndex, this.slashSuggestions.length - 1);
		this.slashMenuEl.hidden = false;
		this.renderSlashMenu();
	}

	private renderSlashMenu(): void {
		this.slashMenuEl.replaceChildren();
		this.slashSuggestions.forEach((item, idx) => {
			const btn = document.createElement('button');
			btn.type = 'button';
			btn.className = 'vibe-slash-item';
			if (idx === this.slashActiveIndex) {
				btn.classList.add('active');
			}

			const nameEl = document.createElement('span');
			nameEl.className = 'vibe-slash-name';
			nameEl.textContent = item.inputHint
				? `${item.command} ${item.inputHint}`
				: item.command;

			const descEl = document.createElement('span');
			descEl.className = 'vibe-slash-desc';
			descEl.textContent = item.description;

			btn.append(nameEl, descEl);
			btn.addEventListener('mouseenter', () => {
				this.slashActiveIndex = idx;
				this.renderSlashMenu();
			});
			btn.addEventListener('mousedown', (event) => {
				event.preventDefault();
				this.applySlashSuggestion(item.command);
			});
			this.slashMenuEl.append(btn);
		});
	}

	private applySlashSuggestion(command: string): void {
		this.composerInput.value = `${command} `;
		this.closeSlashMenu();
		this.resizeComposer();
		this.composerInput.focus();
	}

	private closeSlashMenu(): void {
		this.slashSuggestions = [];
		this.slashActiveIndex = 0;
		this.slashMenuEl.hidden = true;
	}

	private handleComposerKeyDown(event: KeyboardEvent): void {
		if (
			event.key === 'Tab' &&
			event.shiftKey &&
			!event.ctrlKey &&
			!event.metaKey &&
			!event.altKey &&
			this.state?.status === 'ready' &&
			this.state?.capabilities?.canCycleMode
		) {
			event.preventDefault();
			this.host.sendAction({ type: 'cycleMode' });
			return;
		}

		if (!this.slashMenuEl.hidden && this.slashSuggestions.length > 0) {
			if (event.key === 'ArrowDown') {
				event.preventDefault();
				this.slashActiveIndex = (this.slashActiveIndex + 1) % this.slashSuggestions.length;
				this.renderSlashMenu();
				return;
			}
			if (event.key === 'ArrowUp') {
				event.preventDefault();
				this.slashActiveIndex =
					(this.slashActiveIndex - 1 + this.slashSuggestions.length) %
					this.slashSuggestions.length;
				this.renderSlashMenu();
				return;
			}
			if (event.key === 'Tab') {
				event.preventDefault();
				this.applySlashSuggestion(this.slashSuggestions[this.slashActiveIndex].command);
				return;
			}
			if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
				event.preventDefault();
				const selected = this.slashSuggestions[this.slashActiveIndex];
				if (selected && this.composerInput.value.trim() !== selected.command) {
					this.applySlashSuggestion(selected.command);
					return;
				}
				this.closeSlashMenu();
				this.submitComposer();
				return;
			}
			if (event.key === 'Escape') {
				event.preventDefault();
				this.closeSlashMenu();
				return;
			}
		}

		if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
			event.preventDefault();
			this.submitComposer();
		}
	}

	private submitComposer(): void {
		const text = this.composerInput.value.trim();
		if (
			!text ||
			this.state?.status !== 'ready' ||
			(this.state.isRunning && this.state.capabilities?.supportsSteer === false)
		) {
			return;
		}
		this.composerInput.value = '';
		this.closeSlashMenu();
		this.resizeComposer();
		this.autoScrollPinned = true;
		this.host.sendAction({ type: 'sendPrompt', text });
	}

	private resizeComposer(): void {
		this.composerInput.style.height = 'auto';
		const nextHeight = Math.min(140, Math.max(30, this.composerInput.scrollHeight));
		this.composerInput.style.height = `${nextHeight}px`;
	}

	private scrollToBottom(): void {
		this.streamEl.scrollTop = this.streamEl.scrollHeight;
	}
}
