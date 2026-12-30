import * as path from 'node:path';

export type AntigravityStartMode = 'new' | 'continue' | 'resume';

export interface ParsedAntigravityArgs {
	readonly cwd: string;
	readonly mode: AntigravityStartMode;
	readonly resumeSessionId?: string;
	readonly executionMode?: string;
	readonly model?: string;
	readonly effort?: string;
	readonly agent?: string;
	readonly addDirs: string[];
	readonly sandbox: boolean;
	readonly dangerouslySkipPermissions: boolean;
	readonly logFile?: string;
	readonly disableTelemetry: boolean;
	readonly processPerSession: boolean;
	readonly ideMcpPort?: string;
	readonly initialPrompt?: string;
}

const NON_INTERACTIVE_FLAGS = new Set([
	'-p',
	'--print',
	'--prompt',
	'--output-format',
	'--input-format',
	'--json-schema',
	'--print-timeout',
	'--disable-slash-commands',
	'--settings',
	'--project',
	'--new-project',
	'--hub',
	'--hub-port',
	'--remote-control',
	'--server',
	'--no-server',
	'--remote-agent',
	'--login',
	'-h',
	'--help',
	'-v',
	'--version',
]);

const NON_INTERACTIVE_PREFIXES = [
	'--print=',
	'--prompt=',
	'--output-format=',
	'--input-format=',
	'--json-schema=',
	'--print-timeout=',
	'--settings=',
	'--project=',
	'--hub-port=',
];

const NON_INTERACTIVE_SUBCOMMANDS = new Set([
	'acp',
	'agents',
	'agent',
	'agentview',
	'changelog',
	'conversations',
	'help',
	'install',
	'login',
	'logout',
	'mcp',
	'mic-serve',
	'models',
	'plugin',
	'plugins',
	'remote-control',
	'server',
	'update',
	'usage',
	'version',
]);

const VALUE_TAKING_OPTIONS = new Set([
	'--mode',
	'--model',
	'--effort',
	'--agent',
	'--add-dir',
	'--conversation',
	'-i',
	'--prompt-interactive',
	'--log-file',
	'--ide-mcp-port',
]);

/**
 * Returns true if the given `agy` CLI arguments represent an interactive session
 * that should open in OMVS's native Antigravity CLI GUI, or false if the invocation
 * is a headless, web-UI, server, info, or subcommand invocation that should pass
 * straight through to the real `agy` binary.
 */
export function isInteractiveAntigravityInvocation(args: readonly string[]): boolean {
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

		if (arg.startsWith('-')) {
			continue;
		}

		if (!sawFirstPositional) {
			sawFirstPositional = true;
			if (NON_INTERACTIVE_SUBCOMMANDS.has(arg.toLowerCase())) {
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

export function parseAntigravityArgs(
	args: readonly string[],
	baseCwd: string
): ParsedAntigravityArgs {
	let mode: AntigravityStartMode = 'new';
	let resumeSessionId: string | undefined;
	let executionMode: string | undefined;
	let model: string | undefined;
	let effort: string | undefined;
	let agent: string | undefined;
	const addDirs: string[] = [];
	let sandbox = false;
	let dangerouslySkipPermissions = false;
	let logFile: string | undefined;
	let disableTelemetry = false;
	let processPerSession = false;
	let ideMcpPort: string | undefined;
	let interactivePrompt: string | undefined;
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
			case '-c':
			case '--continue': {
				mode = 'continue';
				resumeSessionId = undefined;
				break;
			}
			case '--conversation': {
				const res = takeRequiredValue(inlineValue, i);
				i = res.nextIndex;
				if (res.value && res.value.trim().length > 0) {
					mode = 'resume';
					resumeSessionId = res.value.trim();
				}
				break;
			}
			case '--mode': {
				const res = takeRequiredValue(inlineValue, i);
				i = res.nextIndex;
				if (res.value && res.value.trim().length > 0) {
					executionMode = res.value.trim();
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
			case '--effort': {
				const res = takeRequiredValue(inlineValue, i);
				i = res.nextIndex;
				if (res.value && res.value.trim().length > 0) {
					effort = res.value.trim();
				}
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
			case '-i':
			case '--prompt-interactive': {
				const res = takeRequiredValue(inlineValue, i);
				i = res.nextIndex;
				if (res.value && res.value.trim().length > 0) {
					interactivePrompt = res.value.trim();
				}
				break;
			}
			case '--sandbox': {
				sandbox = true;
				break;
			}
			case '--dangerously-skip-permissions': {
				dangerouslySkipPermissions = true;
				break;
			}
			case '--log-file': {
				const res = takeRequiredValue(inlineValue, i);
				i = res.nextIndex;
				if (res.value && res.value.trim().length > 0) {
					logFile = res.value.trim();
				}
				break;
			}
			case '--disable-telemetry': {
				disableTelemetry = true;
				break;
			}
			case '--process-per-session': {
				processPerSession = true;
				break;
			}
			case '--ide-mcp-port': {
				const res = takeRequiredValue(inlineValue, i);
				i = res.nextIndex;
				if (res.value && res.value.trim().length > 0) {
					ideMcpPort = res.value.trim();
				}
				break;
			}
			default: {
				if (inlineValue === undefined && VALUE_TAKING_OPTIONS.has(flag) && i + 1 < args.length) {
					i += 1;
				}
				break;
			}
		}
	}

	const positionalPrompt = positionals.length > 0 ? positionals.join(' ').trim() : undefined;
	const initialPrompt = interactivePrompt ?? (positionalPrompt && positionalPrompt.length > 0 ? positionalPrompt : undefined);

	return {
		cwd: baseCwd,
		mode,
		resumeSessionId,
		executionMode,
		model,
		effort,
		agent,
		addDirs,
		sandbox,
		dangerouslySkipPermissions,
		logFile,
		disableTelemetry,
		processPerSession,
		ideMcpPort,
		initialPrompt,
	};
}

/**
 * Builds the argument list passed to `agy` when spawning `agy acp`.
 */
export function buildAcpSpawnArgs(
	parsed: ParsedAntigravityArgs,
	extraArgs: readonly string[] = []
): string[] {
	const spawnArgs: string[] = ['acp'];

	for (const dir of parsed.addDirs) {
		spawnArgs.push('--add-dir', dir);
	}
	if (parsed.agent) {
		spawnArgs.push('--agent', parsed.agent);
	}
	if (parsed.sandbox) {
		spawnArgs.push('--sandbox');
	}
	if (parsed.dangerouslySkipPermissions) {
		spawnArgs.push('--dangerously-skip-permissions');
	}
	if (parsed.processPerSession) {
		spawnArgs.push('--process-per-session');
	}
	if (parsed.ideMcpPort) {
		spawnArgs.push('--ide-mcp-port', parsed.ideMcpPort);
	}
	if (parsed.logFile) {
		spawnArgs.push('--log-file', parsed.logFile);
	}
	if (parsed.disableTelemetry) {
		spawnArgs.push('--disable-telemetry');
	}

	for (const raw of extraArgs) {
		const trimmed = raw.trim();
		if (trimmed.length > 0 && trimmed !== 'acp') {
			spawnArgs.push(trimmed);
		}
	}

	return spawnArgs;
}
