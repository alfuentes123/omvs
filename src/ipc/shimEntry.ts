import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { isInteractiveAntigravityInvocation } from '../harnesses/antigravity/antigravityArgs';
import { isInteractiveOmpInvocation } from '../harnesses/omp/ompArgs';
import { isInteractiveOpenCodeInvocation } from '../harnesses/opencode/opencodeArgs';
import { isInteractiveVibeInvocation } from '../harnesses/vibe/vibeArgs';

const INTERCEPT_TIMEOUT_MS = 1500;

function shouldInterceptCommandArgs(command: string, args: readonly string[]): boolean {
	const normalized = command.toLowerCase();
	if (normalized === 'vibe') {
		return isInteractiveVibeInvocation(args);
	}
	if (normalized === 'agy') {
		return isInteractiveAntigravityInvocation(args);
	}
	if (normalized === 'opencode') {
		return isInteractiveOpenCodeInvocation(args);
	}
	if (normalized === 'omp') {
		return isInteractiveOmpInvocation(args);
	}
	return false;
}

function isPlainBypassEnabled(env: NodeJS.ProcessEnv): boolean {
	const raw = env.OMVS_PLAIN?.trim().toLowerCase();
	return raw === '1' || raw === 'true';
}

function getPathValue(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
	if (platform === 'win32') {
		const key = Object.keys(env).find((k) => /^path$/i.test(k));
		return key ? (env[key] ?? '') : '';
	}
	return env.PATH ?? '';
}

function normalizeDir(dir: string, platform: NodeJS.Platform): string {
	const resolved = path.resolve(dir).replace(/[\\/]+$/, '');
	return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isRunnableFile(filePath: string, platform: NodeJS.Platform): boolean {
	try {
		const stat = fs.statSync(filePath);
		if (!stat.isFile()) {
			return false;
		}
		if (platform !== 'win32') {
			fs.accessSync(filePath, fs.constants.X_OK);
		}
		return true;
	} catch {
		return false;
	}
}

function findRealExecutable(
	command: string,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform = process.platform
): string | undefined {
	const pathValue = getPathValue(env, platform);
	const sep = platform === 'win32' ? ';' : ':';
	const shimDir = env.OMVS_SHIM_DIR ? normalizeDir(env.OMVS_SHIM_DIR, platform) : undefined;

	const pathext =
		platform === 'win32'
			? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
					.split(';')
					.map((ext) => ext.trim())
					.filter((ext) => ext.length > 0)
			: [''];

	const hasExplicitExt = platform === 'win32' && path.extname(command).length > 0;
	const candidateNames =
		platform === 'win32'
			? hasExplicitExt
				? [command]
				: pathext.map((ext) => `${command}${ext}`)
			: [command];

	for (const rawDir of pathValue.split(sep)) {
		const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
		if (!dir) {
			continue;
		}
		if (shimDir && normalizeDir(dir, platform) === shimDir) {
			continue;
		}

		for (const candidateName of candidateNames) {
			const candidate = path.join(dir, candidateName);
			if (isRunnableFile(candidate, platform)) {
				return candidate;
			}
		}
	}

	return undefined;
}

function postIntercept(
	port: number,
	token: string,
	payload: { tabId: string; command: string; cwd: string; args: string[] }
): Promise<boolean> {
	return new Promise((resolve) => {
		const body = JSON.stringify(payload);
		let settled = false;
		const finish = (accepted: boolean) => {
			if (!settled) {
				settled = true;
				resolve(accepted);
			}
		};

		const req = http.request(
			{
				host: '127.0.0.1',
				port,
				path: '/launch',
				method: 'POST',
				headers: {
					'Content-Type': 'application/json; charset=utf-8',
					'Content-Length': Buffer.byteLength(body, 'utf8'),
					Authorization: `Bearer ${token}`,
				},
				timeout: INTERCEPT_TIMEOUT_MS,
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on('data', (chunk: Buffer) => chunks.push(chunk));
				res.on('end', () => {
					if (res.statusCode !== 200) {
						finish(false);
						return;
					}
					try {
						const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
							accepted?: unknown;
						};
						finish(parsed.accepted === true);
					} catch {
						finish(false);
					}
				});
			}
		);

		req.on('timeout', () => {
			req.destroy();
			finish(false);
		});
		req.on('error', () => {
			finish(false);
		});

		req.write(body);
		req.end();
	});
}

function runPassthrough(command: string, args: string[]): number {
	const realBin = findRealExecutable(command, process.env, process.platform);
	if (!realBin) {
		process.stderr.write(`${command}: command not found\n`);
		return 127;
	}

	const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
	delete cleanEnv.ELECTRON_RUN_AS_NODE;

	const needsShellOnWindows =
		process.platform === 'win32' && /\.(cmd|bat)$/i.test(realBin);

	const result = childProcess.spawnSync(realBin, args, {
		stdio: 'inherit',
		env: cleanEnv,
		shell: needsShellOnWindows,
	});

	if (result.error) {
		process.stderr.write(`${command}: ${result.error.message}\n`);
		return 1;
	}

	return result.status ?? (result.signal ? 1 : 0);
}

async function main(): Promise<void> {
	const command = process.argv[2];
	const args = process.argv.slice(3);

	if (!command) {
		process.exit(1);
	}

	const portRaw = process.env.OMVS_IPC_PORT;
	const token = process.env.OMVS_IPC_TOKEN;
	const tabId = process.env.OMVS_TAB_ID;
	const port = portRaw ? Number.parseInt(portRaw, 10) : NaN;

	const canIntercept =
		!isPlainBypassEnabled(process.env) &&
		Number.isInteger(port) &&
		port > 0 &&
		Boolean(token) &&
		Boolean(tabId) &&
		shouldInterceptCommandArgs(command, args);

	if (canIntercept && token && tabId) {
		const accepted = await postIntercept(port, token, {
			tabId,
			command,
			cwd: process.cwd(),
			args,
		});
		if (accepted) {
			process.exit(0);
		}
	}

	const exitCode = runPassthrough(command, args);
	process.exit(exitCode);
}

void main();
