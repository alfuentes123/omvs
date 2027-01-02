import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
	deleteOmpSessionFile,
	listOmpSessions,
	resolveOmpSessionsRoot,
	toPublicOmpSession,
} from '../harnesses/omp/ompSessionStore';

suite('ompSessionStore', () => {
	let tempDir: string;
	let sessionsRoot: string;
	let projectDir: string;

	setup(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omvs-omp-store-test-'));
		sessionsRoot = path.join(tempDir, 'sessions');
		projectDir = path.join(tempDir, 'project');
		fs.mkdirSync(sessionsRoot, { recursive: true });
		fs.mkdirSync(projectDir, { recursive: true });
	});

	teardown(() => {
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	const writeLog = (relativePath: string, content: string): string => {
		const filePath = path.join(sessionsRoot, relativePath);
		fs.mkdirSync(path.dirname(filePath), { recursive: true });
		fs.writeFileSync(filePath, content, 'utf8');
		return filePath;
	};

	const writeSession = (
		relativePath: string,
		records: readonly Record<string, unknown>[]
	): string => writeLog(relativePath, records.map((record) => JSON.stringify(record)).join('\n'));

	test('resolveOmpSessionsRoot prefers an explicit session directory', () => {
		const homeDir = path.join(tempDir, 'home');
		const sessionDir = path.join(tempDir, 'explicit-sessions');
		const resolved = resolveOmpSessionsRoot({
			sessionDir,
			profile: 'option-profile',
			env: {
				OMP_PROFILE: 'environment-profile',
				PI_CODING_AGENT_DIR: path.join(tempDir, 'coding-agent'),
			},
			homeDir,
		});

		assert.strictEqual(resolved, path.resolve(sessionDir));
	});

	test('resolveOmpSessionsRoot supports option and environment profiles', () => {
		const homeDir = path.join(tempDir, 'home');
		const codingAgentDir = path.join(tempDir, 'coding-agent');

		assert.strictEqual(
			resolveOmpSessionsRoot({
				profile: 'option-profile',
				env: { OMP_PROFILE: 'environment-profile', PI_CODING_AGENT_DIR: codingAgentDir },
				homeDir,
			}),
			path.join(homeDir, '.omp', 'profiles', 'option-profile', 'agent', 'sessions')
		);
		assert.strictEqual(
			resolveOmpSessionsRoot({
				env: { OMP_PROFILE: 'environment-profile', PI_CODING_AGENT_DIR: codingAgentDir },
				homeDir,
			}),
			path.join(homeDir, '.omp', 'profiles', 'environment-profile', 'agent', 'sessions')
		);
	});

	test('resolveOmpSessionsRoot supports PI_CODING_AGENT_DIR and the default location', () => {
		const homeDir = path.join(tempDir, 'home');
		const codingAgentDir = path.join(tempDir, 'coding-agent');

		assert.strictEqual(
			resolveOmpSessionsRoot({ env: { PI_CODING_AGENT_DIR: codingAgentDir }, homeDir }),
			path.join(codingAgentDir, 'sessions')
		);
		assert.strictEqual(
			resolveOmpSessionsRoot({ env: {}, homeDir }),
			path.join(homeDir, '.omp', 'agent', 'sessions')
		);
	});

	test('listOmpSessions reads nested JSONL records and toPublicOmpSession maps public fields', () => {
		const createdAt = '2026-12-29T10:00:00.000Z';
		const updatedAt = '2026-12-29T11:30:00.000Z';
		const filePath = writeSession(path.join('project-a', 'session-one.jsonl'), [
			{ type: 'session', id: ' session-1 ', cwd: projectDir, timestamp: createdAt },
			{ type: 'title', title: '\u{F0379} Fix the parser', updatedAt },
		]);

		const sessions = listOmpSessions({
			cwd: projectDir,
			sessionDir: sessionsRoot,
			env: {},
			platform: 'linux',
		});

		assert.strictEqual(sessions.length, 1);
		const session = sessions[0];
		assert.ok(session);
		assert.deepStrictEqual(session, {
			id: 'session-1',
			filePath,
			title: 'Fix the parser',
			cwd: projectDir,
			createdAt: Date.parse(createdAt),
			updatedAt: Date.parse(updatedAt),
		});
		assert.deepStrictEqual(toPublicOmpSession(session), {
			id: 'session-1',
			title: 'Fix the parser',
			status: { type: 'idle' },
			createdAt: Date.parse(createdAt),
			updatedAt: Date.parse(updatedAt),
			cwd: projectDir,
		});
	});

	test('listOmpSessions filters by cwd, sorts newest first, and ignores malformed files', () => {
		writeSession(path.join('project-a', 'older.jsonl'), [
			{
				type: 'session',
				id: 'older',
				cwd: projectDir,
				timestamp: '2026-12-29T08:00:00.000Z',
			},
			{ type: 'title', title: 'Older', updatedAt: '2026-12-29T09:00:00.000Z' },
		]);
		writeSession(path.join('project-b', 'newer.jsonl'), [
			{
				type: 'session',
				id: 'newer',
				cwd: projectDir,
				timestamp: '2026-12-29T10:00:00.000Z',
			},
			{ type: 'title', title: 'Newer', updatedAt: '2026-12-29T12:00:00.000Z' },
		]);
		writeSession(path.join('project-c', 'other-cwd.jsonl'), [
			{
				type: 'session',
				id: 'other-cwd',
				cwd: path.join(tempDir, 'other-project'),
				timestamp: '2026-12-29T13:00:00.000Z',
			},
			{ type: 'title', title: 'Other', updatedAt: '2026-12-29T14:00:00.000Z' },
		]);
		writeLog(path.join('project-a', 'broken.jsonl'), '{not valid json}\nstill not json\n');

		const sessions = listOmpSessions({
			cwd: projectDir,
			sessionDir: sessionsRoot,
			env: {},
			platform: 'linux',
		});

		assert.deepStrictEqual(
			sessions.map((session) => session.id),
			['newer', 'older']
		);
		assert.deepStrictEqual(
			sessions.map((session) => session.title),
			['Newer', 'Older']
		);
	});

	test('listOmpSessions returns an empty list for a nonexistent root', () => {
		assert.deepStrictEqual(
			listOmpSessions({
				cwd: projectDir,
				sessionDir: path.join(tempDir, 'does-not-exist'),
				env: {},
				platform: 'linux',
			}),
			[]
		);
	});

	test('deleteOmpSessionFile removes existing files and returns false when missing', async () => {
		const filePath = writeSession(path.join('project-a', 'to-delete.jsonl'), [
			{ type: 'session', id: 'delete-me', cwd: projectDir, timestamp: '2026-12-29T10:00:00.000Z' },
		]);
		assert.strictEqual(fs.existsSync(filePath), true);

		const deleted = await deleteOmpSessionFile(filePath);
		assert.strictEqual(deleted, true);
		assert.strictEqual(fs.existsSync(filePath), false);

		const deletedAgain = await deleteOmpSessionFile(filePath);
		assert.strictEqual(deletedAgain, false);
	});
});
