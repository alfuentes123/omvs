import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const STOP_REQUEST_TIMEOUT_MS = 1_500;
const GRACEFUL_EXIT_TIMEOUT_MS = 2_000;
const MAX_STDERR_BYTES = 4_096;

export class VibeRpcError extends Error {
	constructor(
		message: string,
		public readonly code: string | number,
		public readonly data?: unknown
	) {
		super(message);
		this.name = 'VibeRpcError';
	}
}

export type ServerRequestHandler = (
	id: number | string,
	method: string,
	params: unknown
) => Promise<unknown>;

export type NotificationListener = (method: string, params: unknown) => void;
export type ExitListener = (code: number | null, signal: NodeJS.Signals | null) => void;

export interface VibeAppServerClientOptions {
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
	readonly timer: ReturnType<typeof setTimeout>;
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

export function resolveVibeAppServerPath(
	configuredPath?: string,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform
): string {
	const trimmed = configuredPath?.trim();
	if (trimmed) {
		return trimmed;
	}

	const appServerNames =
		platform === 'win32'
			? ['vibe-app-server.exe', 'vibe-app-server.cmd', 'vibe-app-server.bat', 'vibe-app-server']
			: ['vibe-app-server'];

	const direct = findBinaryOnPath(appServerNames, env, platform);
	if (direct) {
		return direct;
	}

	// Check sibling of `vibe` on PATH.
	const vibeNames =
		platform === 'win32' ? ['vibe.exe', 'vibe.cmd', 'vibe.bat', 'vibe'] : ['vibe'];
	const vibeBin = findBinaryOnPath(vibeNames, env, platform);
	if (vibeBin) {
		const vibeDir = path.dirname(vibeBin);
		for (const name of appServerNames) {
			const sibling = path.join(vibeDir, name);
			if (isRunnableFile(sibling, platform)) {
				return sibling;
			}
		}
	}

	return 'vibe-app-server';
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

export class VibeAppServerClient {
	private child: childProcess.ChildProcess | undefined;
	private stdoutBuffer = '';
	private stderrTail = '';
	private nextRequestId = 0;
	private readonly pending = new Map<string, PendingRequest>();
	private serverRequestHandler: ServerRequestHandler | undefined;
	private readonly notificationListeners = new Set<NotificationListener>();
	private readonly exitListeners = new Set<ExitListener>();
	private closed = false;
	private exited = false;
	private exitPromise: Promise<void> | undefined;
	private resolveExitPromise: (() => void) | undefined;

	constructor(private readonly options: VibeAppServerClientOptions) {}

	public get isAlive(): boolean {
		return Boolean(this.child && !this.exited && !this.closed);
	}

	public getStderrTail(): string {
		return this.stderrTail.trim();
	}

	public setServerRequestHandler(handler: ServerRequestHandler | undefined): void {
		this.serverRequestHandler = handler;
	}

	public onNotification(listener: NotificationListener): () => void {
		this.notificationListeners.add(listener);
		return () => {
			this.notificationListeners.delete(listener);
		};
	}

	public onExit(listener: ExitListener): () => void {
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
			throw new Error('Cannot start a closed VibeAppServerClient.');
		}

		const platform = this.options.platform ?? process.platform;
		const env = buildCleanBackendEnv(this.options.env ?? process.env, platform);
		const command =
			this.options.spawnCommand ??
			resolveVibeAppServerPath(this.options.executablePath, env, platform);
		const args = this.options.spawnArgs ? [...this.options.spawnArgs] : [];

		this.exitPromise = new Promise<void>((resolve) => {
			this.resolveExitPromise = resolve;
		});

		const child = childProcess.spawn(command, args, {
			cwd: this.options.cwd,
			env,
			stdio: ['pipe', 'pipe', 'pipe'],
			windowsHide: true,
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
					`vibe-app-server exited unexpectedly (code=${String(code)}, signal=${String(signal)}).`
				)
			);
			this.resolveExitPromise?.();
			for (const listener of this.exitListeners) {
				try {
					listener(code, signal);
				} catch {
					// Ignore listener errors during exit notification.
				}
			}
		});

		child.on('error', (err) => {
			this.rejectAllPending(err);
		});

		await spawnReady;
	}

	public request<TResponse = unknown>(
		method: string,
		params: unknown = {},
		timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS
	): Promise<TResponse> {
		if (!this.child || !this.child.stdin || this.exited || this.closed) {
			return Promise.reject(new Error(`vibe-app-server is not running (method=${method}).`));
		}

		const id = `omvs-${++this.nextRequestId}`;
		const payload = JSON.stringify({
			jsonrpc: '2.0',
			id,
			method,
			params,
		});

		return new Promise<TResponse>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`Timed out waiting for vibe-app-server response to "${method}".`));
			}, timeoutMs);

			this.pending.set(id, {
				resolve: resolve as (value: unknown) => void,
				reject,
				timer,
			});

			this.writeLine(payload).catch((err: unknown) => {
				const pending = this.pending.get(id);
				if (pending) {
					this.pending.delete(id);
					clearTimeout(pending.timer);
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

	public async close(sessionId?: string): Promise<void> {
		if (this.closed) {
			return;
		}

		const child = this.child;
		if (!child || this.exited) {
			this.closed = true;
			this.rejectAllPending(new Error('vibe-app-server client closed.'));
			return;
		}

		if (sessionId) {
			try {
				await this.request('session/stop', { sessionId }, STOP_REQUEST_TIMEOUT_MS);
			} catch {
				// Best-effort graceful session stop.
			}
		}

		this.closed = true;
		this.rejectAllPending(new Error('vibe-app-server client closed.'));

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
			return Promise.reject(new Error('vibe-app-server stdin is not writable.'));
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

		const hasId = 'id' in message && (typeof message.id === 'string' || typeof message.id === 'number');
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
			clearTimeout(pending.timer);

			if ('error' in message && message.error && typeof message.error === 'object') {
				const errObj = message.error as Record<string, unknown>;
				const errMessage =
					typeof errObj.message === 'string' ? errObj.message : 'Unknown RPC error';
				const errCode =
					typeof errObj.code === 'string' || typeof errObj.code === 'number'
						? errObj.code
						: 'internal_error';
				pending.reject(new VibeRpcError(errMessage, errCode, errObj.data));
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
					code: 'method_not_found',
					message: `No handler registered for server request "${method}".`,
				},
			});
			void this.writeLine(response).catch(() => {});
			return;
		}

		try {
			const result = await this.serverRequestHandler(id, method, params);
			const response = JSON.stringify({
				jsonrpc: '2.0',
				id,
				result,
			});
			void this.writeLine(response).catch(() => {});
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			const response = JSON.stringify({
				jsonrpc: '2.0',
				id,
				error: {
					code: 'internal_error',
					message,
				},
			});
			void this.writeLine(response).catch(() => {});
		}
	}

	private rejectAllPending(error: Error): void {
		for (const [id, pending] of this.pending.entries()) {
			this.pending.delete(id);
			clearTimeout(pending.timer);
			pending.reject(error);
		}
	}
}
