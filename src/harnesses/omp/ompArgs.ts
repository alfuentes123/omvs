import * as path from 'node:path';

export type OmpStartMode = 'new' | 'continue' | 'resume' | 'fork' | 'restore' | 'pick';

export interface ParsedOmpArgs {
	readonly cwd: string;
	readonly mode: OmpStartMode;
	readonly resumeTarget?: string;
	readonly sessionDir?: string;
	readonly profile?: string;
	readonly goal?: string;
	readonly initialPrompt?: string;
	readonly initialPrompts: string[];
	readonly forwardedFlags: string[];
}

const NON_INTERACTIVE_FLAGS = new Set([
	'-p',
	'--print',
	'--mode',
	'--export',
	'--alias',
	'--output-schema',
	'--output-schema-mode',
	'--print-thoughts',
	'--wait-async',
	'--no-ui',
	'-h',
	'--help',
	'-v',
	'--version',
]);

const NON_INTERACTIVE_PREFIXES = [
	'--mode=',
	'--export=',
	'--alias=',
	'--output-schema=',
	'--output-schema-mode=',
];

const NON_INTERACTIVE_SUBCOMMANDS = new Set([
	'acp',
	'agents',
	'anonymize',
	'auth',
	'auth-broker',
	'auth-gateway',
	'bash',
	'bench',
	'browser-relay',
	'cleanse',
	'clip',
	'collab',
	'commit',
	'completions',
	'compress',
	'config',
	'debug',
	'dry-balance',
	'find',
	'gallery',
	'gc',
	'git',
	'grep',
	'grievances',
	'help',
	'if-bench',
	'images',
	'img',
	'install',
	'join',
	'login',
	'models',
	'mv',
	'play',
	'plugin',
	'plugins',
	'predict',
	'ps',
	'read',
	'render',
	'render-system',
	'say',
	'search',
	'secrets',
	'session',
	'setup',
	'sh',
	'share',
	'shell',
	'size-bench',
	'skill',
	'skills',
	'spot',
	'ssh',
	'stats',
	'stream',
	'tiny-models',
	'token',
	'toks',
	'ttsr',
	'update',
	'usage',
	'version',
	'wm-bench',
	'worktree',
	'wt',
	'zsh',
]);

const VALUE_TAKING_OPTIONS = new Set([
	'--model',
	'--smol',
	'--slow',
	'--plan',
	'--preset',
	'--goal',
	'--prewalk-into',
	'--plan-yolo-into',
	'--provider',
	'--api-key',
	'--provider-session-id',
	'--prompt-cache-key',
	'--system-prompt',
	'--system-prompt-template',
	'--append-system-prompt',
	'--agent-name',
	'--profile',
	'--cwd',
	'--config',
	'--add-dir',
	'-r',
	'--resume',
	'--session',
	'--restore',
	'--fork',
	'--session-dir',
	'--session-id',
	'--models',
	'--tools',
	'--thinking',
	'--service-tier',
	'--hook',
	'-e',
	'--extension',
	'--trusted-extension',
	'--plugin-dir',
	'--skills',
	'--skill',
	'--only-mcp',
	'--spinner-interval',
	'--max-fps',
	'--motion',
	'--prepaint',
	'--max-time',
	'--warn-cost',
	'--max-cost',
	'--approval-mode',
]);

const OPTIONAL_VALUE_OPTIONS = new Set(['-r', '--resume', '--session', '--restore']);

const FORWARDED_VALUE_OPTIONS = new Set([
	'--model',
	'--smol',
	'--slow',
	'--plan',
	'--preset',
	'--prewalk-into',
	'--plan-yolo-into',
	'--provider',
	'--api-key',
	'--provider-session-id',
	'--prompt-cache-key',
	'--system-prompt',
	'--system-prompt-template',
	'--append-system-prompt',
	'--agent-name',
	'--config',
	'--session-id',
	'--models',
	'--tools',
	'--thinking',
	'--service-tier',
	'--hook',
	'-e',
	'--extension',
	'--trusted-extension',
	'--plugin-dir',
	'--skills',
	'--skill',
	'--only-mcp',
	'--max-time',
	'--warn-cost',
	'--max-cost',
	'--approval-mode',
]);

