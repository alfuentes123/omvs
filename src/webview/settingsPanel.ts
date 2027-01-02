import type { ExtensionSettingsState, HarnessId } from '../protocol';

export interface SettingsPanelHost {
	onClose(): void;
	onToggleShowEmptyTerminal(show: boolean): void;
	onToggleHarness(harnessId: HarnessId, enabled: boolean): void;
	onAddLaunchOption(name: string, command: string): void;
	onRemoveLaunchOption(index: number): void;
	onToggleEnableHarnessGui(enabled: boolean): void;
	onOpenVsCodeSettings(): void;
}

export class SettingsPanel {
	private readonly root: HTMLDivElement;
	private readonly emptyTerminalCheckbox: HTMLInputElement;
	private readonly supportedListEl: HTMLDivElement;
	private readonly customListEl: HTMLDivElement;
	private readonly nameInput: HTMLInputElement;
	private readonly commandInput: HTMLInputElement;
	private readonly formErrorEl: HTMLDivElement;
	private readonly autoGuiCheckbox: HTMLInputElement;

	constructor(
		private readonly container: HTMLElement,
		private readonly host: SettingsPanelHost
	) {
		this.root = document.createElement('div');
		this.root.className = 'settings-panel';

		// Header
		const header = document.createElement('div');
		header.className = 'settings-header';

		const title = document.createElement('span');
		title.className = 'settings-title';
		title.textContent = 'OMVS Settings';

		const closeBtn = document.createElement('button');
		closeBtn.type = 'button';
		closeBtn.className = 'vibe-btn secondary small';
		closeBtn.textContent = 'Done';
		closeBtn.addEventListener('click', () => {
			this.host.onClose();
		});

		header.append(title, closeBtn);

		// Scrollable body
		const body = document.createElement('div');
		body.className = 'settings-body';

		// Section 1: Launch Options
		const launchSection = document.createElement('section');
		launchSection.className = 'settings-section';

		const launchTitle = document.createElement('h2');
		launchTitle.className = 'settings-section-title';
		launchTitle.textContent = 'Launch Options';

		const launchDesc = document.createElement('p');
		launchDesc.className = 'settings-section-desc';
		launchDesc.textContent =
			'Choose which supported CLIs appear in the launch menu.';

		const emptyTerminalRow = document.createElement('label');
		emptyTerminalRow.className = 'settings-row interactive';

		const emptyTerminalInfo = document.createElement('div');
		emptyTerminalInfo.className = 'settings-row-info';
		const emptyTerminalTitle = document.createElement('div');
		emptyTerminalTitle.className = 'settings-row-title';
		emptyTerminalTitle.textContent = 'Empty terminal';
		const emptyTerminalSub = document.createElement('div');
		emptyTerminalSub.className = 'settings-row-sub';
		emptyTerminalSub.textContent = 'Show default shell option in launch menus.';
		emptyTerminalInfo.append(emptyTerminalTitle, emptyTerminalSub);

		const emptyTerminalSwitch = document.createElement('span');
		emptyTerminalSwitch.className = 'settings-switch';
		this.emptyTerminalCheckbox = document.createElement('input');
		this.emptyTerminalCheckbox.type = 'checkbox';
		this.emptyTerminalCheckbox.checked = true;
		this.emptyTerminalCheckbox.setAttribute(
			'aria-label',
			'Show Empty terminal in launch options'
		);
		this.emptyTerminalCheckbox.addEventListener('change', () => {
			this.host.onToggleShowEmptyTerminal(this.emptyTerminalCheckbox.checked);
		});
		const emptyTerminalSlider = document.createElement('span');
		emptyTerminalSlider.className = 'settings-switch-slider';
		emptyTerminalSwitch.append(this.emptyTerminalCheckbox, emptyTerminalSlider);
		emptyTerminalRow.append(emptyTerminalInfo, emptyTerminalSwitch);

		const supportedSub = document.createElement('div');
		supportedSub.className = 'settings-subtitle';
		supportedSub.textContent = 'Supported CLIs';

		this.supportedListEl = document.createElement('div');
		this.supportedListEl.className = 'settings-list';

		const customSub = document.createElement('div');
		customSub.className = 'settings-subtitle';
		customSub.textContent = 'Custom CLIs';

		this.customListEl = document.createElement('div');
		this.customListEl.className = 'settings-list';

		// Inline Add New CLI form
		const addForm = document.createElement('form');
		addForm.className = 'settings-add-form';
		addForm.noValidate = true;

		const addTitle = document.createElement('div');
		addTitle.className = 'settings-add-title';
		addTitle.textContent = 'Add a CLI';

		const nameField = document.createElement('label');
		nameField.className = 'settings-field';
		const nameLabel = document.createElement('span');
		nameLabel.className = 'settings-field-label';
		nameLabel.textContent = 'Name';
		this.nameInput = document.createElement('input');
		this.nameInput.type = 'text';
		this.nameInput.className = 'settings-input';
		this.nameInput.placeholder = 'e.g. Claude Code';
		this.nameInput.autocomplete = 'off';
		nameField.append(nameLabel, this.nameInput);

		const cmdField = document.createElement('label');
		cmdField.className = 'settings-field';
		const cmdLabel = document.createElement('span');
		cmdLabel.className = 'settings-field-label';
		cmdLabel.textContent = 'Command';
		this.commandInput = document.createElement('input');
		this.commandInput.type = 'text';
		this.commandInput.className = 'settings-input mono';
		this.commandInput.placeholder = 'e.g. claude';
		this.commandInput.autocomplete = 'off';
		cmdField.append(cmdLabel, this.commandInput);

		this.formErrorEl = document.createElement('div');
		this.formErrorEl.className = 'settings-form-error';
		this.formErrorEl.hidden = true;

		const formActions = document.createElement('div');
		formActions.className = 'settings-add-actions';
		const addBtn = document.createElement('button');
		addBtn.type = 'submit';
		addBtn.className = 'vibe-btn primary small';
		addBtn.textContent = 'Add CLI';
		formActions.append(addBtn);

		const clearError = () => {
			this.formErrorEl.hidden = true;
		};
		this.nameInput.addEventListener('input', clearError);
		this.commandInput.addEventListener('input', clearError);

		addForm.addEventListener('submit', (event) => {
			event.preventDefault();
			const name = this.nameInput.value.trim();
			const command = this.commandInput.value.trim();
			if (!name || !command) {
				this.formErrorEl.textContent = 'Enter both a name and a command.';
				this.formErrorEl.hidden = false;
				if (!name) {
					this.nameInput.focus();
				} else {
					this.commandInput.focus();
				}
				return;
			}
			this.formErrorEl.hidden = true;
			this.nameInput.value = '';
			this.commandInput.value = '';
			this.host.onAddLaunchOption(name, command);
			this.nameInput.focus();
		});

		addForm.append(addTitle, nameField, cmdField, this.formErrorEl, formActions);

		launchSection.append(
			launchTitle,
			launchDesc,
			emptyTerminalRow,
			supportedSub,
			this.supportedListEl,
			customSub,
			this.customListEl,
			addForm
		);

		// Section 2: Behavior
		const behaviorSection = document.createElement('section');
		behaviorSection.className = 'settings-section';

		const behaviorTitle = document.createElement('h2');
		behaviorTitle.className = 'settings-section-title';
		behaviorTitle.textContent = 'Behavior';

		const autoGuiRow = document.createElement('label');
		autoGuiRow.className = 'settings-row interactive';

		const autoGuiText = document.createElement('div');
		autoGuiText.className = 'settings-row-info';
		const autoGuiName = document.createElement('div');
		autoGuiName.className = 'settings-row-title';
		autoGuiName.textContent = 'Auto-open native GUI';
		const autoGuiSub = document.createElement('div');
		autoGuiSub.className = 'settings-row-sub';
		autoGuiSub.textContent =
			'Open supported CLI agents in the native GUI instead of raw terminal.';
		autoGuiText.append(autoGuiName, autoGuiSub);

		const autoGuiSwitch = document.createElement('span');
		autoGuiSwitch.className = 'settings-switch';
		this.autoGuiCheckbox = document.createElement('input');
		this.autoGuiCheckbox.type = 'checkbox';
		this.autoGuiCheckbox.checked = true;
		this.autoGuiCheckbox.addEventListener('change', () => {
			this.host.onToggleEnableHarnessGui(this.autoGuiCheckbox.checked);
		});
		const autoGuiSlider = document.createElement('span');
		autoGuiSlider.className = 'settings-switch-slider';
		autoGuiSwitch.append(this.autoGuiCheckbox, autoGuiSlider);

		autoGuiRow.append(autoGuiText, autoGuiSwitch);

		const advancedBtn = document.createElement('button');
		advancedBtn.type = 'button';
		advancedBtn.className = 'settings-link-btn';
		advancedBtn.textContent = 'Open advanced settings in VS Code…';
		advancedBtn.addEventListener('click', () => {
			this.host.onOpenVsCodeSettings();
		});

		behaviorSection.append(behaviorTitle, autoGuiRow, advancedBtn);

		body.append(launchSection, behaviorSection);
		this.root.append(header, body);
		this.container.replaceChildren(this.root);
	}

