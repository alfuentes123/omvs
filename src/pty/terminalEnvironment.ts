import * as path from 'node:path';
import type { HarnessId, LaunchOption } from '../protocol';

export interface ShellResolutionInput {
	configuredShell?: string;
	configuredArgs?: readonly string[];
	vscodeEnvShell?: string;
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
}

export interface ResolvedShell {
	shell: string;
	args: string[];
}

export interface ShimEnvOptions {
	readonly shimDir: string;
	readonly shimScriptPath: string;
	readonly nodeBin: string;
	readonly useElectronNode: boolean;
	readonly ipcPort: number;
	readonly ipcToken: string;
	readonly tabId: string;
	readonly platform?: NodeJS.Platform;
}

export function resolveWorkspaceCwd(
	activeEditorFolderPath: string | undefined,
	workspaceFolderPaths: readonly string[],
	fallbackHome: string
): string {
	if (activeEditorFolderPath && activeEditorFolderPath.trim().length > 0) {
		return activeEditorFolderPath;
	}
	if (workspaceFolderPaths.length > 0 && workspaceFolderPaths[0].trim().length > 0) {
		return workspaceFolderPaths[0];
	}
	return fallbackHome;
}

export function resolveTabCwd(baseWorkspaceCwd: string, optionCwd: string | undefined): string {
	const trimmed = optionCwd?.trim();
	if (!trimmed) {
		return baseWorkspaceCwd;
	}
	if (path.isAbsolute(trimmed)) {
		return trimmed;
	}
	return path.resolve(baseWorkspaceCwd, trimmed);
}

export function resolveShell(input: ShellResolutionInput): ResolvedShell {
	const platform = input.platform ?? process.platform;
	const env = input.env ?? process.env;
	const args = input.configuredArgs ? [...input.configuredArgs] : [];

	const configured = input.configuredShell?.trim();
	if (configured) {
		return { shell: configured, args };
	}

	const editorShell = input.vscodeEnvShell?.trim();
	if (editorShell) {
		return { shell: editorShell, args };
	}

	if (platform === 'win32') {
		return {
			shell: 'powershell.exe',
			args,
		};
	}

	const envShell = env.SHELL?.trim();
	return {
		shell: envShell || '/bin/sh',
		args,
	};
}

export function findPathEnvKey(
	env: Record<string, string>,
	platform: NodeJS.Platform = process.platform
): string {
	if (platform === 'win32') {
		const existing = Object.keys(env).find((key) => /^path$/i.test(key));
		return existing ?? 'Path';
	}
	return 'PATH';
}

export function buildTerminalEnv(
	baseEnv: NodeJS.ProcessEnv = process.env,
	shimEnv?: ShimEnvOptions
): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(baseEnv)) {
		if (typeof value === 'string') {
			env[key] = value;
		}
	}

	// Strip VS Code Electron Extension Host internals that interfere with child Node/CLI tools.
	delete env.ELECTRON_RUN_AS_NODE;
	delete env.VSCODE_INSPECTOR_OPTIONS;

	env.TERM = 'xterm-256color';
	env.COLORTERM = 'truecolor';
	env.TERM_PROGRAM = 'omvs';

	if (shimEnv) {
		const platform = shimEnv.platform ?? process.platform;
		const sep = platform === 'win32' ? ';' : ':';
		const pathKey = findPathEnvKey(env, platform);
		const existingPath = env[pathKey] ?? '';

		if (existingPath.length > 0) {
			const normalizedShim =
				platform === 'win32' ? shimEnv.shimDir.toLowerCase() : shimEnv.shimDir;
			const firstEntry = existingPath.split(sep)[0] ?? '';
			const normalizedFirst = platform === 'win32' ? firstEntry.toLowerCase() : firstEntry;
			if (normalizedFirst !== normalizedShim) {
				env[pathKey] = `${shimEnv.shimDir}${sep}${existingPath}`;
			}
		} else {
			env[pathKey] = shimEnv.shimDir;
		}

		env.OMVS_IPC_PORT = String(shimEnv.ipcPort);
		env.OMVS_IPC_TOKEN = shimEnv.ipcToken;
		env.OMVS_TAB_ID = shimEnv.tabId;
		env.OMVS_SHIM_DIR = shimEnv.shimDir;
		env.OMVS_SHIM_SCRIPT = shimEnv.shimScriptPath;
		env.OMVS_NODE_BIN = shimEnv.nodeBin;
		env.OMVS_SHIM_USE_ELECTRON = shimEnv.useElectronNode ? '1' : '0';
	}

	return env;
}

export function sanitizeLaunchOptions(raw: unknown): LaunchOption[] {
	if (!Array.isArray(raw)) {
		return [];
	}

	const result: LaunchOption[] = [];
	for (const entry of raw) {
		if (typeof entry !== 'object' || entry === null) {
			continue;
		}
		const record = entry as Record<string, unknown>;
		const name = typeof record.name === 'string' ? record.name.trim() : '';
		const command = typeof record.command === 'string' ? record.command.trim() : '';
		if (!name || !command) {
			continue;
		}

		const option: LaunchOption = { name, command };
		if (typeof record.shell === 'string' && record.shell.trim().length > 0) {
			option.shell = record.shell.trim();
		}
		if (Array.isArray(record.shellArgs)) {
			const cleanArgs = record.shellArgs.filter((a): a is string => typeof a === 'string');
			if (cleanArgs.length > 0) {
				option.shellArgs = cleanArgs;
			}
		}
		if (typeof record.cwd === 'string' && record.cwd.trim().length > 0) {
			option.cwd = record.cwd.trim();
		}
		result.push(option);
	}

	return result;
}

export function sanitizeDisabledHarnesses(
	raw: unknown,
	validIds: readonly HarnessId[]
): HarnessId[] {
	if (!Array.isArray(raw)) {
		return [];
	}
	const validSet = new Set<string>(validIds);
	const result: HarnessId[] = [];
	const seen = new Set<string>();
	for (const entry of raw) {
		if (typeof entry === 'string' && validSet.has(entry) && !seen.has(entry)) {
			seen.add(entry);
			result.push(entry as HarnessId);
		}
	}
	return result;
}

export function updateDisabledHarnesses(
	current: readonly HarnessId[],
	harnessId: HarnessId,
	enabled: boolean
): HarnessId[] {
	const filtered = current.filter((id) => id !== harnessId);
	return enabled ? filtered : [...filtered, harnessId];
}

export function appendLaunchOption(
	current: readonly LaunchOption[],
	name: string,
	command: string
): LaunchOption[] | undefined {
	const trimmedName = name.trim();
	const trimmedCommand = command.trim();
	if (!trimmedName || !trimmedCommand) {
		return undefined;
	}
	return [...current, { name: trimmedName, command: trimmedCommand }];
}

export function removeLaunchOptionAt(
	current: readonly LaunchOption[],
	index: number
): LaunchOption[] | undefined {
	if (!Number.isInteger(index) || index < 0 || index >= current.length) {
		return undefined;
	}
	return current.filter((_, i) => i !== index);
}
