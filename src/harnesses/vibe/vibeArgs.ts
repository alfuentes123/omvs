import * as path from 'node:path';

export type VibeStartMode = 'new' | 'continue' | 'resume' | 'pick';

export type VibeWorktreeRequest =
	| { readonly mode: 'auto' }
	| { readonly mode: 'named'; readonly name: string };

export interface ParsedVibeArgs {
	readonly cwd: string;
	readonly mode: VibeStartMode;
	readonly resumeSessionId?: string;
	readonly sessionId?: string;
	readonly model?: string;
	readonly reasoningEffort?: string;
	readonly approvalPolicy?: string;
	readonly autoApprove: boolean;
	readonly agent?: string;
	readonly enabledTools: string[];
	readonly disabledTools: string[];
	readonly addDirs: string[];
	readonly trustWorkspace: boolean;
	readonly worktree?: VibeWorktreeRequest;
	readonly initialPrompt?: string;
}

const NON_INTERACTIVE_FLAGS = new Set([
	'-p',
	'--prompt',
	'--prompt-file',
	'-h',
	'--help',
	'-v',
	'--version',
	'--setup',
	'--check-upgrade',
]);

const NON_INTERACTIVE_PREFIXES = ['--prompt=', '--prompt-file='];

const NON_INTERACTIVE_SUBCOMMANDS = new Set(['mcp', 'config', 'logout', 'help', 'update']);

const VALUE_TAKING_OPTIONS = new Set([
	'--workdir',
	'--session-id',
	'--model',
	'--thinking',
	'--approval-policy',
	'--agent',
	'--enabled-tools',
	'--disabled-tools',
	'--add-dir',
	'--max-turns',
	'--max-price',
	'--output',
]);

const OPTIONAL_VALUE_OPTIONS = new Set(['--resume', '--worktree']);

/**
 * Returns true if the given `vibe` CLI arguments represent an interactive session
 * that should open in OMVS's native Vibe GUI, or false if the invocation is a
 * non-interactive / subcommand / info invocation that should pass straight through
 * to the real `vibe` binary.
 */
