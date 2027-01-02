import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { OmpExtensionUiResponse, OmpRpcEvent, OmpRpcResponse } from './ompWireTypes';

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const READY_TIMEOUT_MS = 15_000;
const GRACEFUL_EXIT_TIMEOUT_MS = 2_000;
const MAX_STDERR_BYTES = 4_096;

export class OmpRpcError extends Error {
	constructor(
		message: string,
		public readonly command: string
	) {
		super(message);
		this.name = 'OmpRpcError';
	}
}

export type OmpEventListener = (event: OmpRpcEvent) => void;
export type OmpExitListener = (code: number | null, signal: NodeJS.Signals | null) => void;

export interface OmpRpcClientOptions {
	readonly cwd: string;
	readonly executablePath?: string;
	readonly spawnCommand?: string;
	readonly spawnArgs?: readonly string[];
	readonly env?: NodeJS.ProcessEnv;
	readonly platform?: NodeJS.Platform;
}

export interface OmpRpcReadyInfo {
	readonly protocolVersion?: number;
	readonly supportedProtocolVersions?: number[];
	readonly supportsBashExcludeFromContext?: boolean;
}

interface PendingRequest {
	readonly command: string;
	readonly resolve: (value: unknown) => void;
	readonly reject: (error: Error) => void;
	readonly timer?: NodeJS.Timeout;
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

export function resolveOmpExecutablePath(
	configuredPath?: string,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform
): string {
	const trimmed = configuredPath?.trim();
	if (trimmed) {
		return trimmed;
	}

	const names =
		platform === 'win32' ? ['omp.exe', 'omp.cmd', 'omp.bat', 'omp'] : ['omp'];

	const direct = findBinaryOnPath(names, env, platform);
	if (direct) {
		return direct;
	}

	return 'omp';
}

function buildCleanBackendEnv(
	baseEnv: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
	preserveRunAsNode: boolean
): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...baseEnv };
	if (!preserveRunAsNode) {
		delete env.ELECTRON_RUN_AS_NODE;
	}
	delete env.VSCODE_INSPECTOR_OPTIONS;
	env.OMVS_PLAIN = '1';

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

export class OmpRpcClient {
	private child: childProcess.ChildProcess | undefined;
	private stdoutBuffer = '';
	private stderrTail = '';
	private nextRequestId = 0;
	private readonly pending = new Map<string, PendingRequest>();
	private readonly eventListeners = new Set<OmpEventListener>();
	private readonly exitListeners = new Set<OmpExitListener>();
	private closed = false;
	private exited = false;
	private exitPromise: Promise<void> | undefined;
	private resolveExitPromise: (() => void) | undefined;
	private resolveReadyPromise: ((info: OmpRpcReadyInfo) => void) | undefined;
	private rejectReadyPromise: ((error: Error) => void) | undefined;
	private readySettled = false;

	constructor(private readonly options: OmpRpcClientOptions) {}

	public get isAlive(): boolean {
		return Boolean(this.child && !this.exited && !this.closed);
	}

	public getStderrTail(): string {
		return this.stderrTail.trim();
	}

	public onEvent(listener: OmpEventListener): () => void {
		this.eventListeners.add(listener);
		return () => {
			this.eventListeners.delete(listener);
		};
	}

	public onExit(listener: OmpExitListener): () => void {
		this.exitListeners.add(listener);
		return () => {
			this.exitListeners.delete(listener);
		};
	}

