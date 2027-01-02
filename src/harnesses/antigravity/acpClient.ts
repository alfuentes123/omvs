import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const CLOSE_REQUEST_TIMEOUT_MS = 1_500;
const GRACEFUL_EXIT_TIMEOUT_MS = 2_000;
const MAX_STDERR_BYTES = 4_096;

export const ACP_ERR_AUTH_REQUIRED = -32000;
export const ACP_ERR_RESOURCE_NOT_FOUND = -32002;

export class AcpRpcError extends Error {
	constructor(
		message: string,
		public readonly code: number | string,
		public readonly data?: unknown
	) {
		super(message);
		this.name = 'AcpRpcError';
	}
}

export type AcpServerRequestHandler = (
	id: number | string,
	method: string,
	params: unknown
) => Promise<unknown>;

export type AcpNotificationListener = (method: string, params: unknown) => void;
export type AcpExitListener = (code: number | null, signal: NodeJS.Signals | null) => void;

export interface AcpClientOptions {
	readonly cwd: string;
	readonly executablePath?: string;
	readonly spawnCommand?: string;
	readonly spawnArgs?: readonly string[];
	readonly env?: NodeJS.ProcessEnv;
	readonly platform?: NodeJS.Platform;
}

interface PendingRequest {
	readonly resolve: (value: unknown) => void;
	readonly reject: (error: Error) => void;
	readonly timer?: ReturnType<typeof setTimeout>;
}

function getPathKeyAndValue(
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform
): { key: string; value: string } {
	if (platform === 'win32') {
		const key = Object.keys(env).find((k) => /^path$/i.test(k)) ?? 'Path';
		return { key, value: env[key] ?? '' };
	}
	return { key: 'PATH', value: env.PATH ?? '' };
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

function findBinaryOnPath(
	binaryNames: readonly string[],
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform
): string | undefined {
	const { value: pathValue } = getPathKeyAndValue(env, platform);
	const sep = platform === 'win32' ? ';' : ':';
	const shimDir = env.OMVS_SHIM_DIR ? normalizeDir(env.OMVS_SHIM_DIR, platform) : undefined;

	for (const rawDir of pathValue.split(sep)) {
		const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
		if (!dir) {
			continue;
		}
		if (shimDir && normalizeDir(dir, platform) === shimDir) {
			continue;
		}
		for (const name of binaryNames) {
			const candidate = path.join(dir, name);
			if (isRunnableFile(candidate, platform)) {
				return candidate;
			}
		}
	}

	return undefined;
}

export function resolveAcpExecutablePath(
	defaultCommand: string,
	configuredPath?: string,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform
): string {
	const trimmed = configuredPath?.trim();
	if (trimmed) {
		return trimmed;
	}

	const names =
		platform === 'win32'
			? [`${defaultCommand}.exe`, `${defaultCommand}.cmd`, `${defaultCommand}.bat`, defaultCommand]
			: [defaultCommand];

	const direct = findBinaryOnPath(names, env, platform);
	if (direct) {
		return direct;
	}

	return defaultCommand;
}

export function resolveAntigravityExecutablePath(
	configuredPath?: string,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform
): string {
	return resolveAcpExecutablePath('agy', configuredPath, env, platform);
}

export function resolveOpenCodeExecutablePath(
	configuredPath?: string,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform
): string {
	return resolveAcpExecutablePath('opencode', configuredPath, env, platform);
}

function buildCleanBackendEnv(
	baseEnv: NodeJS.ProcessEnv,
	platform: NodeJS.Platform
): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...baseEnv };
	delete env.ELECTRON_RUN_AS_NODE;
	delete env.VSCODE_INSPECTOR_OPTIONS;

	const shimDir = env.OMVS_SHIM_DIR ? normalizeDir(env.OMVS_SHIM_DIR, platform) : undefined;
	if (shimDir) {
		const { key, value } = getPathKeyAndValue(env, platform);
		const sep = platform === 'win32' ? ';' : ':';
		const filtered = value
			.split(sep)
			.filter((entry) => {
				const trimmed = entry.trim().replace(/^"(.*)"$/, '$1');
				return trimmed.length > 0 && normalizeDir(trimmed, platform) !== shimDir;
			})
			.join(sep);
		env[key] = filtered;
	}

	return env;
}

