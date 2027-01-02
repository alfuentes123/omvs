import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AcpClient } from '../harnesses/antigravity/acpClient';
import { AntigravitySession } from '../harnesses/antigravity/antigravitySession';
import type { HarnessUiState } from '../protocol';

const MOCK_ACP_SERVER_SCRIPT = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

const requireAuth = process.env.MOCK_REQUIRE_AUTH === '1';
let authenticated = !requireAuth;
let activeModel = 'gemini-neon';
let activeThought = 'high';
let activeMode = 'default';
let fastMode = false;
let sessionSeq = 0;
let activeSessionId = '';
let pendingPermissionPrompt = null;
let pendingElicitationPrompt = null;
let savedSessions = [
	{
		sessionId: 'agy-prev-1',
		title: 'Previous Refactor',
		updatedAt: '2026-12-29T12:00:00Z',
	},
	{
		sessionId: 'agy-prev-2',
		title: 'Older Bugfix',
		updatedAt: '2026-12-28T10:00:00Z',
	},
];

function send(msg) {
	process.stdout.write(JSON.stringify(msg) + '\\n');
}

function makeConfigOptions() {
	const thoughts = activeModel === 'gemini-helium'
		? [
			{ value: 'low', name: 'Low' },
			{ value: 'medium', name: 'Medium' },
			{ value: 'high', name: 'High' },
		]
		: [
			{ value: 'low', name: 'Low' },
			{ value: 'medium', name: 'Medium' },
			{ value: 'high', name: 'High' },
			{ value: 'extra', name: 'Extra' },
		];
	return [
		{
			id: 'model',
			name: 'Model',
			category: 'model',
			type: 'select',
			currentValue: activeModel,
			options: [
				{ value: 'gemini-neon', name: 'Gemini Neon' },
				{ value: 'gemini-helium', name: 'Gemini Helium' },
			],
		},
		{
			id: 'thought_level',
			name: 'Thinking level',
			category: 'thought_level',
			type: 'select',
			currentValue: activeThought,
			options: thoughts,
		},
		{
			id: 'mode',
			name: 'Mode',
			category: 'mode',
			type: 'select',
			currentValue: activeMode,
			options: [
				{ value: 'default', name: 'Default' },
				{ value: 'accept-edits', name: 'Accept edits' },
				{ value: 'auto', name: 'Auto' },
				{ value: 'plan', name: 'Plan' },
			],
		},
		{
			id: 'fast_mode',
			name: 'Fast Mode',
			category: 'speed',
			type: 'boolean',
			currentValue: fastMode,
		},
	];
}

function sendAvailableCommands(sessionId) {
	send({
		jsonrpc: '2.0',
		method: 'session/update',
		params: {
			sessionId,
			update: {
				sessionUpdate: 'available_commands_update',
				availableCommands: [
					{ name: 'plan', description: 'Draft an implementation plan', input: { hint: '[task]' } },
					{ name: 'usage', description: 'Show model quota and context usage' },
				],
			},
		},
	});
}

