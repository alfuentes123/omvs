import * as assert from 'node:assert';
import * as path from 'node:path';
import {
	buildOpenCodeAcpSpawnArgs,
	isInteractiveOpenCodeInvocation,
	parseOpenCodeArgs,
} from '../harnesses/opencode/opencodeArgs';

suite('opencodeArgs', () => {
	test('isInteractiveOpenCodeInvocation rejects non-interactive flags and subcommands', () => {
		for (const args of [
			['-h'],
			['--help'],
			['-v'],
			['--version'],
			['--wizard'],
			['--completions', 'bash'],
			['--completions=pwsh'],
			['--server', 'http://localhost:4096'],
			['--server=http://localhost:4096'],
			['--port', '4096'],
			['run', 'fix tests'],
			['acp'],
			['serve'],
			['models'],
			['session', 'list'],
			['auth', 'login'],
			['mcp', 'list'],
			['plugin', 'list'],
			['debug', 'config'],
			['stats'],
			['upgrade'],
			['API'],
		]) {
			assert.strictEqual(
				isInteractiveOpenCodeInvocation(args),
				false,
				`Expected invocation ${JSON.stringify(args)} to pass through`
			);
		}
	});

	test('isInteractiveOpenCodeInvocation accepts interactive invocations', () => {
		for (const args of [
			[],
			['.'],
			['./subdir'],
			['-c'],
			['--continue'],
			['-s', 'ses_123'],
			['--session=ses_123'],
			['-p', 'fix tests'],
			['--prompt', 'run'],
			['--auto'],
			['--standalone'],
			['-m', 'mistral/mistral-5-flash#high'],
			['--agent', 'plan'],
			['--log-level', 'debug', '--print-logs'],
			['--', 'run'],
		]) {
			assert.strictEqual(
				isInteractiveOpenCodeInvocation(args),
				true,
				`Expected invocation ${JSON.stringify(args)} to be interactive`
			);
		}
	});

	test('parseOpenCodeArgs defaults to a new session in baseCwd', () => {
		const baseCwd = path.resolve('workspace');
		const parsed = parseOpenCodeArgs([], baseCwd);

		assert.strictEqual(parsed.cwd, path.resolve(baseCwd));
		assert.strictEqual(parsed.mode, 'new');
		assert.strictEqual(parsed.autoApprove, false);
		assert.strictEqual(parsed.printLogs, false);
		assert.deepStrictEqual(parsed.addDirs, []);
	});

	test('parseOpenCodeArgs resolves positional and additional directories', () => {
		const baseCwd = path.resolve('workspace');
		const cwd = path.resolve(baseCwd, 'packages/app');
		const parsed = parseOpenCodeArgs(
			['packages/app', '--add-dir', '../shared', '--add-dir=src/generated'],
			baseCwd
		);

		assert.strictEqual(parsed.cwd, cwd);
		assert.deepStrictEqual(parsed.addDirs, [
			path.resolve(cwd, '../shared'),
			path.resolve(cwd, 'src/generated'),
		]);
	});

	test('parseOpenCodeArgs distinguishes continue, resume, and initial prompts', () => {
		const baseCwd = path.resolve('workspace');
		assert.strictEqual(parseOpenCodeArgs(['-c'], baseCwd).mode, 'continue');
		assert.strictEqual(parseOpenCodeArgs(['--continue'], baseCwd).mode, 'continue');

		const shortResume = parseOpenCodeArgs(['-s', 'ses_abc'], baseCwd);
		assert.strictEqual(shortResume.mode, 'resume');
		assert.strictEqual(shortResume.resumeSessionId, 'ses_abc');

		const longResume = parseOpenCodeArgs(['--session=ses_abc'], baseCwd);
		assert.strictEqual(longResume.mode, 'resume');
		assert.strictEqual(longResume.resumeSessionId, 'ses_abc');

		assert.strictEqual(parseOpenCodeArgs(['-p', 'hello'], baseCwd).initialPrompt, 'hello');
		assert.strictEqual(parseOpenCodeArgs(['--prompt=hello'], baseCwd).initialPrompt, 'hello');
	});

	test('parseOpenCodeArgs parses auto-approval, model, effort, agent, and logging', () => {
		const baseCwd = path.resolve('workspace');
		assert.strictEqual(parseOpenCodeArgs(['--auto'], baseCwd).autoApprove, true);

		const modelVariant = parseOpenCodeArgs(['-m', 'provider/model#high'], baseCwd);
		assert.strictEqual(modelVariant.model, 'provider/model');
		assert.strictEqual(modelVariant.effort, 'high');

		const effortBeforeModel = parseOpenCodeArgs(
			['--effort', 'max', '-m', 'provider/model#high'],
			baseCwd
		);
		assert.strictEqual(effortBeforeModel.model, 'provider/model');
		assert.strictEqual(effortBeforeModel.effort, 'max');

		const effortAfterModel = parseOpenCodeArgs(
			['-m', 'provider/model#high', '--effort', 'max'],
			baseCwd
		);
		assert.strictEqual(effortAfterModel.model, 'provider/model');
		assert.strictEqual(effortAfterModel.effort, 'max');

		const parsed = parseOpenCodeArgs(
			['--agent', 'plan', '--log-level', 'info', '--print-logs'],
			baseCwd
		);
		assert.strictEqual(parsed.agent, 'plan');
		assert.strictEqual(parsed.logLevel, 'info');
		assert.strictEqual(parsed.printLogs, true);
	});

	test('buildOpenCodeAcpSpawnArgs defaults to the acp subcommand', () => {
		const parsed = parseOpenCodeArgs([], path.resolve('workspace'));
		assert.deepStrictEqual(buildOpenCodeAcpSpawnArgs(parsed), ['acp']);
	});

	test('buildOpenCodeAcpSpawnArgs places global flags before acp and trims extraArgs', () => {
		const parsed = parseOpenCodeArgs(
			['--log-level', 'debug', '--print-logs'],
			path.resolve('workspace')
		);
		const spawnArgs = buildOpenCodeAcpSpawnArgs(parsed, [
			'  --port  ',
			' 4096 ',
			'   ',
			'\t--hostname=localhost\t',
		]);

		assert.deepStrictEqual(spawnArgs, [
			'--log-level',
			'debug',
			'--print-logs',
			'acp',
			'--port',
			'4096',
			'--hostname=localhost',
		]);
	});
});