export class AcpClient {
	private child: childProcess.ChildProcess | undefined;
	private stdoutBuffer = '';
	private stderrTail = '';
	private nextRequestId = 0;
	private readonly pending = new Map<string, PendingRequest>();
	private serverRequestHandler: AcpServerRequestHandler | undefined;
	private readonly notificationListeners = new Set<AcpNotificationListener>();
	private readonly exitListeners = new Set<AcpExitListener>();
	private closed = false;
	private exited = false;
	private exitPromise: Promise<void> | undefined;
	private resolveExitPromise: (() => void) | undefined;

	constructor(private readonly options: AcpClientOptions) {}

	public get isAlive(): boolean {
		return Boolean(this.child && !this.exited && !this.closed);
	}

	public getStderrTail(): string {
		return this.stderrTail.trim();
	}

	public setServerRequestHandler(handler: AcpServerRequestHandler | undefined): void {
		this.serverRequestHandler = handler;
	}

	public onNotification(listener: AcpNotificationListener): () => void {
		this.notificationListeners.add(listener);
		return () => {
			this.notificationListeners.delete(listener);
		};
	}

	public onExit(listener: AcpExitListener): () => void {
		this.exitListeners.add(listener);
		return () => {
			this.exitListeners.delete(listener);
		};
	}

	public async start(): Promise<void> {
		if (this.child) {
			return;
		}
		if (this.closed) {
			throw new Error('Cannot start a closed AcpClient.');
		}

		const platform = this.options.platform ?? process.platform;
		const env = buildCleanBackendEnv(this.options.env ?? process.env, platform);
		const command =
			this.options.spawnCommand ??
			resolveAntigravityExecutablePath(this.options.executablePath, env, platform);
		const args = this.options.spawnArgs ? [...this.options.spawnArgs] : ['acp'];

		const needsShellOnWindows = platform === 'win32' && /\.(cmd|bat)$/i.test(command);

		this.exitPromise = new Promise<void>((resolve) => {
			this.resolveExitPromise = resolve;
		});

		const child = childProcess.spawn(command, args, {
			cwd: this.options.cwd,
			env,
			stdio: ['pipe', 'pipe', 'pipe'],
			windowsHide: true,
			shell: needsShellOnWindows,
		});

		this.child = child;
		this.exited = false;

		const spawnReady = new Promise<void>((resolve, reject) => {
			const onSpawn = () => {
				child.off('error', onEarlyError);
				resolve();
			};
			const onEarlyError = (err: Error) => {
				child.off('spawn', onSpawn);
				this.exited = true;
				this.resolveExitPromise?.();
				reject(err);
			};
			child.once('spawn', onSpawn);
			child.once('error', onEarlyError);
		});

		child.stdout?.setEncoding('utf8');
		child.stdout?.on('data', (chunk: string) => {
			this.handleStdoutChunk(chunk);
		});

		child.stderr?.setEncoding('utf8');
		child.stderr?.on('data', (chunk: string) => {
			this.appendStderr(chunk);
		});

		child.on('exit', (code, signal) => {
			this.exited = true;
			this.rejectAllPending(
				new Error(
					`agy acp exited unexpectedly (code=${String(code)}, signal=${String(signal)}).`
				)
			);
			this.resolveExitPromise?.();
			for (const listener of this.exitListeners) {
				try {
					listener(code, signal);
				} catch {
					// Isolate exit listener errors.
				}
			}
		});

		child.on('error', (err) => {
			this.rejectAllPending(err);
		});

		await spawnReady;
	}

