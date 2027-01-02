import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { VibeAppServerClient } from '../harnesses/vibe/appServerClient';
import { VibeSession } from '../harnesses/vibe/vibeSession';
import type { HarnessUiState } from '../protocol';

const MOCK_SERVER_SCRIPT = `
const readline = require('node:readline');

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let activeModelAlias = 'mistral-small';
let activeThinking = 'medium';
let activePolicy = 'ask';
let activeAgentName = 'default';

function send(msg) {
	process.stdout.write(JSON.stringify(msg) + '\\n');
}

function makeRuntime() {
	const models = [
		{
			name: 'mistral-small-latest',
			alias: 'mistral-small',
			thinking: activeModelAlias === 'mistral-small' ? activeThinking : 'medium',
			supportsImages: false,
			displayName: 'Mistral Small',
			thinkingLevels: ['off', 'low', 'medium', 'high'],
		},
		{
			name: 'mistral-large-4',
			alias: 'mistral-large-4',
			thinking: activeModelAlias === 'mistral-large-4' ? activeThinking : 'high',
			supportsImages: true,
			displayName: 'Mistral Large 4',
			thinkingLevels: ['low', 'medium', 'high'],
		},
	];
	const activeModel = models.find((m) => m.alias === activeModelAlias) || models[0];
	const policies = [
		{ name: 'ask', displayName: 'Ask', description: 'Ask before running tools', safety: 'neutral' },
		{ name: 'auto-approve', displayName: 'Auto Approve', description: 'Auto approve', safety: 'yolo' },
	];
	const activeApprovalPolicy = policies.find((p) => p.name === activePolicy) || policies[0];
	const agents = [
		{ name: 'default', displayName: 'Default', description: 'Default agent', agentType: 'agent' },
		{ name: 'plan', displayName: 'Plan', description: 'Planning agent', agentType: 'agent' },
	];
	const activeAgent = agents.find((a) => a.name === activeAgentName) || agents[0];
	return {
		config: {
			activeModel,
			activeModelPinned: true,
			defaultModelAlias: 'mistral-small',
			models,
			validationWarnings: [],
		},
		activeAgent,
		agents,
		activeApprovalPolicy,
		approvalPolicies: policies,
		skills: [
			{ name: 'review', description: 'Review changes', prompt: 'Review', userInvocable: true, enabled: true },
			{ name: 'Compact', description: 'Duplicate of server command', prompt: 'Compact', userInvocable: true, enabled: true },
			{ name: 'internal-only', description: 'Hidden skill', prompt: 'Hidden', userInvocable: false, enabled: true },
			{ name: 'disabled-skill', description: 'Disabled skill', prompt: 'Disabled', userInvocable: true, enabled: false },
		],
		tools: [{ name: 'bash' }],
		stats: {
			steps: 1,
			sessionPromptTokens: 100,
			sessionCompletionTokens: 50,
			sessionCachedTokens: 0,
			toolCallsAgreed: 0,
			toolCallsRejected: 0,
			toolCallsFailed: 0,
			toolCallsSucceeded: 0,
			contextTokens: 150,
			lastTurnPromptTokens: 100,
			lastTurnCompletionTokens: 50,
			lastTurnCachedTokens: 0,
			lastTurnDuration: 0.5,
			tokensPerSecond: 100,
		},
		contextWindow: 128000,
		issues: [],
	};
}

let callbackAcked = false;

rl.on('line', (line) => {
	if (!line.trim()) return;
	const msg = JSON.parse(line);

	// Response to our server-initiated callback/call request
	if (msg.id === 9001 && msg.result) {
		callbackAcked = msg.result.accepted === true && msg.result.callbackId === 'cb-1';
		return;
	}

	if (!msg.method) return;

	switch (msg.method) {
		case 'initialize':
			if (!msg.params || !msg.params.clientInfo || msg.params.clientInfo.entrypoint !== 'cli') {
				send({
					jsonrpc: '2.0',
					id: msg.id,
					error: { code: 'invalid_params', message: 'Expected clientInfo.entrypoint === "cli"' },
				});
				break;
			}
			send({
				jsonrpc: '2.0',
				id: msg.id,
				result: { serverInfo: { name: 'mock-vibe', version: '3.2.9' }, protocolVersion: 1 },
			});
			break;
		case 'initialized':
			break;
		case 'workspace/trust/status':
			send({ jsonrpc: '2.0', id: msg.id, result: { status: 'trusted', details: null } });
			break;
		case 'session/start':
			send({
				jsonrpc: '2.0',
				id: msg.id,
				result: {
					lastEventId: 1,
					state: {
						eventId: 1,
						session: {
							id: 'sess-mock-1',
							title: 'Mock Session',
							status: { type: 'idle' },
							createdAt: 1000,
							updatedAt: 1000,
						},
						history: [],
						turns: [],
						activeCallbacks: [],
					},
				},
			});
			break;
		case 'runtime/read':
			send({
				jsonrpc: '2.0',
				id: msg.id,
				result: { runtime: makeRuntime(), sessionLog: { enabled: true, path: '/tmp/log.json' }, ready: true },
			});
			break;
		case 'commands/list':
			send({
				jsonrpc: '2.0',
				id: msg.id,
				result: { commands: [{ name: 'compact', description: 'Compact context' }] },
			});
			break;
		case 'config/model/write':
			if (msg.params.reasoningEffort === '') {
				send({
					jsonrpc: '2.0',
					id: msg.id,
					error: { code: 'invalid_params', message: 'reasoningEffort must not be empty string' },
				});
				break;
			}
			if (msg.params.modelAlias) activeModelAlias = msg.params.modelAlias;
			if (msg.params.reasoningEffort) activeThinking = msg.params.reasoningEffort;
			send({
				jsonrpc: '2.0',
				id: msg.id,
				result: { runtime: makeRuntime(), status: 'applied', rejected: false, failures: [] },
			});
			break;
		case 'session/approvalPolicy/update':
			activePolicy = msg.params.approvalPolicy;
			send({
				jsonrpc: '2.0',
				id: msg.id,
				result: { runtime: makeRuntime(), status: 'applied' },
			});
			break;
		case 'session/agent/update':
			activeAgentName = msg.params.agentName;
			send({
				jsonrpc: '2.0',
				id: msg.id,
				result: { runtime: makeRuntime(), status: 'applied' },
			});
			break;
		case 'session/list':
			send({
				jsonrpc: '2.0',
				id: msg.id,
				result: {
					items: [
						{
							id: 'sess-mock-1',
							title: 'Mock Session',
							status: { type: 'idle' },
							createdAt: 1000,
							updatedAt: 1000,
						},
					],
				},
			});
			break;
		case 'turn/start':
			send({
				jsonrpc: '2.0',
				id: msg.id,
				result: {
					lastEventId: 2,
					turn: { id: 'turn-1', sessionId: 'sess-mock-1', status: 'in_progress', startedAt: 1001 },
				},
			});
			send({
				jsonrpc: '2.0',
				method: 'turn/started',
				params: {
					eventId: 2,
					sessionId: 'sess-mock-1',
					emittedAt: 1001,
					turn: { id: 'turn-1', sessionId: 'sess-mock-1', status: 'in_progress', startedAt: 1001 },
				},
			});
			send({
				jsonrpc: '2.0',
				method: 'history/entryAdded',
				params: {
					eventId: 3,
					sessionId: 'sess-mock-1',
					emittedAt: 1002,
					turnId: 'turn-1',
					entry: {
						id: 'entry-assistant-1',
						sessionId: 'sess-mock-1',
						turnId: 'turn-1',
						createdAt: 1002,
						updatedAt: 1002,
						generationStatus: 'in_progress',
						type: 'message',
						role: 'assistant',
						content: [{ type: 'text', text: 'Hello' }],
					},
				},
			});
			send({
				jsonrpc: '2.0',
				method: 'history/entryUpdated',
				params: {
					eventId: 4,
					sessionId: 'sess-mock-1',
					emittedAt: 1003,
					turnId: 'turn-1',
					entryId: 'entry-assistant-1',
					patch: [{ op: 'append', path: '/content/0/text', value: ' world!' }],
				},
			});
			// Server-initiated approval callback request (numeric id!)
			send({
				jsonrpc: '2.0',
				id: 9001,
				method: 'callback/call',
				params: {
					callback: {
						id: 'entry-cb-1',
						sessionId: 'sess-mock-1',
						turnId: 'turn-1',
						createdAt: 1004,
						updatedAt: 1004,
						generationStatus: 'in_progress',
						type: 'callback',
						callbackId: 'cb-1',
						title: 'Run shell command',
						detail: {
							kind: 'approval',
							effect: {
								kind: 'shell',
								toolName: 'bash',
								display: { summary: 'echo hi', statusText: 'Running' },
								input: { command: 'echo hi' },
							},
							choices: ['approve', 'deny'],
							pathScopeChoices: [],
						},
						state: { status: 'open' },
					},
				},
			});
			break;
		case 'callback/result':
			send({
				jsonrpc: '2.0',
				id: msg.id,
				result: { lastEventId: 5, accepted: true, callbackAcked },
			});
			break;
		case 'turn/interrupt':
			send({ jsonrpc: '2.0', id: msg.id, result: { lastEventId: 6, accepted: true } });
			send({
				jsonrpc: '2.0',
				method: 'turn/completed',
				params: {
					eventId: 6,
					sessionId: 'sess-mock-1',
					emittedAt: 1005,
					turn: {
						id: 'turn-1',
						sessionId: 'sess-mock-1',
						status: 'interrupted',
						startedAt: 1001,
						completedAt: 1005,
						retryable: true,
					},
				},
			});
			break;
		case 'session/stop':
			send({ jsonrpc: '2.0', id: msg.id, result: { closed: true } });
			break;
	}
});

rl.on('close', () => {
	process.exit(0);
});
`;