	public update(settings: ExtensionSettingsState): void {
		const disabledSet = new Set<HarnessId>(settings.disabledHarnesses);

		// Render supported CLI toggles
		this.supportedListEl.replaceChildren();
		for (const harness of settings.allHarnesses) {
			const enabled = !disabledSet.has(harness.id);
			const row = document.createElement('label');
			row.className = 'settings-row interactive';

			const info = document.createElement('div');
			info.className = 'settings-row-info';

			const titleRow = document.createElement('div');
			titleRow.className = 'settings-row-title-line';
			const titleSpan = document.createElement('span');
			titleSpan.className = 'settings-row-title';
			titleSpan.textContent = harness.displayName;
			const badge = document.createElement('span');
			badge.className = 'settings-badge';
			badge.textContent = 'GUI';
			titleRow.append(titleSpan, badge);

			const cmdSub = document.createElement('div');
			cmdSub.className = 'settings-row-sub mono';
			cmdSub.textContent = harness.command;

			info.append(titleRow, cmdSub);

			const switchWrap = document.createElement('span');
			switchWrap.className = 'settings-switch';
			const checkbox = document.createElement('input');
			checkbox.type = 'checkbox';
			checkbox.checked = enabled;
			checkbox.setAttribute('aria-label', `Enable ${harness.displayName} in launch options`);
			checkbox.addEventListener('change', () => {
				this.host.onToggleHarness(harness.id, checkbox.checked);
			});
			const slider = document.createElement('span');
			slider.className = 'settings-switch-slider';
			switchWrap.append(checkbox, slider);

			row.append(info, switchWrap);
			this.supportedListEl.append(row);
		}

		// Render custom CLIs
		this.customListEl.replaceChildren();
		if (settings.launchOptions.length === 0) {
			const empty = document.createElement('div');
			empty.className = 'settings-empty';
			empty.textContent = 'No custom CLIs added yet.';
			this.customListEl.append(empty);
		} else {
			settings.launchOptions.forEach((opt, index) => {
				const row = document.createElement('div');
				row.className = 'settings-row';

				const info = document.createElement('div');
				info.className = 'settings-row-info';

				const nameEl = document.createElement('div');
				nameEl.className = 'settings-row-title';
				nameEl.textContent = opt.name;

				const cmdEl = document.createElement('div');
				cmdEl.className = 'settings-row-sub mono';
				cmdEl.textContent = opt.command;

				info.append(nameEl, cmdEl);

				const removeBtn = document.createElement('button');
				removeBtn.type = 'button';
				removeBtn.className = 'settings-remove-btn';
				removeBtn.textContent = '×';
				removeBtn.title = `Remove ${opt.name}`;
				removeBtn.setAttribute('aria-label', `Remove ${opt.name}`);
				removeBtn.addEventListener('click', () => {
					this.host.onRemoveLaunchOption(index);
				});

				row.append(info, removeBtn);
				this.customListEl.append(row);
			});
		}

		this.emptyTerminalCheckbox.checked = settings.showEmptyTerminal;
		this.autoGuiCheckbox.checked = settings.enableHarnessGui;
	}

	public focusFirstInput(): void {
		this.nameInput.focus();
	}
}