	/**
	 * Sends a JSON-RPC request. Pass `timeoutMs = 0` for long-running requests
	 * such as `session/prompt`, `session/load`, or `authenticate`.
	 */
	public request<TResponse = unknown>(
		method: string,
		params: unknown = {},
		timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS
	): Promise<TResponse> {
		if (!this.child || !this.child.stdin || this.exited || this.closed) {
			return Promise.reject(new Error(`agy acp is not running (method=${method}).`));
		}

		const id = ++this.nextRequestId;
		const key = String(id);
		const payload = JSON.stringify({
			jsonrpc: '2.0',
			id,
			method,
			params,
		});

		return new Promise<TResponse>((resolve, reject) => {
			const timer =
				timeoutMs > 0
					? setTimeout(() => {
							this.pending.delete(key);
							reject(new Error(`Timed out waiting for agy acp response to "${method}".`));
						}, timeoutMs)
					: undefined;

			this.pending.set(key, {
				resolve: resolve as (value: unknown) => void,
				reject,
				timer,
			});

			this.writeLine(payload).catch((err: unknown) => {
				const pending = this.pending.get(key);
				if (pending) {
					this.pending.delete(key);
					if (pending.timer) {
						clearTimeout(pending.timer);
					}
					pending.reject(err instanceof Error ? err : new Error(String(err)));
				}
			});
		});
	}

	public notify(method: string, params: unknown = {}): void {
		if (!this.child || !this.child.stdin || this.exited || this.closed) {
			return;
		}
		const payload = JSON.stringify({
			jsonrpc: '2.0',
			method,
			params,
		});
		void this.writeLine(payload).catch(() => {
			// Ignore broken pipe during shutdown.
		});
	}

	public async close(sessionId?: string, supportsClose = false): Promise<void> {
		if (this.closed) {
			return;
		}

		const child = this.child;
		if (!child || this.exited) {
			this.closed = true;
			this.rejectAllPending(new Error('agy acp client closed.'));
			return;
		}

		if (sessionId && supportsClose) {
			try {
				await this.request('session/close', { sessionId }, CLOSE_REQUEST_TIMEOUT_MS);
			} catch {
				// Best-effort graceful session close.
			}
		}

		this.closed = true;
		this.rejectAllPending(new Error('agy acp client closed.'));

		try {
			child.stdin?.end();
		} catch {
			// Ignore stdin close errors.
		}

		await this.waitForExitOrKill(child);
	}

	private async waitForExitOrKill(child: childProcess.ChildProcess): Promise<void> {
		if (this.exited) {
			return;
		}

		const exitWait = this.exitPromise ?? Promise.resolve();
		let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
		const timeoutPromise = new Promise<'timeout'>((resolve) => {
			timeoutHandle = setTimeout(() => resolve('timeout'), GRACEFUL_EXIT_TIMEOUT_MS);
		});

		const outcome = await Promise.race([
			exitWait.then(() => 'exited' as const),
			timeoutPromise,
		]);
		clearTimeout(timeoutHandle);

		if (outcome === 'exited' || this.exited) {
			return;
		}

		const pid = child.pid;
		const platform = this.options.platform ?? process.platform;
		if (pid !== undefined && platform === 'win32') {
			await new Promise<void>((resolve) => {
				const killer = childProcess.spawn('taskkill', ['/T', '/F', '/PID', String(pid)], {
					stdio: 'ignore',
					windowsHide: true,
				});
				killer.once('exit', () => resolve());
				killer.once('error', () => {
					try {
						child.kill();
					} catch {
						// Ignore fallback kill errors.
					}
					resolve();
				});
			});
		} else {
			try {
				child.kill('SIGKILL');
			} catch {
				// Ignore kill errors.
			}
		}
	}