function waitForState(
	session: VibeSession,
	predicate: (state: HarnessUiState) => boolean
): Promise<HarnessUiState> {
	return new Promise<HarnessUiState>((resolve) => {
		let sub: { dispose(): void } | undefined;
		let done = false;
		sub = session.onStateChange((state) => {
			if (!done && predicate(state)) {
				done = true;
				sub?.dispose();
				resolve(state);
			}
		});
		if (done) {
			sub.dispose();
		}
	});
}

suite('VibeSession integration (mock vibe-app-server)', () => {
	let tempDir: string;
	let scriptPath: string;

	setup(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omvs-vibe-mock-'));
		scriptPath = path.join(tempDir, 'mock-vibe-server.cjs');
		fs.writeFileSync(scriptPath, MOCK_SERVER_SCRIPT, 'utf8');
	});

	teardown(() => {
		try {
			fs.rmSync(tempDir, { recursive: true, force: true });
		} catch {
			// Ignore temp cleanup errors.
		}
	});

	test('full protocol flow: start, stream patch, model/effort/policy switch, callback ack & answer, interrupt, dispose', async function () {
		this.timeout(15_000);

		const session = new VibeSession({
			tabId: 'tab-1',
			cwd: tempDir,
			args: [],
			hasUnderlyingTerminal: true,
			extensionVersion: '0.0.1',
			createClient: (opts) =>
				new VibeAppServerClient({
					...opts,
					spawnCommand: process.execPath,
					spawnArgs: [scriptPath],
				}),
		});

		try {
			const readyPromise = waitForState(session, (s) => s.status === 'ready');
			await session.start();
			const ready = await readyPromise;
			assert.strictEqual(ready.sessionId, 'sess-mock-1');
			assert.strictEqual(ready.capabilities?.canDeleteSession, false);
			assert.strictEqual(ready.capabilities?.supportsSteer, true);
			assert.strictEqual(ready.models.length, 2);
			assert.strictEqual(ready.activeModel?.alias, 'mistral-small');
			assert.strictEqual(ready.approvalPolicies.length, 2);
			assert.strictEqual(ready.activeApprovalPolicy?.name, 'ask');
			assert.strictEqual(ready.agents.length, 2);
			assert.strictEqual(ready.activeAgent?.name, 'default');
			assert.ok(ready.builtinCommands && ready.builtinCommands.length === 7);
			assert.deepStrictEqual(
				ready.builtinCommands.map((c) => c.name),
				['compact', 'clear', 'reload', 'retry', 'log', 'usage', 'help']
			);
			assert.deepStrictEqual(
				ready.commands.map((c) => c.name),
				['compact', 'review']
			);

			// List sessions
			const afterListPromise = waitForState(
				session,
				(s) => Array.isArray(s.sessionList) && s.sessionList.length === 1
			);
			await session.handleAction({ type: 'listSessions' });
			const afterList = await afterListPromise;
			assert.strictEqual(afterList.sessionList?.[0]?.id, 'sess-mock-1');

			// Switch agent
			const afterAgentPromise = waitForState(
				session,
				(s) => s.activeAgent?.name === 'plan'
			);
			await session.handleAction({
				type: 'setAgent',
				agentName: 'plan',
			});
			const afterAgent = await afterAgentPromise;
			assert.strictEqual(afterAgent.activeAgent?.displayName, 'Plan');

			// Switch model & reasoning effort (also verify empty reasoningEffort is normalized to null)
			const afterModelPromise = waitForState(
				session,
				(s) => s.activeModel?.alias === 'mistral-large-4' && s.activeModel?.thinking === 'high'
			);
			await session.handleAction({
				type: 'setModel',
				modelAlias: 'mistral-large-4',
				reasoningEffort: 'high',
				sessionOnly: false,
			});
			const afterModel = await afterModelPromise;
			assert.strictEqual(afterModel.activeModel?.displayName, 'Mistral Large 4');

			const afterEmptyEffortPromise = waitForState(
				session,
				(s) => s.activeModel?.alias === 'mistral-small'
			);
			await session.handleAction({
				type: 'setModel',
				modelAlias: 'mistral-small',
				reasoningEffort: '',
				sessionOnly: false,
			});
			const afterEmptyEffort = await afterEmptyEffortPromise;
			assert.strictEqual(afterEmptyEffort.activeModel?.alias, 'mistral-small');
			assert.strictEqual(afterEmptyEffort.notices.length, 0);

			// Switch approval policy
			const afterPolicyPromise = waitForState(
				session,
				(s) => s.activeApprovalPolicy?.name === 'auto-approve'
			);
			await session.handleAction({
				type: 'setApprovalPolicy',
				policyName: 'auto-approve',
			});
			const afterPolicy = await afterPolicyPromise;
			assert.strictEqual(afterPolicy.activeApprovalPolicy?.safety, 'yolo');

			// Send prompt -> receives streamed append patch AND server-initiated callback/call
			const withStreamAndCallbackPromise = waitForState(
				session,
				(s) =>
					s.activeCallbacks.length === 1 &&
					s.history.some(
						(entry) =>
							entry.type === 'message' &&
							entry.id === 'entry-assistant-1' &&
							entry.content[0]?.type === 'text' &&
							entry.content[0].text === 'Hello world!'
					)
			);
			await session.handleAction({ type: 'sendPrompt', text: 'Run echo hi' });
			const withStreamAndCallback = await withStreamAndCallbackPromise;
			assert.strictEqual(withStreamAndCallback.activeCallbacks[0].callbackId, 'cb-1');

			// Answer approval callback
			const afterApprovalPromise = waitForState(
				session,
				(s) => s.activeCallbacks.length === 0
			);
			await session.handleAction({
				type: 'answerApproval',
				callbackId: 'cb-1',
				decisionType: 'approve',
			});
			await afterApprovalPromise;

			// Interrupt running turn
			const afterInterruptPromise = waitForState(
				session,
				(s) => !s.isRunning
			);
			await session.handleAction({ type: 'interruptTurn' });
			const afterInterrupt = await afterInterruptPromise;
			assert.strictEqual(afterInterrupt.isRunning, false);
		} finally {
			await session.dispose();
		}
	});
});
