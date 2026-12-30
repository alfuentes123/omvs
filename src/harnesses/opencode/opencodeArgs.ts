import * as path from 'node:path';

export interface ParsedOpenCodeArgs {
	readonly cwd: string;
	readonly mode: 'new' | 'continue' | 'resume';
	readonly resumeSessionId?: string;
	readonly initialPrompt?: string;
	readonly autoApprove: boolean;
	readonly model?: string;
	readonly effort?: string;
	readonly agent?: string;
	readonly addDirs: readonly string[];
	readonly logLevel?: string;
	readonly printLogs: boolean;
}

const NON_INTERACTIVE_SUBCOMMANDS: Record<string, true> = {
	acp: true,
	api: true,
	attach: true,
	auth: true,
	completion: true,
	completions: true,
	debug: true,
	export: true,
	github: true,
	help: true,
	import: true,
	machine: true,
	mcp: true,
	mini: true,
	models: true,
	pair: true,
	plugin: true,
	pr: true,
	reload: true,
	run: true,
	serve: true,
	service: true,
	session: true,
	stats: true,
	uninstall: true,
	update: true,
	upgrade: true,
	version: true,
	web: true,
};

const NON_INTERACTIVE_FLAGS: Record<string, true> = {
	'-h': true,
	'--help': true,
	'-v': true,
	'--version': true,
	'--wizard': true,
	'--completions': true,
	'--server': true,
	'--port': true,
	'--hostname': true,
	'--cors': true,
	'--stdio': true,
};

const NON_INTERACTIVE_PREFIXES = [
	'--completions=',
	'--server=',
	'--port=',
	'--hostname=',
	'--cors=',
];

const OPTIONS_TAKING_VALUE: Record<string, true> = {
	'-s': true,
	'--session': true,
	'-p': true,
	'--prompt': true,
	'-m': true,
	'--model': true,
	'--agent': true,
	'--effort': true,
	'--log-level': true,
	'--add-dir': true,
};

/**
 * Determines whether an invocation of `opencode` is an interactive session
 * that OMVS can host via `opencode acp`, versus a CLI subcommand or
 * non-interactive / remote-server invocation that should pass through to
 * the real `opencode` binary.
 */
export function isInteractiveOpenCodeInvocation(args: readonly string[]): boolean {
	let seenFirstPositional = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === '--') {
			break;
		}
		if (Object.prototype.hasOwnProperty.call(NON_INTERACTIVE_FLAGS, arg)) {
			return false;
		}
		for (const prefix of NON_INTERACTIVE_PREFIXES) {
			if (arg.startsWith(prefix)) {
				return false;
			}
		}
		if (Object.prototype.hasOwnProperty.call(OPTIONS_TAKING_VALUE, arg)) {
			i++;
			continue;
		}
		if (arg.startsWith('-')) {
			continue;
		}
		if (!seenFirstPositional) {
			seenFirstPositional = true;
			if (Object.prototype.hasOwnProperty.call(NON_INTERACTIVE_SUBCOMMANDS, arg.toLowerCase())) {
				return false;
			}
		}
	}
	return true;
}

function readFlagValue(
	args: readonly string[],
	index: number,
	longPrefix: string
): { value: string | undefined; nextIndex: number } {
	const arg = args[index];
	if (arg.startsWith(longPrefix)) {
		return { value: arg.slice(longPrefix.length), nextIndex: index };
	}
	const next = args[index + 1];
	if (next !== undefined) {
		return { value: next, nextIndex: index + 1 };
	}
	return { value: undefined, nextIndex: index };
}

function splitModelAndVariant(raw: string): { model?: string; effort?: string } {
	const trimmed = raw.trim();
	if (!trimmed) {
		return {};
	}
	const hashIndex = trimmed.indexOf('#');
	if (hashIndex === -1) {
		return { model: trimmed };
	}
	const model = trimmed.slice(0, hashIndex).trim();
	const effort = trimmed.slice(hashIndex + 1).trim();
	return {
		model: model || undefined,
		effort: effort || undefined,
	};
}

