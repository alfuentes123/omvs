import * as fs from 'node:fs';
import * as path from 'node:path';

export interface ShimInstallInfo {
	readonly shimDir: string;
	readonly shimScriptPath: string;
	readonly nodeBin: string;
	readonly useElectronNode: boolean;
}

const VALID_COMMAND_NAME_RE = /^[A-Za-z0-9._-]+$/;

function getPathValue(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
	if (platform === 'win32') {
		const key = Object.keys(env).find((k) => /^path$/i.test(k));
		return key ? (env[key] ?? '') : '';
	}
	return env.PATH ?? '';
}

function isFileExecutable(filePath: string, platform: NodeJS.Platform): boolean {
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

export function resolveConsoleNodeBinary(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
	fallbackExecPath: string = process.execPath,
	excludeDir?: string
): { nodeBin: string; useElectronNode: boolean } {
	const pathValue = getPathValue(env, platform);
	const sep = platform === 'win32' ? ';' : ':';
	const fileName = platform === 'win32' ? 'node.exe' : 'node';
	const normalizedExclude = excludeDir
		? platform === 'win32'
			? path.resolve(excludeDir).toLowerCase()
			: path.resolve(excludeDir)
		: undefined;

	for (const rawDir of pathValue.split(sep)) {
		const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
		if (!dir) {
			continue;
		}
		const resolvedDir = path.resolve(dir);
		if (normalizedExclude) {
			const comparable = platform === 'win32' ? resolvedDir.toLowerCase() : resolvedDir;
			if (comparable === normalizedExclude) {
				continue;
			}
		}

		const candidate = path.join(resolvedDir, fileName);
		if (isFileExecutable(candidate, platform)) {
			return { nodeBin: candidate, useElectronNode: false };
		}
	}

	return { nodeBin: fallbackExecPath, useElectronNode: true };
}

function createWindowsCmdShim(commandName: string): string {
	return [
		'@echo off',
		'setlocal',
		'if "%OMVS_SHIM_USE_ELECTRON%"=="1" set "ELECTRON_RUN_AS_NODE=1"',
		`"%OMVS_NODE_BIN%" "%OMVS_SHIM_SCRIPT%" ${commandName} %*`,
		'exit /b %ERRORLEVEL%',
		'',
	].join('\r\n');
}

function createPosixShellShim(commandName: string): string {
	return [
		'#!/bin/sh',
		'if [ "$OMVS_SHIM_USE_ELECTRON" = "1" ]; then',
		`  ELECTRON_RUN_AS_NODE=1 exec "$OMVS_NODE_BIN" "$OMVS_SHIM_SCRIPT" ${commandName} "$@"`,
		'fi',
		`exec "$OMVS_NODE_BIN" "$OMVS_SHIM_SCRIPT" ${commandName} "$@"`,
		'',
	].join('\n');
}

export class ShimManager {
	private cachedNodeResolution: { nodeBin: string; useElectronNode: boolean } | undefined;

	public ensureShims(
		storageDir: string,
		shimScriptPath: string,
		commandNames: readonly string[],
		platform: NodeJS.Platform = process.platform
	): ShimInstallInfo | undefined {
		const shimDir = path.join(storageDir, 'shims');

		try {
			fs.mkdirSync(shimDir, { recursive: true });
		} catch (err) {
			console.warn('[OMVS] Failed to create shim directory:', err);
			return undefined;
		}

		if (!this.cachedNodeResolution) {
			this.cachedNodeResolution = resolveConsoleNodeBinary(
				process.env,
				platform,
				process.execPath,
				shimDir
			);
		}

		try {
			for (const commandName of commandNames) {
				if (!VALID_COMMAND_NAME_RE.test(commandName)) {
					continue;
				}

				if (platform === 'win32') {
					const cmdPath = path.join(shimDir, `${commandName}.cmd`);
					fs.writeFileSync(cmdPath, createWindowsCmdShim(commandName), 'utf8');

					// Also write extensionless POSIX shell script for Git Bash / MSYS2 users on Windows.
					const shPath = path.join(shimDir, commandName);
					fs.writeFileSync(shPath, createPosixShellShim(commandName), 'utf8');
				} else {
					const shPath = path.join(shimDir, commandName);
					fs.writeFileSync(shPath, createPosixShellShim(commandName), {
						encoding: 'utf8',
						mode: 0o755,
					});
					fs.chmodSync(shPath, 0o755);
				}
			}
		} catch (err) {
			console.warn('[OMVS] Failed to write command shims:', err);
			return undefined;
		}

		return {
			shimDir,
			shimScriptPath,
			nodeBin: this.cachedNodeResolution.nodeBin,
			useElectronNode: this.cachedNodeResolution.useElectronNode,
		};
	}
}