const FORWARDED_BOOLEAN_OPTIONS = new Set([
	'--prewalk',
	'--no-prewalk',
	'--plan-yolo',
	'--allow-home',
	'--untrusted-project',
	'--from-claude',
	'--from-codex',
	'--from-agy',
	'--no-session',
	'--no-tools',
	'--no-judge',
	'--no-spotlight',
	'--offline',
	'--no-lsp',
	'--no-pty',
	'--advisor',
	'--external-thinking',
	'--no-extensions',
	'--no-skills',
	'--no-rules',
	'--no-context-files',
	'--no-title',
	'--auto-approve',
	'--yolo',
]);

const TUI_ONLY_VALUE_OPTIONS = new Set(['--spinner-interval', '--max-fps', '--motion', '--prepaint']);

/**
 * Returns true if the given `omp` CLI arguments represent an interactive session
 * that should open in OMVS's native OMP GUI, or false if the invocation is a
 * headless, info, or subcommand invocation that should pass straight through to
 * the real `omp` binary.
 */
export function isInteractiveOmpInvocation(args: readonly string[]): boolean {
	let afterDoubleDash = false;
	let sawFirstPositional = false;

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];

		if (afterDoubleDash) {
			if (arg.startsWith('@') && arg.length > 1) {
				return false;
			}
			continue;
		}

		if (arg === '--') {
			afterDoubleDash = true;
			continue;
		}

		if (NON_INTERACTIVE_FLAGS.has(arg)) {
			return false;
		}

		if (NON_INTERACTIVE_PREFIXES.some((prefix) => arg.startsWith(prefix))) {
			return false;
		}

		if (OPTIONAL_VALUE_OPTIONS.has(arg)) {
			const next = args[i + 1];
			if (next !== undefined && next !== '--' && !next.startsWith('-')) {
				i += 1;
			}
			continue;
		}

		if (VALUE_TAKING_OPTIONS.has(arg)) {
			i += 1;
			continue;
		}

		if (arg.startsWith('-')) {
			continue;
		}

		if (!sawFirstPositional) {
			sawFirstPositional = true;
			if (NON_INTERACTIVE_SUBCOMMANDS.has(arg.toLowerCase())) {
				return false;
			}
		}

		if (arg.startsWith('@') && arg.length > 1) {
			return false;
		}
	}

	return true;
}

function splitLongOption(arg: string): { flag: string; inlineValue?: string } {
	const eqIndex = arg.indexOf('=');
	if (eqIndex === -1) {
		return { flag: arg };
	}
	return {
		flag: arg.slice(0, eqIndex),
		inlineValue: arg.slice(eqIndex + 1),
	};
}

function resolvePath(value: string, baseCwd: string): string {
	return path.isAbsolute(value) ? value : path.resolve(baseCwd, value);
}