rl.on('line', (line) => {
	if (!line.trim()) return;
	const msg = JSON.parse(line);

	// Client response to server-initiated session/request_permission
	if (msg.id === 7001 && msg.result && pendingPermissionPrompt) {
		const { promptId, sessionId } = pendingPermissionPrompt;
		pendingPermissionPrompt = null;
		const outcome = msg.result.outcome;
		if (outcome && outcome.outcome === 'selected' && outcome.optionId === 'allow-once') {
			send({
				jsonrpc: '2.0',
				method: 'session/update',
				params: {
					sessionId,
					update: {
						sessionUpdate: 'tool_call_update',
						toolCallId: 'call-edit-1',
						status: 'completed',
						content: [
							{ type: 'content', content: { type: 'text', text: 'Updated src/app.ts' } },
							{ type: 'diff', path: '/repo/src/app.ts', oldText: 'const a = 1;', newText: 'const a = 2;' },
						],
					},
				},
			});
			send({
				jsonrpc: '2.0',
				method: 'session/update',
				params: {
					sessionId,
					update: {
						sessionUpdate: 'agent_message_chunk',
						messageId: 'msg-a-2',
						content: { type: 'text', text: 'Done updating app.ts.' },
					},
				},
			});
			send({
				jsonrpc: '2.0',
				method: 'session/update',
				params: {
					sessionId,
					update: {
						sessionUpdate: 'usage_update',
						used: 4200,
						size: 200000,
						cost: { amount: 0.015, currency: 'USD' },
					},
				},
			});
			send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
		} else {
			send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'cancelled' } });
		}
		return;
	}

	// Client response to server-initiated elicitation/create
	if (msg.id === 7002 && msg.result && pendingElicitationPrompt) {
		const { promptId, sessionId } = pendingElicitationPrompt;
		pendingElicitationPrompt = null;
		const summary = msg.result.action === 'accept'
			? 'Elicitation accepted: ' + JSON.stringify(msg.result.content)
			: 'Elicitation ' + msg.result.action;
		send({
			jsonrpc: '2.0',
			method: 'session/update',
			params: {
				sessionId,
				update: {
					sessionUpdate: 'agent_message_chunk',
					messageId: 'msg-elicit-reply',
					content: { type: 'text', text: summary },
				},
			},
		});
		send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
		return;
	}

	if (!msg.method) return;

	switch (msg.method) {
		case 'initialize': {
			send({
				jsonrpc: '2.0',
				id: msg.id,
				result: {
					protocolVersion: 1,
					agentInfo: { name: 'antigravity-acp', title: 'Antigravity ACP Server', version: '1.6.0' },
					agentCapabilities: {
						loadSession: true,
						promptCapabilities: { image: true, embeddedContext: true },
						sessionCapabilities: {
							list: {},
							delete: {},
							resume: {},
							fork: {},
							close: {},
							title: {},
							additionalDirectories: {},
						},
					},
					authMethods: [
						{ id: 'oauth-personal', name: 'Continue with Google' },
						{ id: 'gemini-api-key', name: 'Gemini API key' },
					],
				},
			});
			break;
		}
		case 'authenticate': {
			authenticated = true;
			send({ jsonrpc: '2.0', id: msg.id, result: {} });
			break;
		}
		case 'session/new': {
			if (!authenticated) {
				send({
					jsonrpc: '2.0',
					id: msg.id,
					error: { code: -32000, message: 'Authentication required' },
				});
				break;
			}
			activeSessionId = 'agy-sess-' + (++sessionSeq);
			send({
				jsonrpc: '2.0',
				id: msg.id,
				result: {
					sessionId: activeSessionId,
					configOptions: makeConfigOptions(),
				},
			});
			sendAvailableCommands(activeSessionId);
			break;
		}
		case 'session/list': {
			const cwd = msg.params.cwd || '/repo';
			const withCwd = savedSessions.map((s) => ({ ...s, cwd }));
			if (!msg.params.cursor) {
				send({
					jsonrpc: '2.0',
					id: msg.id,
					result: {
						sessions: withCwd.slice(0, 1),
						nextCursor: withCwd.length > 1 ? 'page-2' : null,
					},
				});
			} else if (msg.params.cursor === 'page-2') {
				send({
					jsonrpc: '2.0',
					id: msg.id,
					result: {
						sessions: withCwd,
						nextCursor: null,
					},
				});
			} else {
				send({
					jsonrpc: '2.0',
					id: msg.id,
					result: { sessions: [] },
				});
			}
			break;
		}
		case 'session/delete': {
			const targetId = msg.params && msg.params.sessionId;
			savedSessions = savedSessions.filter((s) => s.sessionId !== targetId);
			send({ jsonrpc: '2.0', id: msg.id, result: {} });
			break;
		}
		case 'session/load': {
			activeSessionId = msg.params.sessionId;
			send({
				jsonrpc: '2.0',
				method: 'session/update',
				params: {
					sessionId: activeSessionId,
					update: {
						sessionUpdate: 'user_message_chunk',
						messageId: 'replay-u1',
						content: { type: 'text', text: 'Replayed question' },
					},
				},
			});
			send({
				jsonrpc: '2.0',
				method: 'session/update',
				params: {
					sessionId: activeSessionId,
					update: {
						sessionUpdate: 'agent_message_chunk',
						messageId: 'replay-a1',
						content: { type: 'text', text: 'Replayed answer' },
					},
				},
			});
			send({
				jsonrpc: '2.0',
				id: msg.id,
				result: { configOptions: makeConfigOptions() },
			});
			break;
		}
		case 'session/fork': {
			const forkedId = 'agy-fork-' + (++sessionSeq);
			activeSessionId = forkedId;
			send({
				jsonrpc: '2.0',
				id: msg.id,
				result: {
					sessionId: forkedId,
					configOptions: makeConfigOptions(),
				},
			});
			break;
		}
		case 'session/set_title': {
			send({
				jsonrpc: '2.0',
				id: msg.id,
				result: { title: msg.params.title.trim() },
			});
			break;
		}
		case 'session/set_config_option': {
			if (msg.params.configId === 'model') activeModel = msg.params.value;
			if (msg.params.configId === 'thought_level') activeThought = msg.params.value;
			if (msg.params.configId === 'mode') activeMode = msg.params.value;
			if (msg.params.configId === 'fast_mode') fastMode = Boolean(msg.params.value);
			send({
				jsonrpc: '2.0',
				id: msg.id,
				result: { configOptions: makeConfigOptions() },
			});
			break;
		}
		case 'session/prompt': {
			const text = (msg.params.prompt && msg.params.prompt[0] && msg.params.prompt[0].text) || '';
			const sessionId = msg.params.sessionId;
			if (text === 'ask-form') {
				pendingElicitationPrompt = { promptId: msg.id, sessionId };
				send({
					jsonrpc: '2.0',
					id: 7002,
					method: 'elicitation/create',
					params: {
						sessionId,
						mode: 'form',
						message: 'Configure deployment target',
						requestedSchema: {
							type: 'object',
							required: ['env'],
							properties: {
								env: { type: 'string', title: 'Environment', enum: ['staging', 'prod'] },
								dryRun: { type: 'boolean', title: 'Dry run', default: true },
							},
						},
					},
				});
				break;
			}
			send({
				jsonrpc: '2.0',
				method: 'session/update',
				params: {
					sessionId,
					update: {
						sessionUpdate: 'session_info_update',
						title: 'Edit App Config',
					},
				},
			});
			send({
				jsonrpc: '2.0',
				method: 'session/update',
				params: {
					sessionId,
					update: {
						sessionUpdate: 'plan',
						entries: [
							{ content: 'Read app.ts', priority: 'high', status: 'completed' },
							{ content: 'Update value in app.ts', priority: 'high', status: 'in_progress' },
						],
					},
				},
			});
			send({
				jsonrpc: '2.0',
				method: 'session/update',
				params: {
					sessionId,
					update: {
						sessionUpdate: 'agent_thought_chunk',
						messageId: 'thought-1',
						content: { type: 'text', text: 'Checking app.ts before editing.' },
					},
				},
			});
			send({
				jsonrpc: '2.0',
				method: 'session/update',
				params: {
					sessionId,
					update: {
						sessionUpdate: 'tool_call',
						toolCallId: 'call-edit-1',
						title: 'Edit src/app.ts',
						name: 'edit_file',
						kind: 'edit',
						status: 'pending',
						locations: [{ path: '/repo/src/app.ts', line: 1 }],
						rawInput: { path: '/repo/src/app.ts' },
					},
				},
			});
			pendingPermissionPrompt = { promptId: msg.id, sessionId };
			send({
				jsonrpc: '2.0',
				id: 7001,
				method: 'session/request_permission',
				params: {
					sessionId,
					toolCall: {
						toolCallId: 'call-edit-1',
						title: 'Edit src/app.ts',
						name: 'edit_file',
						kind: 'edit',
						status: 'pending',
					},
					options: [
						{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
						{ optionId: 'allow-always', name: 'Allow always', kind: 'allow_always' },
						{ optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
					],
				},
			});
			break;
		}
		case 'session/cancel': {
			if (pendingPermissionPrompt) {
				const { promptId } = pendingPermissionPrompt;
				pendingPermissionPrompt = null;
				send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'cancelled' } });
			}
			break;
		}
		case 'session/close': {
			send({ jsonrpc: '2.0', id: msg.id, result: {} });
			break;
		}
	}
});
`;

async function waitForState(
	getState: () => HarnessUiState,
	predicate: (state: HarnessUiState) => boolean,
	timeoutMs = 5000
): Promise<HarnessUiState> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		const current = getState();
		if (predicate(current)) {
			return current;
		}
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`Timed out waiting for AntigravitySession state. Last state: ${JSON.stringify({
		status: getState().status,
		isRunning: getState().isRunning,
		callbacks: getState().activeCallbacks.length,
		historyLen: getState().history.length,
		error: getState().errorMessage,
	})}`);
}

suite('AntigravitySession & AcpClient', () => {
	let tempDir: string;
	let mockScriptPath: string;

	setup(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omvs-agy-test-'));
		mockScriptPath = path.join(tempDir, 'mock-acp-server.js');
		fs.writeFileSync(mockScriptPath, MOCK_ACP_SERVER_SCRIPT, 'utf8');
	});

	teardown(() => {
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	test('drives full ACP lifecycle: models, effort labels, agents, permissions, streaming, diffs, elicitation, load, and delete', async () => {
		let latestState!: HarnessUiState;
		const session = new AntigravitySession({
			tabId: 'tab-agy-1',
			cwd: tempDir,
			args: [],
			hasUnderlyingTerminal: true,
			extensionVersion: '0.0.1',
			createClient: (opts) =>
				new AcpClient({
					...opts,
					spawnCommand: process.execPath,
					spawnArgs: [mockScriptPath],
					env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
				}),
		});

		const sub = session.onStateChange((state) => {
			latestState = state;
		});

		try {
			await session.start();
			const ready = await waitForState(
				() => latestState,
				(s) => s.status === 'ready' && s.commands.length === 2
			);

			assert.strictEqual(ready.harnessId, 'antigravity');
			assert.strictEqual(ready.displayName, 'Antigravity CLI');
			assert.strictEqual(ready.activeModel?.alias, 'gemini-neon');
			assert.deepStrictEqual(ready.activeModel?.thinkingLevels, ['low', 'medium', 'high', 'extra']);
			assert.deepStrictEqual(ready.activeModel?.thinkingLevelLabels, {
				low: 'Low',
				medium: 'Medium',
				high: 'High',
				extra: 'Extra',
			});
			assert.deepStrictEqual(
				ready.approvalPolicies.map((p) => p.name),
				['default', 'accept-edits', 'auto']
			);
			assert.strictEqual(ready.activeApprovalPolicy?.name, 'default');
			assert.deepStrictEqual(
				ready.agents.map((a) => ({ name: a.name, displayName: a.displayName, agentType: a.agentType })),
				[
					{ name: 'default', displayName: 'Default', agentType: 'agent' },
					{ name: 'plan', displayName: 'Plan', agentType: 'agent' },
				]
			);
			assert.strictEqual(ready.activeAgent?.name, 'default');
			assert.strictEqual(ready.capabilities?.canDeleteSession, true);
			assert.strictEqual(ready.capabilities?.supportsSteer, true);

			// Model & effort selection
			await session.handleAction({ type: 'setModel', modelAlias: 'gemini-helium', reasoningEffort: 'medium' });
			assert.strictEqual(latestState.activeModel?.alias, 'gemini-helium');
			assert.strictEqual(latestState.activeModel?.thinking, 'medium');
			assert.deepStrictEqual(latestState.activeModel?.thinkingLevelLabels, {
				low: 'Low',
				medium: 'Medium',
				high: 'High',
			});

			// Permission policy selection & switching to Plan agent and back restores previous permission policy
			await session.handleAction({ type: 'setApprovalPolicy', policyName: 'accept-edits' });
			assert.strictEqual(latestState.activeApprovalPolicy?.name, 'accept-edits');
			assert.strictEqual(latestState.activeAgent?.name, 'default');

			await session.handleAction({ type: 'setAgent', agentName: 'plan' });
			assert.strictEqual(latestState.activeAgent?.name, 'plan');
			assert.strictEqual(latestState.activeApprovalPolicy?.name, 'accept-edits');

			await session.handleAction({ type: 'setAgent', agentName: 'default' });
			assert.strictEqual(latestState.activeAgent?.name, 'default');
			assert.strictEqual(latestState.activeApprovalPolicy?.name, 'accept-edits');

			// Send prompt -> thought, tool_call + blocking permission request
			const promptPromise = session.handleAction({ type: 'sendPrompt', text: 'Update app.ts' });

			const blocked = await waitForState(
				() => latestState,
				(s) => s.activeCallbacks.length === 1
			);
			assert.strictEqual(blocked.title, 'Edit App Config');
			const permCb = blocked.activeCallbacks[0];
			assert.strictEqual(permCb.detail.kind, 'approval');
			assert.strictEqual(permCb.detail.permissionOptions?.length, 3);

			// Approve with ACP optionId
			await session.handleAction({
				type: 'answerApproval',
				callbackId: permCb.callbackId,
				decisionType: 'approve',
				optionId: 'allow-once',
			});
			await promptPromise;

			const completed = await waitForState(
				() => latestState,
				(s) => !s.isRunning && s.history.some((h) => h.type === 'message' && h.role === 'assistant')
			);
			const toolEntry = completed.history.find((h) => h.type === 'effect');
			assert.ok(toolEntry && toolEntry.type === 'effect');
			assert.strictEqual(toolEntry.state.status, 'completed');
			assert.strictEqual(toolEntry.detail.diffs?.length, 1);
			assert.strictEqual(toolEntry.detail.diffs?.[0].path, '/repo/src/app.ts');
			assert.strictEqual(toolEntry.detail.locations?.[0].line, 1);

			// Elicitation form flow
			const elicitPromise = session.handleAction({ type: 'sendPrompt', text: 'ask-form' });
			const waitingForm = await waitForState(
				() => latestState,
				(s) => s.activeCallbacks.some((c) => c.detail.kind === 'elicitation')
			);
			const elicitCb = waitingForm.activeCallbacks[0];
			assert.strictEqual(elicitCb.detail.kind, 'elicitation');
			assert.strictEqual(elicitCb.detail.fields.length, 2);

			await session.handleAction({
				type: 'answerElicitation',
				callbackId: elicitCb.callbackId,
				action: 'accept',
				content: { env: 'prod', dryRun: false },
			});
			await elicitPromise;

			const afterElicit = await waitForState(() => latestState, (s) => !s.isRunning);
			const lastMsg = [...afterElicit.history].reverse().find((h) => h.type === 'message' && h.role === 'assistant');
			assert.ok(lastMsg && lastMsg.type === 'message');
			assert.ok(
				lastMsg.content[0].type === 'text' &&
					lastMsg.content[0].text.includes('"env":"prod"')
			);

			// List (paginated via nextCursor), delete non-active session, load session, then delete active session
			await session.handleAction({ type: 'listSessions' });
			assert.deepStrictEqual(
				latestState.sessionList?.map((s) => s.id),
				['agy-prev-1', 'agy-prev-2']
			);

			await session.handleAction({ type: 'deleteSession', sessionId: 'agy-prev-2' });
			assert.deepStrictEqual(
				latestState.sessionList?.map((s) => s.id),
				['agy-prev-1']
			);

			await session.handleAction({ type: 'resumeSession', sessionId: 'agy-prev-1' });
			const loaded = await waitForState(
				() => latestState,
				(s) => s.status === 'ready' && s.sessionId === 'agy-prev-1'
			);
			assert.strictEqual(loaded.history.length, 2);

			await session.handleAction({ type: 'deleteSession', sessionId: 'agy-prev-1' });
			const afterActiveDelete = await waitForState(
				() => latestState,
				(s) => s.status === 'ready' && s.sessionId !== 'agy-prev-1'
			);
			assert.ok(afterActiveDelete.sessionId?.startsWith('agy-sess-'));
			assert.strictEqual(afterActiveDelete.history.length, 0);
			assert.deepStrictEqual(afterActiveDelete.sessionList, []);
		} finally {
			sub.dispose();
			await session.dispose();
		}
	});

	test('handles ACP -32000 authentication required flow and retries session open after authenticate', async () => {
		let latestState!: HarnessUiState;
		const session = new AntigravitySession({
			tabId: 'tab-agy-auth',
			cwd: tempDir,
			args: [],
			hasUnderlyingTerminal: false,
			extensionVersion: '0.0.1',
			createClient: (opts) =>
				new AcpClient({
					...opts,
					spawnCommand: process.execPath,
					spawnArgs: [mockScriptPath],
					env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', MOCK_REQUIRE_AUTH: '1' },
				}),
		});

		const sub = session.onStateChange((state) => {
			latestState = state;
		});

		try {
			await session.start();
			const needsAuth = await waitForState(
				() => latestState,
				(s) => s.status === 'needs_auth'
			);
			assert.strictEqual(needsAuth.authDetails?.methods.length, 2);
			assert.strictEqual(needsAuth.authDetails?.methods[0].id, 'oauth-personal');

			await session.handleAction({ type: 'authenticate', methodId: 'oauth-personal' });
			const ready = await waitForState(() => latestState, (s) => s.status === 'ready');
			assert.ok(ready.sessionId?.startsWith('agy-sess-'));
			assert.strictEqual(ready.authDetails, undefined);
		} finally {
			sub.dispose();
			await session.dispose();
		}
	});

	test('interruptTurn sends session/cancel, resolves pending permission, and marks tool cancelled', async () => {
		let latestState!: HarnessUiState;
		const session = new AntigravitySession({
			tabId: 'tab-agy-cancel',
			cwd: tempDir,
			args: [],
			hasUnderlyingTerminal: true,
			extensionVersion: '0.0.1',
			createClient: (opts) =>
				new AcpClient({
					...opts,
					spawnCommand: process.execPath,
					spawnArgs: [mockScriptPath],
					env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
				}),
		});

		const sub = session.onStateChange((state) => {
			latestState = state;
		});

		try {
			await session.start();
			await waitForState(() => latestState, (s) => s.status === 'ready');

			const promptPromise = session.handleAction({ type: 'sendPrompt', text: 'Update app.ts' });
			await waitForState(() => latestState, (s) => s.activeCallbacks.length === 1);

			await session.handleAction({ type: 'interruptTurn' });
			await promptPromise;

			const afterCancel = await waitForState(() => latestState, (s) => !s.isRunning);
			assert.strictEqual(afterCancel.activeCallbacks.length, 0);
			const toolEntry = afterCancel.history.find((h) => h.type === 'effect');
			assert.ok(toolEntry && toolEntry.type === 'effect');
			assert.strictEqual(toolEntry.state.status, 'cancelled');
		} finally {
			sub.dispose();
			await session.dispose();
		}
	});

	test('applies startup CLI flags (-c continue, --model, --effort, --mode) via ACP', async () => {
		let latestState!: HarnessUiState;
		const session = new AntigravitySession({
			tabId: 'tab-agy-flags',
			cwd: tempDir,
			args: ['-c', '--model', 'gemini-helium', '--effort', 'low', '--mode', 'plan'],
			hasUnderlyingTerminal: true,
			extensionVersion: '0.0.1',
			createClient: (opts) =>
				new AcpClient({
					...opts,
					spawnCommand: process.execPath,
					spawnArgs: [mockScriptPath],
					env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
				}),
		});

		const sub = session.onStateChange((state) => {
			latestState = state;
		});

		try {
			await session.start();
			const ready = await waitForState(() => latestState, (s) => s.status === 'ready');
			assert.strictEqual(ready.sessionId, 'agy-prev-1');
			assert.strictEqual(ready.title, 'Previous Refactor');
			assert.strictEqual(ready.history.length, 2);
			assert.strictEqual(ready.activeModel?.alias, 'gemini-helium');
			assert.strictEqual(ready.activeModel?.thinking, 'low');
			assert.strictEqual(ready.activeAgent?.name, 'plan');
			assert.strictEqual(ready.activeApprovalPolicy?.name, 'default');
		} finally {
			sub.dispose();
			await session.dispose();
		}
	});
});
