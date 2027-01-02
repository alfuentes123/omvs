import * as assert from 'node:assert';
import * as path from 'node:path';
import {
	buildOmpRpcSpawnArgs,
	isInteractiveOmpInvocation,
	parseOmpArgs,
} from '../harnesses/omp/ompArgs';

suite('ompArgs', () => {
	test('isInteractiveOmpInvocation rejects non-interactive flags', () => {
		for (const args of [
			['-p'],
			['--print'],
			['--mode'],
			['--mode=json'],
			['--export'],
			['--export=out.html'],
			['--alias'],
			['--alias=omp-work'],
			['--output-schema'],
			['--output-schema-mode'],
			['--print-thoughts'],
			['--wait-async'],
			['--no-ui'],
			['-h'],
			['--help'],
			['-v'],
			['--version'],
		]) {
			assert.strictEqual(
				isInteractiveOmpInvocation(args),
				false,
				`Expected "${args.join(' ')}" to pass through`
			);
		}
	});

	test('isInteractiveOmpInvocation rejects omp subcommands', () => {
		for (const subcommand of [
			'acp',
			'agents',
			'anonymize',
			'auth',
			'auth-broker',
			'auth-gateway',
			'bash',
			'bench',
			'browser-relay',
			'cleanse',
			'clip',
			'collab',
			'commit',
			'completions',
			'compress',
			'config',
			'debug',
			'dry-balance',
			'find',
			'gallery',
			'gc',
			'git',
			'grep',
			'grievances',
			'help',
			'if-bench',
			'images',
			'img',
			'install',
			'join',
			'login',
			'models',
			'mv',
			'play',
			'plugin',
			'plugins',
			'predict',
			'ps',
			'read',
			'render',
			'render-system',
			'say',
			'search',
			'secrets',
			'session',
			'setup',
			'sh',
			'share',
			'shell',
			'size-bench',
			'skill',
			'skills',
			'spot',
			'ssh',
			'stats',
			'stream',
			'tiny-models',
			'token',
			'toks',
			'ttsr',
			'update',
			'usage',
			'version',
			'wm-bench',
			'worktree',
			'wt',
			'zsh',
		]) {
			assert.strictEqual(
				isInteractiveOmpInvocation([subcommand]),
				false,
				`Expected subcommand "${subcommand}" to pass through`
			);
		}
	});

	test('isInteractiveOmpInvocation lets @file attachment invocations pass through', () => {
		for (const args of [
			['@prompt.md'],
			['@prompt.md', 'summarize this'],
			['--model', 'opus', '@image.png', 'describe'],
			['--', '@notes.txt'],
		]) {
			assert.strictEqual(
				isInteractiveOmpInvocation(args),
				false,
				`Expected "${args.join(' ')}" with @file attachment to pass through`
			);
		}
	});

	test('isInteractiveOmpInvocation accepts interactive invocations', () => {
		for (const args of [
			[],
			['--model', 'opus'],
			['--model', 'models'],
			['--thinking', 'high'],
			['-c'],
			['--continue'],
			['-r'],
			['--resume', 'abc'],
			['--fork', 'abc'],
			['--restore'],
			['--restore', 'abc'],
			['--restore', '--model', 'opus'],
			['--goal', 'read the repo'],
			['--preset', 'deep'],
			['--advisor'],
			['--yolo'],
			['--approval-mode', 'always-ask'],
			['fix the bug'],
			['first turn', 'second turn'],
			['--', 'help'],
		]) {
			assert.strictEqual(
				isInteractiveOmpInvocation(args),
				true,
				`Expected "${args.join(' ')}" to open interactively`
			);
		}
	});

	test('parseOmpArgs resolves paths, extracts goal, and preserves separate positional prompts', () => {
		const baseCwd = path.resolve('repo');
		const parsed = parseOmpArgs(
			[
				'--cwd',
				'packages/app',
				'--add-dir',
				'../shared',
				'--add-dir=assets',
				'--session-dir',
				'../session-data',
				'--goal',
				'  read the repo  ',
				'first task',
				'second task',
			],
			baseCwd
		);
		const expectedCwd = path.resolve(baseCwd, 'packages/app');

		assert.strictEqual(parsed.cwd, expectedCwd);
		assert.strictEqual(parsed.sessionDir, path.resolve(expectedCwd, '../session-data'));
		assert.strictEqual(parsed.goal, 'read the repo');
		assert.strictEqual(parsed.initialPrompt, 'first task');
		assert.deepStrictEqual(parsed.initialPrompts, ['first task', 'second task']);
		assert.deepStrictEqual(parsed.forwardedFlags, [
			'--add-dir',
			path.resolve(baseCwd, '../shared'),
			'--add-dir',
			path.resolve(baseCwd, 'assets'),
			'--session-dir',
			'../session-data',
		]);
		assert.strictEqual(parsed.forwardedFlags.includes('--goal'), false);
	});

	test('parseOmpArgs distinguishes continue, resume, pick, fork, and restore modes', () => {
		const baseCwd = path.resolve('repo');
		for (const flag of ['-c', '--continue']) {
			const parsed = parseOmpArgs([flag], baseCwd);
			assert.strictEqual(parsed.mode, 'continue');
			assert.strictEqual(parsed.resumeTarget, undefined);
		}

		for (const flag of ['-r', '--resume']) {
			const picked = parseOmpArgs([flag], baseCwd);
			assert.strictEqual(picked.mode, 'pick');
			assert.strictEqual(picked.resumeTarget, undefined);

			const resumed = parseOmpArgs([flag, 'abc'], baseCwd);
			assert.strictEqual(resumed.mode, 'resume');
			assert.strictEqual(resumed.resumeTarget, 'abc');
		}

		const forked = parseOmpArgs(['--fork', 'fork-123'], baseCwd);
		assert.strictEqual(forked.mode, 'fork');
		assert.strictEqual(forked.resumeTarget, 'fork-123');

		const restored = parseOmpArgs(['--restore', 'restore-123'], baseCwd);
		assert.strictEqual(restored.mode, 'restore');
		assert.strictEqual(restored.resumeTarget, 'restore-123');

		const bareRestore = parseOmpArgs(['--restore'], baseCwd);
		assert.strictEqual(bareRestore.mode, 'restore');
		assert.strictEqual(bareRestore.resumeTarget, undefined);

		const bareRestoreWithFlag = parseOmpArgs(['--restore', '--model', 'opus'], baseCwd);
		assert.strictEqual(bareRestoreWithFlag.mode, 'restore');
		assert.strictEqual(bareRestoreWithFlag.resumeTarget, undefined);
		assert.deepStrictEqual(bareRestoreWithFlag.forwardedFlags, ['--model', 'opus']);
	});

	test('parseOmpArgs extracts profile, skips TUI flags, and forwards runtime flags', () => {
		const baseCwd = path.resolve('repo');
		const parsed = parseOmpArgs(
			[
				'--profile',
				'work',
				'--spinner-interval',
				'100',
				'--max-fps=60',
				'--motion',
				'full',
				'--prepaint',
				'always',
				'--model',
				'opus',
				'--smol',
				'haiku',
				'--slow',
				'sonnet',
				'--plan',
				'planner',
				'--preset=deep',
				'--thinking',
				'high',
				'--advisor',
				'--approval-mode',
				'always-ask',
				'--auto-approve',
				'--yolo',
				'--only-mcp',
				'github',
				'--skills',
				'alpha,beta',
				'fix the bug',
			],
			baseCwd
		);

		assert.strictEqual(parsed.profile, 'work');
		assert.strictEqual(parsed.initialPrompt, 'fix the bug');
		assert.deepStrictEqual(parsed.initialPrompts, ['fix the bug']);
		assert.deepStrictEqual(parsed.forwardedFlags, [
			'--profile',
			'work',
			'--model',
			'opus',
			'--smol',
			'haiku',
			'--slow',
			'sonnet',
			'--plan',
			'planner',
			'--preset',
			'deep',
			'--thinking',
			'high',
			'--advisor',
			'--approval-mode',
			'always-ask',
			'--auto-approve',
			'--yolo',
			'--only-mcp',
			'github',
			'--skills',
			'alpha,beta',
		]);
	});

	test('buildOmpRpcSpawnArgs prepends RPC mode and adds the appropriate start mode', () => {
		const baseCwd = path.resolve('repo');
		const cases: Array<{ args: string[]; modeArgs: string[] }> = [
			{ args: [], modeArgs: [] },
			{ args: ['--resume'], modeArgs: [] },
			{ args: ['--continue'], modeArgs: ['--continue'] },
			{ args: ['--resume', 'abc'], modeArgs: ['--resume', 'abc'] },
			{ args: ['--fork', 'fork-123'], modeArgs: ['--fork', 'fork-123'] },
			{ args: ['--restore'], modeArgs: ['--restore'] },
			{ args: ['--restore', 'restore-123'], modeArgs: ['--restore', 'restore-123'] },
		];

		for (const { args, modeArgs } of cases) {
			const parsed = parseOmpArgs(args, baseCwd);
			assert.deepStrictEqual(buildOmpRpcSpawnArgs(parsed), ['--mode', 'rpc-ui', ...modeArgs]);
		}
	});

	test('buildOmpRpcSpawnArgs appends flags and filters extra mode overrides', () => {
		const baseCwd = path.resolve('repo');
		const parsed = parseOmpArgs(
			['--resume', 'abc', '--model', 'opus', '--auto-approve'],
			baseCwd
		);
		const spawnArgs = buildOmpRpcSpawnArgs(parsed, [
			'  --thinking  ',
			'high',
			'--mode',
			'headless',
			'--mode=json',
			'',
			'--preset',
			'deep',
		]);

		assert.deepStrictEqual(spawnArgs, [
			'--mode',
			'rpc-ui',
			'--resume',
			'abc',
			'--model',
			'opus',
			'--auto-approve',
			'--thinking',
			'high',
			'--preset',
			'deep',
		]);
	});
});