export function parseOmpArgs(args: readonly string[], baseCwd: string): ParsedOmpArgs {
	let cwd = baseCwd;
	let mode: OmpStartMode = 'new';
	let resumeTarget: string | undefined;
	let sessionDirValue: string | undefined;
	let profile: string | undefined;
	let goal: string | undefined;
	const forwardedFlags: string[] = [];
	const positionals: string[] = [];

	let afterDoubleDash = false;

	const takeRequiredValue = (
		inlineValue: string | undefined,
		index: number
	): { value?: string; nextIndex: number } => {
		if (inlineValue !== undefined) {
			return { value: inlineValue, nextIndex: index };
		}
		if (index + 1 < args.length) {
			return { value: args[index + 1], nextIndex: index + 1 };
		}
		return { value: undefined, nextIndex: index };
	};

	const takeOptionalValue = (
		inlineValue: string | undefined,
		index: number
	): { value?: string; nextIndex: number } => {
		if (inlineValue !== undefined) {
			return { value: inlineValue, nextIndex: index };
		}
		const next = args[index + 1];
		if (next !== undefined && next !== '--' && !next.startsWith('-')) {
			return { value: next, nextIndex: index + 1 };
		}
		return { value: undefined, nextIndex: index };
	};

	for (let i = 0; i < args.length; i++) {
		const raw = args[i];

		if (afterDoubleDash) {
			positionals.push(raw);
			continue;
		}

		if (raw === '--') {
			afterDoubleDash = true;
			continue;
		}

		if (!raw.startsWith('-') || raw === '-') {
			positionals.push(raw);
			continue;
		}

		const { flag, inlineValue } = splitLongOption(raw);

		switch (flag) {
			case '--cwd': {
				const res = takeRequiredValue(inlineValue, i);
				i = res.nextIndex;
				if (res.value && res.value.trim().length > 0) {
					cwd = resolvePath(res.value, baseCwd);
				}
				break;
			}
			case '-c':
			case '--continue': {
				mode = 'continue';
				resumeTarget = undefined;
				break;
			}
			case '-r':
			case '--resume':
			case '--session': {
				const res = takeOptionalValue(inlineValue, i);
				i = res.nextIndex;
				const value = res.value?.trim();
				if (value) {
					mode = 'resume';
					resumeTarget = value;
				} else {
					mode = 'pick';
					resumeTarget = undefined;
				}
				break;
			}
			case '--fork': {
				const res = takeRequiredValue(inlineValue, i);
				i = res.nextIndex;
				const value = res.value?.trim();
				if (value) {
					mode = 'fork';
					resumeTarget = value;
				}
				break;
			}
			case '--restore': {
				const res = takeOptionalValue(inlineValue, i);
				i = res.nextIndex;
				const value = res.value?.trim();
				mode = 'restore';
				resumeTarget = value || undefined;
				break;
			}
			case '--goal': {
				const res = takeRequiredValue(inlineValue, i);
				i = res.nextIndex;
				const value = res.value?.trim();
				if (value) {
					goal = value;
				}
				break;
			}
			case '--session-dir': {
				const res = takeRequiredValue(inlineValue, i);
				i = res.nextIndex;
				if (res.value && res.value.trim().length > 0) {
					sessionDirValue = res.value;
					forwardedFlags.push('--session-dir', res.value);
				}
				break;
			}
			case '--profile': {
				const res = takeRequiredValue(inlineValue, i);
				i = res.nextIndex;
				if (res.value && res.value.trim().length > 0) {
					profile = res.value.trim();
					forwardedFlags.push('--profile', res.value);
				}
				break;
			}
			case '--add-dir': {
				const res = takeRequiredValue(inlineValue, i);
				i = res.nextIndex;
				if (res.value && res.value.trim().length > 0) {
					forwardedFlags.push('--add-dir', resolvePath(res.value, baseCwd));
				}
				break;
			}
			default: {
				if (FORWARDED_VALUE_OPTIONS.has(flag)) {
					const res = takeRequiredValue(inlineValue, i);
					i = res.nextIndex;
					if (res.value !== undefined) {
						forwardedFlags.push(flag, res.value);
					}
				} else if (TUI_ONLY_VALUE_OPTIONS.has(flag) || VALUE_TAKING_OPTIONS.has(flag)) {
					const res = takeRequiredValue(inlineValue, i);
					i = res.nextIndex;
				} else if (FORWARDED_BOOLEAN_OPTIONS.has(flag)) {
					forwardedFlags.push(inlineValue === undefined ? flag : raw);
				}
				break;
			}
		}
	}

	const initialPrompts = positionals.map((p) => p.trim()).filter((p) => p.length > 0);
	const sessionDir =
		sessionDirValue !== undefined && sessionDirValue.trim().length > 0
			? resolvePath(sessionDirValue, cwd)
			: undefined;

	return {
		cwd,
		mode,
		resumeTarget,
		sessionDir,
		profile,
		goal,
		initialPrompt: initialPrompts[0],
		initialPrompts,
		forwardedFlags,
	};
}

/**
 * Builds the argument list passed to `omp` when spawning its RPC-UI mode.
 */
export function buildOmpRpcSpawnArgs(
	parsed: ParsedOmpArgs,
	extraArgs: readonly string[] = []
): string[] {
	const spawnArgs: string[] = ['--mode', 'rpc-ui'];

	switch (parsed.mode) {
		case 'continue': {
			spawnArgs.push('--continue');
			break;
		}
		case 'resume': {
			if (parsed.resumeTarget) {
				spawnArgs.push('--resume', parsed.resumeTarget);
			}
			break;
		}
		case 'fork': {
			if (parsed.resumeTarget) {
				spawnArgs.push('--fork', parsed.resumeTarget);
			}
			break;
		}
		case 'restore': {
			if (parsed.resumeTarget) {
				spawnArgs.push('--restore', parsed.resumeTarget);
			} else {
				spawnArgs.push('--restore');
			}
			break;
		}
		case 'new':
		case 'pick': {
			break;
		}
	}

	spawnArgs.push(...parsed.forwardedFlags);

	for (let i = 0; i < extraArgs.length; i++) {
		const trimmed = extraArgs[i].trim();
		if (!trimmed) {
			continue;
		}
		if (trimmed === '--mode') {
			i += 1;
			continue;
		}
		if (trimmed.startsWith('--mode=')) {
			continue;
		}
		spawnArgs.push(trimmed);
	}

	return spawnArgs;
}
