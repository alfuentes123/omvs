import * as assert from 'node:assert';
import * as path from 'node:path';
import {
	appendLaunchOption,
	buildTerminalEnv,
	removeLaunchOptionAt,
	resolveShell,
	resolveTabCwd,
	resolveWorkspaceCwd,
	sanitizeDisabledHarnesses,
	sanitizeLaunchOptions,
	updateDisabledHarnesses,
} from '../pty/terminalEnvironment';
import { TerminalNumberPool } from '../terminalNumberPool';

suite('terminalEnvironment & TerminalNumberPool', () => {
	test('resolveWorkspaceCwd prefers active editor folder, then first workspace, then home', () => {
		assert.strictEqual(
			resolveWorkspaceCwd('/active', ['/ws1', '/ws2'], '/home'),
			'/active'
		);
		assert.strictEqual(
			resolveWorkspaceCwd(undefined, ['/ws1', '/ws2'], '/home'),
			'/ws1'
		);
		assert.strictEqual(resolveWorkspaceCwd(undefined, [], '/home'), '/home');
	});

	test('resolveTabCwd handles empty, absolute, and relative paths', () => {
		const base = path.resolve('workspace');
		assert.strictEqual(resolveTabCwd(base, undefined), base);
		assert.strictEqual(resolveTabCwd(base, '  '), base);
		assert.strictEqual(resolveTabCwd(base, 'sub/dir'), path.resolve(base, 'sub/dir'));
		const abs = path.resolve('other-dir');
		assert.strictEqual(resolveTabCwd(base, abs), abs);
	});

	test('resolveShell respects configured shell, vscode.env.shell, and platform defaults', () => {
		assert.deepStrictEqual(
			resolveShell({
				configuredShell: '/bin/zsh',
				configuredArgs: ['-l'],
				vscodeEnvShell: '/bin/bash',
				platform: 'linux',
			}),
			{ shell: '/bin/zsh', args: ['-l'] }
		);
		assert.deepStrictEqual(
			resolveShell({
				vscodeEnvShell: 'pwsh.exe',
				platform: 'win32',
			}),
			{ shell: 'pwsh.exe', args: [] }
		);
		assert.deepStrictEqual(
			resolveShell({
				platform: 'win32',
				env: {},
			}),
			{ shell: 'powershell.exe', args: [] }
		);
		assert.deepStrictEqual(
			resolveShell({
				platform: 'linux',
				env: { SHELL: '/usr/bin/fish' },
			}),
			{ shell: '/usr/bin/fish', args: [] }
		);
	});

	test('buildTerminalEnv strips Electron vars and preserves Windows Path casing when prepending shimDir', () => {
		const env = buildTerminalEnv(
			{
				Path: 'C:\\Windows\\System32;C:\\Users\\me\\bin',
				ELECTRON_RUN_AS_NODE: '1',
				VSCODE_INSPECTOR_OPTIONS: '{"port":9229}',
			},
			{
				shimDir: 'C:\\omvs\\shims',
				shimScriptPath: 'C:\\omvs\\dist\\shim.js',
				nodeBin: 'C:\\Program Files\\nodejs\\node.exe',
				useElectronNode: false,
				ipcPort: 54321,
				ipcToken: 'secret-token',
				tabId: 'tab-7',
				platform: 'win32',
			}
		);

		assert.strictEqual(env.ELECTRON_RUN_AS_NODE, undefined);
		assert.strictEqual(env.VSCODE_INSPECTOR_OPTIONS, undefined);
		assert.strictEqual(env.TERM, 'xterm-256color');
		assert.strictEqual(env.COLORTERM, 'truecolor');
		assert.strictEqual(env.TERM_PROGRAM, 'omvs');
		// Preserved "Path" casing and did NOT create a duplicate "PATH" key.
		assert.strictEqual(env.PATH, undefined);
		assert.strictEqual(env.Path, 'C:\\omvs\\shims;C:\\Windows\\System32;C:\\Users\\me\\bin');
		assert.strictEqual(env.OMVS_IPC_PORT, '54321');
		assert.strictEqual(env.OMVS_IPC_TOKEN, 'secret-token');
		assert.strictEqual(env.OMVS_TAB_ID, 'tab-7');
		assert.strictEqual(env.OMVS_SHIM_DIR, 'C:\\omvs\\shims');
		assert.strictEqual(env.OMVS_SHIM_SCRIPT, 'C:\\omvs\\dist\\shim.js');
		assert.strictEqual(env.OMVS_NODE_BIN, 'C:\\Program Files\\nodejs\\node.exe');
		assert.strictEqual(env.OMVS_SHIM_USE_ELECTRON, '0');
	});

	test('sanitizeLaunchOptions filters malformed entries and trims fields', () => {
		const options = sanitizeLaunchOptions([
			null,
			{ name: '   ', command: 'echo hi' },
			{ name: 'Missing cmd' },
			{
				name: ' Dev ',
				command: ' npm run dev ',
				cwd: ' packages/app ',
				shell: ' bash ',
				shellArgs: ['-l', 123],
			},
		]);

		assert.deepStrictEqual(options, [
			{
				name: 'Dev',
				command: 'npm run dev',
				cwd: 'packages/app',
				shell: 'bash',
				shellArgs: ['-l'],
			},
		]);
	});

	test('TerminalNumberPool allocates lowest unused positive integer', () => {
		const pool = new TerminalNumberPool();
		assert.strictEqual(pool.acquire(), 1);
		assert.strictEqual(pool.acquire(), 2);
		assert.strictEqual(pool.acquire(), 3);
		pool.release(2);
		assert.strictEqual(pool.acquire(), 2);
		assert.strictEqual(pool.acquire(), 4);
	});

	test('settings helpers sanitize and mutate disabledHarnesses and launchOptions', () => {
		assert.deepStrictEqual(
			sanitizeDisabledHarnesses(['vibe', 'unknown', 'vibe', 42], ['vibe']),
			['vibe']
		);
		assert.deepStrictEqual(updateDisabledHarnesses([], 'vibe', false), ['vibe']);
		assert.deepStrictEqual(updateDisabledHarnesses(['vibe'], 'vibe', true), []);

		assert.strictEqual(appendLaunchOption([], '   ', 'claude'), undefined);
		assert.strictEqual(appendLaunchOption([], 'Claude', '   '), undefined);
		const added = appendLaunchOption([], ' Claude Code ', ' claude ');
		assert.deepStrictEqual(added, [{ name: 'Claude Code', command: 'claude' }]);

		assert.strictEqual(removeLaunchOptionAt(added ?? [], -1), undefined);
		assert.strictEqual(removeLaunchOptionAt(added ?? [], 2), undefined);
		assert.deepStrictEqual(removeLaunchOptionAt(added ?? [], 0), []);
	});
});