	public async start(): Promise<OmpRpcReadyInfo> {
		if (this.child) {
			return {};
		}
		if (this.closed) {
			throw new Error('Cannot start a closed OmpRpcClient.');
		}

		const platform = this.options.platform ?? process.platform;
		const preserveRunAsNode = this.options.env?.ELECTRON_RUN_AS_NODE !== undefined;
		const env = buildCleanBackendEnv(
			this.options.env ?? process.env,
			platform,
			preserveRunAsNode
		);
		const command =
			this.options.spawnCommand ??
			resolveOmpExecutablePath(this.options.executablePath, env, platform);
		const args = this.options.spawnArgs ? [...this.options.spawnArgs] : ['--mode', 'rpc-ui'];

		const needsShellOnWindows = platform === 'win32' && /\.(cmd|bat)$/i.test(command);

		this.exitPromise = new Promise<void>((resolve) => {
			this.resolveExitPromise = resolve;
		});

		this.readySettled = false;
		const readyPromise = new Promise<OmpRpcReadyInfo>((resolve, reject) => {
			const timer = setTimeout(() => {
				if (!this.readySettled) {
					this.readySettled = true;
					// Older or custom builds might not emit an explicit `ready` frame; allow handshake to proceed.
					resolve({});
				}
			}, READY_TIMEOUT_MS);

			this.resolveReadyPromise = (info) => {
				if (this.readySettled) {
					return;
				}
				this.readySettled = true;
				clearTimeout(timer);
				resolve(info);
			};

			this.rejectReadyPromise = (error) => {
				if (this.readySettled) {
					return;
				}
				this.readySettled = true;
				clearTimeout(timer);
				reject(error);
			};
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
				this.rejectReadyPromise?.(err);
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
			const exitErr = new Error(
				`omp rpc-ui exited unexpectedly (code=${String(code)}, signal=${String(signal)}).`
			);
			this.rejectReadyPromise?.(exitErr);
			this.rejectAllPending(exitErr);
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
			this.rejectReadyPromise?.(err);
			this.rejectAllPending(err);
		});

		await spawnReady;
		return readyPromise;
	}

	/**
	 * Sends an OMP RPC command and waits for its correlated `response` frame.
	 * Pass `timeoutMs = 0` for long-running commands such as `bash` or `compact`.
	 */
	public sendCommand<TResponse = unknown>(
		command: { type: string; [key: string]: unknown },
		timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS
	): Promise<TResponse> {
		if (!this.child || !this.child.stdin || this.exited || this.closed) {
			return Promise.reject(new Error(`omp rpc-ui is not running (command=${command.type}).`));
		}

		const id = `omvs-omp-${++this.nextRequestId}`;
		const payload = JSON.stringify({
			...command,
			id,
		});

		return new Promise<TResponse>((resolve, reject) => {
			const timer =
				timeoutMs > 0
					? setTimeout(() => {
							this.pending.delete(id);
							reject(
								new Error(`Timed out waiting for omp rpc-ui response to "${command.type}".`)
							);
						}, timeoutMs)
					: undefined;

			this.pending.set(id, {
				command: command.type,
				resolve: resolve as (value: unknown) => void,
				reject,
				timer,
			});

			void this.writeLine(payload).catch((err) => {
				const pending = this.pending.get(id);
				if (pending) {
					this.pending.delete(id);
					clearTimeout(pending.timer);
					reject(err instanceof Error ? err : new Error(String(err)));
				}
			});
		});
	}

	public sendExtensionUiResponse(response: OmpExtensionUiResponse): Promise<void> {
		if (!this.child || !this.child.stdin || this.exited || this.closed) {
			return Promise.resolve();
		}
		return this.writeLine(JSON.stringify(response));
	}

	public async dispose(): Promise<void> {
		if (this.closed) {
			return;
		}
		this.closed = true;
		const closeErr = new Error('OmpRpcClient disposed.');
		this.rejectReadyPromise?.(closeErr);
		this.rejectAllPending(closeErr);

		const child = this.child;
		if (!child || this.exited) {
			return;
		}

		try {
			child.stdin?.end();
		} catch {
			// Ignore stdin close error.
		}

		const exitedGracefully = await this.waitForExit(GRACEFUL_EXIT_TIMEOUT_MS);
		if (!exitedGracefully && !this.exited) {
			await this.forceKillChild(child);
		}
	}