	private writeLine(line: string): Promise<void> {
		const stdin = this.child?.stdin;
		if (!stdin || stdin.destroyed || !stdin.writable) {
			return Promise.reject(new Error('agy acp stdin is not writable.'));
		}

		return new Promise<void>((resolve, reject) => {
			stdin.write(`${line}\n`, 'utf8', (err) => {
				if (err) {
					reject(err);
				} else {
					resolve();
				}
			});
		});
	}

	private appendStderr(chunk: string): void {
		this.stderrTail += chunk;
		if (this.stderrTail.length > MAX_STDERR_BYTES) {
			this.stderrTail = this.stderrTail.slice(this.stderrTail.length - MAX_STDERR_BYTES);
		}
	}

	private handleStdoutChunk(chunk: string): void {
		this.stdoutBuffer += chunk;
		let newlineIndex = this.stdoutBuffer.indexOf('\n');
		while (newlineIndex !== -1) {
			const rawLine = this.stdoutBuffer.slice(0, newlineIndex).replace(/\r$/, '').trim();
			this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
			if (rawLine.length > 0) {
				this.handleJsonLine(rawLine);
			}
			newlineIndex = this.stdoutBuffer.indexOf('\n');
		}
	}

	private handleJsonLine(line: string): void {
		let message: Record<string, unknown>;
		try {
			const parsed: unknown = JSON.parse(line);
			if (typeof parsed !== 'object' || parsed === null) {
				return;
			}
			message = parsed as Record<string, unknown>;
		} catch {
			return;
		}

		const hasId =
			'id' in message && (typeof message.id === 'string' || typeof message.id === 'number');
		const hasMethod = typeof message.method === 'string';

		if (hasId && hasMethod) {
			void this.handleIncomingServerRequest(
				message.id as number | string,
				message.method as string,
				message.params
			);
			return;
		}

		if (hasId && ('result' in message || 'error' in message)) {
			const key = String(message.id);
			const pending = this.pending.get(key);
			if (!pending) {
				return;
			}
			this.pending.delete(key);
			if (pending.timer) {
				clearTimeout(pending.timer);
			}

			if ('error' in message && message.error && typeof message.error === 'object') {
				const errObj = message.error as Record<string, unknown>;
				const errMessage =
					typeof errObj.message === 'string' ? errObj.message : 'Unknown ACP RPC error';
				const errCode =
					typeof errObj.code === 'number' || typeof errObj.code === 'string'
						? errObj.code
						: -32603;
				pending.reject(new AcpRpcError(errMessage, errCode, errObj.data));
			} else {
				pending.resolve(message.result);
			}
			return;
		}

		if (hasMethod) {
			for (const listener of this.notificationListeners) {
				try {
					listener(message.method as string, message.params);
				} catch {
					// Isolate notification listener failures.
				}
			}
		}
	}

	private async handleIncomingServerRequest(
		id: number | string,
		method: string,
		params: unknown
	): Promise<void> {
		if (!this.serverRequestHandler) {
			const response = JSON.stringify({
				jsonrpc: '2.0',
				id,
				error: {
					code: -32601,
					message: `No handler registered for ACP request "${method}".`,
				},
			});
			void this.writeLine(response).catch(() => {});
			return;
		}

		try {
			const result = await this.serverRequestHandler(id, method, params);
			if (this.closed || this.exited) {
				return;
			}
			const response = JSON.stringify({
				jsonrpc: '2.0',
				id,
				result,
			});
			void this.writeLine(response).catch(() => {});
		} catch (err) {
			if (this.closed || this.exited) {
				return;
			}
			const message = err instanceof Error ? err.message : String(err);
			const response = JSON.stringify({
				jsonrpc: '2.0',
				id,
				error: {
					code: -32603,
					message,
				},
			});
			void this.writeLine(response).catch(() => {});
		}
	}

	private rejectAllPending(error: Error): void {
		for (const [key, pending] of this.pending.entries()) {
			this.pending.delete(key);
			if (pending.timer) {
				clearTimeout(pending.timer);
			}
			pending.reject(error);
		}
	}
}
