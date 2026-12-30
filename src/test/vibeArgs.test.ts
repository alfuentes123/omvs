import * as assert from 'node:assert';
import * as path from 'node:path';
import { isInteractiveVibeInvocation, parseVibeArgs } from '../harnesses/vibe/vibeArgs';

suite('vibeArgs', () => {
	test('isInteractiveVibeInvocation rejects non-interactive flags and subcommands', () => {
		assert.strictEqual(isInteractiveVibeInvocation(['-p', 'hi']), false);
		assert.strictEqual(isInteractiveVibeInvocation(['--prompt', 'hi']), false);
		assert.strictEqual(isInteractiveVibeInvocation(['--prompt=hi']), false);
		assert.strictEqual(isInteractiveVibeInvocation(['--prompt-file', 'a.txt']), false);
		assert.strictEqual(isInteractiveVibeInvocation(['--prompt-file=a.txt']), false);
		assert.strictEqual(isInteractiveVibeInvocation(['-h']), false);
		assert.strictEqual(isInteractiveVibeInvocation(['--help']), false);
		assert.strictEqual(isInteractiveVibeInvocation(['-v']), false);
		assert.strictEqual(isInteractiveVibeInvocation(['--version']), false);
		assert.strictEqual(isInteractiveVibeInvocation(['--setup']), false);
		assert.strictEqual(isInteractiveVibeInvocation(['--check-upgrade']), false);
		assert.strictEqual(isInteractiveVibeInvocation(['mcp', 'list']), false);
		assert.strictEqual(isInteractiveVibeInvocation(['config', 'schema']), false);
		assert.strictEqual(isInteractiveVibeInvocation(['logout']), false);
		assert.strictEqual(isInteractiveVibeInvocation(['help']), false);
		assert.strictEqual(isInteractiveVibeInvocation(['update']), false);
	});

	test('isInteractiveVibeInvocation accepts interactive invocations', () => {
		assert.strictEqual(isInteractiveVibeInvocation([]), true);
		assert.strictEqual(isInteractiveVibeInvocation(['--model', 'mistral-large-4']), true);
		assert.strictEqual(isInteractiveVibeInvocation(['--model', 'config']), true);
		assert.strictEqual(isInteractiveVibeInvocation(['-c']), true);
		assert.strictEqual(isInteractiveVibeInvocation(['--resume']), true);
		assert.strictEqual(isInteractiveVibeInvocation(['--resume', 'abc-123']), true);
		assert.strictEqual(isInteractiveVibeInvocation(['fix the failing tests']), true);
	});

	test('parseVibeArgs parses model, thinking, auto-approve, and positional prompt', () => {
		const cwd = path.resolve('repo');
		const parsed = parseVibeArgs(
			['--model', 'mistral-large-4', '--thinking', 'high', '--auto-approve', 'fix bug'],
			cwd
		);

		assert.strictEqual(parsed.cwd, cwd);
		assert.strictEqual(parsed.mode, 'new');
		assert.strictEqual(parsed.model, 'mistral-large-4');
		assert.strictEqual(parsed.reasoningEffort, 'high');
		assert.strictEqual(parsed.autoApprove, true);
		assert.strictEqual(parsed.approvalPolicy, 'auto-approve');
		assert.strictEqual(parsed.initialPrompt, 'fix bug');
	});

	test('parseVibeArgs parses all supported flags and inline = values', () => {
		const cwd = path.resolve('repo');
		const parsed = parseVibeArgs(
			[
				'--workdir=packages/core',
				'--resume',
				'sess-42',
				'--session-id=11111111-1111-4111-8111-111111111111',
				'--approval-policy=smart-approve',
				'--agent',
				'plan',
				'--enabled-tools',
				'bash',
				'--enabled-tools=read_file',
				'--disabled-tools',
				'web_fetch',
				'--add-dir',
				'../shared',
				'--trust',
				'--worktree',
				'feat-gui',
			],
			cwd
		);

		assert.strictEqual(parsed.cwd, path.resolve(cwd, 'packages/core'));
		assert.strictEqual(parsed.mode, 'resume');
		assert.strictEqual(parsed.resumeSessionId, 'sess-42');
		assert.strictEqual(parsed.sessionId, '11111111-1111-4111-8111-111111111111');
		assert.strictEqual(parsed.approvalPolicy, 'smart-approve');
		assert.strictEqual(parsed.autoApprove, false);
		assert.strictEqual(parsed.agent, 'plan');
		assert.deepStrictEqual(parsed.enabledTools, ['bash', 'read_file']);
		assert.deepStrictEqual(parsed.disabledTools, ['web_fetch']);
		assert.deepStrictEqual(parsed.addDirs, [path.resolve(cwd, '../shared')]);
		assert.strictEqual(parsed.trustWorkspace, true);
		assert.deepStrictEqual(parsed.worktree, { mode: 'named', name: 'feat-gui' });
	});

	test('parseVibeArgs distinguishes --resume (pick) from --continue and auto worktree', () => {
		const cwd = path.resolve('repo');
		assert.strictEqual(parseVibeArgs(['--resume'], cwd).mode, 'pick');
		assert.strictEqual(parseVibeArgs(['-c'], cwd).mode, 'continue');
		assert.deepStrictEqual(parseVibeArgs(['--worktree'], cwd).worktree, { mode: 'auto' });
	});
});