	private writeLine(jsonLine: string): Promise<void> {
		const stdin = this.child?.stdin;
		if (!stdin || stdin.destroyed || !stdin.writable) {
			return Promise.reject(new Error('omp rpc-ui stdin is not writable.'));
		}

		return new Promise<void>((resolve, reject) => {
			stdin.write(`${jsonLine}\n`, 'utf8', (err) => {
				if (err) {
					reject(err);
				} else {
					resolve();
				}
			});
		});
	}

	private waitForExit(timeoutMs: number): Promise<boolean> {
		if (this.exited || !this.exitPromise) {
			return Promise.resolve(true);
		}
		return new Promise<boolean>((resolve) => {
			const timer = setTimeout(() => resolve(false), timeoutMs);
			void this.exitPromise?.then(() => {
				clearTimeout(timer);
				resolve(true);
			});
		});
	}

	private async forceKillChild(child: childProcess.ChildProcess): Promise<void> {
		const pid = child.pid;
		if (!pid) {
			return;
		}

		if (process.platform === 'win32') {
			await new Promise<void>((resolve) => {
				const killer = childProcess.spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
					windowsHide: true,
					stdio: 'ignore',
				});
				killer.on('exit', () => resolve());
				killer.on('error', () => {
					try {
						child.kill('SIGKILL');
					} catch {
						// Ignore kill error.
					}
					resolve();
				});
			});
			return;
		}

		try {
			child.kill('SIGTERM');
		} catch {
			// Ignore kill error.
		}
		const exitedAfterTerm = await this.waitForExit(500);
		if (!exitedAfterTerm && !this.exited) {
			try {
				child.kill('SIGKILL');
			} catch {
				// Ignore kill error.
			}
		}
	}

	private appendStderr(chunk: string): void {
		this.stderrTail += chunk;
		if (this.stderrTail.length > MAX_STDERR_BYTES) {
			this.stderrTail = this.stderrTail.slice(-MAX_STDERR_BYTES);
		}
	}

	private handleStdoutChunk(chunk: string): void {
		this.stdoutBuffer += chunk;

		let newlineIndex = this.stdoutBuffer.indexOf('\n');
		while (newlineIndex !== -1) {
			const line = this.stdoutBuffer.slice(0, newlineIndex).replace(/\r$/, '');
			this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
			if (line.trim().length > 0) {
				this.handleIncomingLine(line);
			}
			newlineIndex = this.stdoutBuffer.indexOf('\n');
		}
	}

	private handleIncomingLine(line: string): void {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return;
		}

		if (!parsed || typeof parsed !== 'object') {
			return;
		}

		const event = parsed as OmpRpcEvent;
		if (typeof event.type !== 'string') {
			return;
		}

		if (event.type === 'ready') {
			const readyObj = event as OmpRpcReadyInfo & { type: 'ready' };
			this.resolveReadyPromise?.({
				protocolVersion: readyObj.protocolVersion,
				supportedProtocolVersions: readyObj.supportedProtocolVersions,
				supportsBashExcludeFromContext: readyObj.supportsBashExcludeFromContext,
			});
		}

		if (event.type === 'response') {
			const resp = event as OmpRpcResponse;
			if (typeof resp.id === 'string') {
				const pending = this.pending.get(resp.id);
				if (pending) {
					this.pending.delete(resp.id);
					clearTimeout(pending.timer);
					if (resp.success) {
						pending.resolve(resp.data);
					} else {
						pending.reject(
							new OmpRpcError(
								resp.error || `OMP RPC command "${pending.command}" failed`,
								pending.command
							)
						);
					}
					return;
				}
			}
		}

		for (const listener of this.eventListeners) {
			try {
				listener(event);
			} catch {
				// Isolate event listener errors.
			}
		}
	}

	private rejectAllPending(error: Error): void {
		for (const [key, pending] of this.pending.entries()) {
			this.pending.delete(key);
			clearTimeout(pending.timer);
			pending.reject(error);
		}
	}
}
