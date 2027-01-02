import * as assert from 'node:assert';
import * as path from 'node:path';
import {
	buildAcpSpawnArgs,
	isInteractiveAntigravityInvocation,
	parseAntigravityArgs,
} from '../harnesses/antigravity/antigravityArgs';

suite('antigravityArgs', () => {
	test('isInteractiveAntigravityInvocation rejects non-interactive flags and subcommands', () => {
		assert.strictEqual(isInteractiveAntigravityInvocation(['-p', 'hi']), false);
		assert.strictEqual(isInteractiveAntigravityInvocation(['--print', 'hi']), false);
		assert.strictEqual(isInteractiveAntigravityInvocation(['--print=hi']), false);
		assert.strictEqual(isInteractiveAntigravityInvocation(['--prompt', 'hi']), false);
		assert.strictEqual(isInteractiveAntigravityInvocation(['--prompt=hi']), false);
		assert.strictEqual(isInteractiveAntigravityInvocation(['--output-format', 'json']), false);
		assert.strictEqual(isInteractiveAntigravityInvocation(['--output-format=stream-json']), false);
		assert.strictEqual(isInteractiveAntigravityInvocation(['--input-format', 'stream-json']), false);
		assert.strictEqual(isInteractiveAntigravityInvocation(['--json-schema', '{}']), false);
		assert.strictEqual(isInteractiveAntigravityInvocation(['--settings', '{"agentMode":"plan"}']), false);
		assert.strictEqual(isInteractiveAntigravityInvocation(['--settings=./override.json']), false);
		assert.strictEqual(isInteractiveAntigravityInvocation(['--project', 'proj-1']), false);
		assert.strictEqual(isInteractiveAntigravityInvocation(['--project=proj-1']), false);
		assert.strictEqual(isInteractiveAntigravityInvocation(['--new-project']), false);
		assert.strictEqual(isInteractiveAntigravityInvocation(['--hub']), false);
		assert.strictEqual(isInteractiveAntigravityInvocation(['--remote-agent']), false);
		assert.strictEqual(isInteractiveAntigravityInvocation(['--server']), false);
		assert.strictEqual(isInteractiveAntigravityInvocation(['--no-server']), false);
		assert.strictEqual(isInteractiveAntigravityInvocation(['--login']), false);
		assert.strictEqual(isInteractiveAntigravityInvocation(['-h']), false);
		assert.strictEqual(isInteractiveAntigravityInvocation(['--help']), false);
		assert.strictEqual(isInteractiveAntigravityInvocation(['-v']), false);
		assert.strictEqual(isInteractiveAntigravityInvocation(['--version']), false);

		for (const sub of [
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
		]) {
			assert.strictEqual(
				isInteractiveAntigravityInvocation([sub]),
				false,
				`Expected subcommand "${sub}" to pass through`
			);
		}
	});

	test('isInteractiveAntigravityInvocation accepts interactive invocations', () => {
		assert.strictEqual(isInteractiveAntigravityInvocation([]), true);
		assert.strictEqual(isInteractiveAntigravityInvocation(['--model', 'gemini-neon']), true);
		assert.strictEqual(isInteractiveAntigravityInvocation(['--model', 'update']), true);
		assert.strictEqual(isInteractiveAntigravityInvocation(['--mode', 'plan']), true);
		assert.strictEqual(isInteractiveAntigravityInvocation(['--effort', 'high']), true);
		assert.strictEqual(isInteractiveAntigravityInvocation(['-c']), true);
		assert.strictEqual(isInteractiveAntigravityInvocation(['--continue']), true);
		assert.strictEqual(isInteractiveAntigravityInvocation(['--conversation', 'sess-123']), true);
		assert.strictEqual(isInteractiveAntigravityInvocation(['-i', 'explain this repo']), true);
		assert.strictEqual(isInteractiveAntigravityInvocation(['--sandbox']), true);
		assert.strictEqual(isInteractiveAntigravityInvocation(['--ide-mcp-port', '9001']), true);
		assert.strictEqual(isInteractiveAntigravityInvocation(['fix the failing tests']), true);
	});

	test('parseAntigravityArgs parses mode, model, effort, add-dir, sandbox, and prompts', () => {
		const cwd = path.resolve('repo');
		const parsed = parseAntigravityArgs(
			[
				'--mode=plan',
				'--model',
				'gemini-neon',
				'--effort=high',
				'--agent',
				'reviewer',
				'--add-dir',
				'../shared',
				'--add-dir=packages/ui',
				'--sandbox',
				'--dangerously-skip-permissions',
				'--log-file',
				'/tmp/agy.log',
				'--disable-telemetry',
				'--process-per-session',
				'--ide-mcp-port=9001',
				'refactor auth',
			],
			cwd
		);

		assert.strictEqual(parsed.cwd, cwd);
		assert.strictEqual(parsed.mode, 'new');
		assert.strictEqual(parsed.executionMode, 'plan');
		assert.strictEqual(parsed.model, 'gemini-neon');
		assert.strictEqual(parsed.effort, 'high');
		assert.strictEqual(parsed.agent, 'reviewer');
		assert.deepStrictEqual(parsed.addDirs, [
			path.resolve(cwd, '../shared'),
			path.resolve(cwd, 'packages/ui'),
		]);
		assert.strictEqual(parsed.sandbox, true);
		assert.strictEqual(parsed.dangerouslySkipPermissions, true);
		assert.strictEqual(parsed.logFile, '/tmp/agy.log');
		assert.strictEqual(parsed.disableTelemetry, true);
		assert.strictEqual(parsed.processPerSession, true);
		assert.strictEqual(parsed.ideMcpPort, '9001');
		assert.strictEqual(parsed.initialPrompt, 'refactor auth');
	});

	test('parseAntigravityArgs distinguishes continue, conversation resume, and -i prompt', () => {
		const cwd = path.resolve('repo');
		assert.strictEqual(parseAntigravityArgs(['-c'], cwd).mode, 'continue');
		assert.strictEqual(parseAntigravityArgs(['--continue'], cwd).mode, 'continue');

		const resumed = parseAntigravityArgs(['--conversation=conv-42', '-i', 'keep going'], cwd);
		assert.strictEqual(resumed.mode, 'resume');
		assert.strictEqual(resumed.resumeSessionId, 'conv-42');
		assert.strictEqual(resumed.initialPrompt, 'keep going');
	});

	test('buildAcpSpawnArgs constructs agy acp invocation with parsed flags and extraArgs', () => {
		const cwd = path.resolve('repo');
		const parsed = parseAntigravityArgs(
			['--add-dir', '../lib', '--agent', 'coder', '--sandbox', '--ide-mcp-port', '9001'],
			cwd
		);
		const spawnArgs = buildAcpSpawnArgs(parsed, ['acp', '--process-per-session', '  ']);
		assert.deepStrictEqual(spawnArgs, [
			'acp',
			'--add-dir',
			path.resolve(cwd, '../lib'),
			'--agent',
			'coder',
			'--sandbox',
			'--ide-mcp-port',
			'9001',
			'--process-per-session',
		]);
	});
});