export function parseOpenCodeArgs(
	args: readonly string[],
	baseCwd: string
): ParsedOpenCodeArgs {
	let targetDir: string | undefined;
	let mode: 'new' | 'continue' | 'resume' = 'new';
	let resumeSessionId: string | undefined;
	let initialPrompt: string | undefined;
	let autoApprove = false;
	let model: string | undefined;
	let effort: string | undefined;
	let agent: string | undefined;
	const rawAddDirs: string[] = [];
	let logLevel: string | undefined;
	let printLogs = false;

	let afterDoubleDash = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (!afterDoubleDash && arg === '--') {
			afterDoubleDash = true;
			continue;
		}
		if (afterDoubleDash) {
			if (!targetDir) {
				targetDir = arg;
			}
			continue;
		}

		if (arg === '-c' || arg === '--continue') {
			mode = 'continue';
			continue;
		}

		if (arg === '-s' || arg === '--session' || arg.startsWith('--session=')) {
			const res = readFlagValue(args, i, '--session=');
			i = res.nextIndex;
			if (res.value && res.value.trim()) {
				mode = 'resume';
				resumeSessionId = res.value.trim();
			}
			continue;
		}

		if (arg === '-p' || arg === '--prompt' || arg.startsWith('--prompt=')) {
			const res = readFlagValue(args, i, '--prompt=');
			i = res.nextIndex;
			if (res.value !== undefined && res.value.trim()) {
				initialPrompt = res.value.trim();
			}
			continue;
		}

		if (arg === '--auto') {
			autoApprove = true;
			continue;
		}

		if (arg === '--standalone') {
			// `opencode acp` always runs with its own private standalone server.
			continue;
		}

		if (arg === '-m' || arg === '--model' || arg.startsWith('--model=')) {
			const res = readFlagValue(args, i, '--model=');
			i = res.nextIndex;
			if (res.value) {
				const parsedModel = splitModelAndVariant(res.value);
				if (parsedModel.model) {
					model = parsedModel.model;
				}
				if (parsedModel.effort && !effort) {
					effort = parsedModel.effort;
				}
			}
			continue;
		}

		if (arg === '--effort' || arg.startsWith('--effort=')) {
			const res = readFlagValue(args, i, '--effort=');
			i = res.nextIndex;
			if (res.value && res.value.trim()) {
				effort = res.value.trim();
			}
			continue;
		}

		if (arg === '--agent' || arg.startsWith('--agent=')) {
			const res = readFlagValue(args, i, '--agent=');
			i = res.nextIndex;
			if (res.value && res.value.trim()) {
				agent = res.value.trim();
			}
			continue;
		}

		if (arg === '--add-dir' || arg.startsWith('--add-dir=')) {
			const res = readFlagValue(args, i, '--add-dir=');
			i = res.nextIndex;
			if (res.value && res.value.trim()) {
				rawAddDirs.push(res.value.trim());
			}
			continue;
		}

		if (arg === '--log-level' || arg.startsWith('--log-level=')) {
			const res = readFlagValue(args, i, '--log-level=');
			i = res.nextIndex;
			if (res.value && res.value.trim()) {
				logLevel = res.value.trim();
			}
			continue;
		}

		if (arg === '--print-logs') {
			printLogs = true;
			continue;
		}

		if (arg.startsWith('-')) {
			continue;
		}

		if (!targetDir) {
			targetDir = arg;
		}
	}

	const cwd = targetDir ? path.resolve(baseCwd, targetDir) : path.resolve(baseCwd);
	const addDirs = rawAddDirs.map((dir) => path.resolve(cwd, dir));

	return {
		cwd,
		mode,
		resumeSessionId,
		initialPrompt,
		autoApprove,
		model,
		effort,
		agent,
		addDirs,
		logLevel,
		printLogs,
	};
}

/**
 * Builds the argv passed to `opencode` to start its ACP server.
 * Per OpenCode docs, global flags such as `--print-logs` and `--log-level`
 * are placed before the `acp` subcommand.
 */
export function buildOpenCodeAcpSpawnArgs(
	parsed: ParsedOpenCodeArgs,
	extraArgs: readonly string[] = []
): string[] {
	const spawnArgs: string[] = [];

	if (parsed.logLevel) {
		spawnArgs.push('--log-level', parsed.logLevel);
	}
	if (parsed.printLogs) {
		spawnArgs.push('--print-logs');
	}

	spawnArgs.push('acp');

	for (const arg of extraArgs) {
		const trimmed = arg.trim();
		if (trimmed) {
			spawnArgs.push(trimmed);
		}
	}

	return spawnArgs;
}
