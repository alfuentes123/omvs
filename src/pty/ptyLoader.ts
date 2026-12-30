import { createRequire } from 'node:module';
import * as path from 'node:path';
import type { Worker as NodeWorker, WorkerOptions } from 'node:worker_threads';

export interface PtyDisposable {
	dispose(): void;
}

export interface PtyExitEvent {
	exitCode: number;
	signal?: number;
}

export interface PtySpawnOptions {
	name?: string;
	cols?: number;
	rows?: number;
	cwd?: string;
	env?: Record<string, string>;
}

export interface PtyProcess {
	readonly pid: number;
	write(data: string): void;
	resize(columns: number, rows: number): void;
	kill(signal?: string): void;
	onData(listener: (data: string) => void): PtyDisposable;
	onExit(listener: (event: PtyExitEvent) => void): PtyDisposable;
}

export interface NodePtyModule {
	spawn(file: string, args: string[] | string, options: PtySpawnOptions): PtyProcess;
}

const cachedByAppRoot = new Map<string, NodePtyModule>();

export function getNodePtyCandidatePaths(appRoot: string): string[] {
	return [
		path.join(appRoot, 'node_modules', 'node-pty'),
		path.join(appRoot, 'node_modules.asar.unpacked', 'node-pty'),
		path.join(appRoot, 'node_modules.asar', 'node-pty'),
	];
}

function isNodePtyModule(value: unknown): value is NodePtyModule {
	return (
		typeof value === 'object' &&
		value !== null &&
		typeof (value as Partial<NodePtyModule>).spawn === 'function'
	);
}

/**
 * On Windows, VS Code's bundled `node-pty` creates an internal `worker_threads.Worker`
 * (`conoutSocketWorker.js`) without passing `execArgv`. Inside an F5 Extension
 * Development Host (`--inspect-brk=...`), the worker inherits `--inspect-brk`, pauses
 * before connecting to the ConPTY output pipe, and times out after 5s with exit code -1.
 * Temporarily pass an empty `execArgv` for the synchronous `spawn()` call.
 */
function wrapWindowsSafeSpawn(
	rawModule: NodePtyModule,
	runtimeRequire: NodeJS.Require
): NodePtyModule {
	if (process.platform !== 'win32') {
		return rawModule;
	}

	return {
		spawn(file: string, args: string[] | string, options: PtySpawnOptions): PtyProcess {
			const workerThreads = runtimeRequire('worker_threads') as {
				Worker: typeof NodeWorker;
			};
			const descriptor = Object.getOwnPropertyDescriptor(workerThreads, 'Worker');
			if (!descriptor?.writable) {
				return rawModule.spawn(file, args, options);
			}

			const OriginalWorker = workerThreads.Worker;
			class CleanExecArgvWorker extends OriginalWorker {
				constructor(filename: string | URL, workerOptions?: WorkerOptions) {
					super(filename, {
						...workerOptions,
						execArgv: workerOptions?.execArgv ?? [],
					});
				}
			}

			workerThreads.Worker = CleanExecArgvWorker;
			try {
				return rawModule.spawn(file, args, options);
			} finally {
				workerThreads.Worker = OriginalWorker;
			}
		},
	};
}

/**
 * Dynamically loads the host editor's bundled `node-pty` module so we avoid
 * bundling native C++ binaries or hitting Electron ABI mismatches across
 * VS Code, Cursor, Antigravity, and VSCodium.
 */
export function loadNodePty(appRoot: string): NodePtyModule {
	const cached = cachedByAppRoot.get(appRoot);
	if (cached) {
		return cached;
	}

	const runtimeRequire = createRequire(__filename);
	const candidates = [...getNodePtyCandidatePaths(appRoot), 'node-pty'];
	const errors: string[] = [];

	for (const candidate of candidates) {
		try {
			const loaded: unknown = runtimeRequire(candidate);
			if (isNodePtyModule(loaded)) {
				const wrapped = wrapWindowsSafeSpawn(loaded, runtimeRequire);
				cachedByAppRoot.set(appRoot, wrapped);
				return wrapped;
			}
			errors.push(`${candidate}: module did not export spawn()`);
		} catch (err) {
			const detail = err instanceof Error ? err.message : String(err);
			errors.push(`${candidate}: ${detail}`);
		}
	}

	throw new Error(
		`Unable to load native node-pty from host editor (appRoot="${appRoot}").\nTried:\n- ${errors.join('\n- ')}`
	);
}