export function isInteractiveVibeInvocation(args: readonly string[]): boolean {
	let afterDoubleDash = false;
	let sawFirstPositional = false;

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];

		if (afterDoubleDash) {
			if (!sawFirstPositional) {
				sawFirstPositional = true;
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

		if (VALUE_TAKING_OPTIONS.has(arg)) {
			i += 1;
			continue;
		}

		if (OPTIONAL_VALUE_OPTIONS.has(arg)) {
			const next = args[i + 1];
			if (next !== undefined && !next.startsWith('-')) {
				i += 1;
			}
			continue;
		}

		if (arg.startsWith('-')) {
			continue;
		}

		if (!sawFirstPositional) {
			sawFirstPositional = true;
			if (NON_INTERACTIVE_SUBCOMMANDS.has(arg)) {
				return false;
			}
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

export function parseVibeArgs(args: readonly string[], baseCwd: string): ParsedVibeArgs {
	let cwd = baseCwd;
	let mode: VibeStartMode = 'new';
	let resumeSessionId: string | undefined;
	let sessionId: string | undefined;
	let model: string | undefined;
	let reasoningEffort: string | undefined;
	let approvalPolicy: string | undefined;
	let autoApprove = false;
	let agent: string | undefined;
	const enabledTools: string[] = [];
	const disabledTools: string[] = [];
	const addDirs: string[] = [];
	let trustWorkspace = false;
	let worktree: VibeWorktreeRequest | undefined;
	const positionals: string[] = [];

	let afterDoubleDash = false;

	const takeRequiredValue = (inlineValue: string | undefined, index: number): { value?: string; nextIndex: number } => {
		if (inlineValue !== undefined) {
			return { value: inlineValue, nextIndex: index };
		}
		if (index + 1 < args.length) {
			return { value: args[index + 1], nextIndex: index + 1 };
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
			case '--workdir': {
				const res = takeRequiredValue(inlineValue, i);
				i = res.nextIndex;
				if (res.value && res.value.trim().length > 0) {
					cwd = path.isAbsolute(res.value) ? res.value : path.resolve(baseCwd, res.value);
				}
				break;
			}
			case '-c':
			case '--continue': {
				mode = 'continue';
				resumeSessionId = undefined;
				break;
			}
			case '--resume': {
				if (inlineValue !== undefined) {
					if (inlineValue.trim().length > 0) {
						mode = 'resume';
						resumeSessionId = inlineValue.trim();
					} else {
						mode = 'pick';
						resumeSessionId = undefined;
					}
				} else {
					const next = args[i + 1];
					if (next !== undefined && !next.startsWith('-')) {
						mode = 'resume';
						resumeSessionId = next;
						i += 1;
					} else {
						mode = 'pick';
						resumeSessionId = undefined;
					}
				}
				break;
			}
			case '--session-id': {
				const res = takeRequiredValue(inlineValue, i);
				i = res.nextIndex;
				if (res.value && res.value.trim().length > 0) {
					sessionId = res.value.trim();
				}
				break;
			}
			case '--model': {
				const res = takeRequiredValue(inlineValue, i);
				i = res.nextIndex;
				if (res.value && res.value.trim().length > 0) {
					model = res.value.trim();
				}
				break;
			}
			case '--thinking': {
				const res = takeRequiredValue(inlineValue, i);
				i = res.nextIndex;
				if (res.value && res.value.trim().length > 0) {
					reasoningEffort = res.value.trim();
				}
				break;
			}
			case '--approval-policy': {
				const res = takeRequiredValue(inlineValue, i);
				i = res.nextIndex;
				if (res.value && res.value.trim().length > 0) {
					approvalPolicy = res.value.trim();
					autoApprove = approvalPolicy === 'auto-approve';
				}
				break;
			}
			case '--auto-approve':
			case '--yolo': {
				autoApprove = true;
				approvalPolicy = 'auto-approve';
				break;
			}
			case '--smart-approve': {
				approvalPolicy = 'smart-approve';
				autoApprove = false;
				break;
			}
			case '--agent': {
				const res = takeRequiredValue(inlineValue, i);
				i = res.nextIndex;
				if (res.value && res.value.trim().length > 0) {
					agent = res.value.trim();
				}
				break;
			}
			case '--enabled-tools': {
				const res = takeRequiredValue(inlineValue, i);
				i = res.nextIndex;
				if (res.value && res.value.trim().length > 0) {
					enabledTools.push(res.value.trim());
				}
				break;
			}
			case '--disabled-tools': {
				const res = takeRequiredValue(inlineValue, i);
				i = res.nextIndex;
				if (res.value && res.value.trim().length > 0) {
					disabledTools.push(res.value.trim());
				}
				break;
			}
			case '--add-dir': {
				const res = takeRequiredValue(inlineValue, i);
				i = res.nextIndex;
				if (res.value && res.value.trim().length > 0) {
					const resolved = path.isAbsolute(res.value)
						? res.value
						: path.resolve(baseCwd, res.value);
					addDirs.push(resolved);
				}
				break;
			}
			case '--trust': {
				trustWorkspace = true;
				break;
			}
			case '--worktree': {
				if (inlineValue !== undefined) {
					worktree =
						inlineValue.trim().length > 0
							? { mode: 'named', name: inlineValue.trim() }
							: { mode: 'auto' };
				} else {
					const next = args[i + 1];
					if (next !== undefined && !next.startsWith('-')) {
						worktree = { mode: 'named', name: next };
						i += 1;
					} else {
						worktree = { mode: 'auto' };
					}
				}
				break;
			}
			default: {
				// Unknown flag: skip if it consumes a value in known list, otherwise ignore.
				if (inlineValue === undefined && VALUE_TAKING_OPTIONS.has(flag) && i + 1 < args.length) {
					i += 1;
				}
				break;
			}
		}
	}

	const initialPrompt = positionals.length > 0 ? positionals.join(' ').trim() : undefined;

	return {
		cwd,
		mode,
		resumeSessionId,
		sessionId,
		model,
		reasoningEffort,
		approvalPolicy,
		autoApprove,
		agent,
		enabledTools,
		disabledTools,
		addDirs,
		trustWorkspace,
		worktree,
		initialPrompt: initialPrompt && initialPrompt.length > 0 ? initialPrompt : undefined,
	};
}
