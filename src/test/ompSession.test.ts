import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { OmpRpcClient } from '../harnesses/omp/ompRpcClient';
import { OmpSession } from '../harnesses/omp/ompSession';
import type { OmpStoredSession } from '../harnesses/omp/ompSessionStore';
import type { HarnessUiState } from '../protocol';

const MOCK_OMP_RPC_SERVER = String.raw`
const readline = require('node:readline');

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

let sessionId = 'omp-sess-1';
let sessionName = '';
let activeModel = {
	id: 'gemini-4-neon',
	provider: 'antigravity-cli',
	name: 'Gemini 4 Neon',
	contextWindow: 1000000,
	input: ['text', 'image'],
	thinking: { defaultLevel: 'high', efforts: ['low', 'medium', 'high', 'xhigh'] },
};
let thinkingLevel = 'high';
let thinkingLevels = ['auto', 'low', 'medium', 'high', 'xhigh'];
let planModeEnabled = false;
let autoCompactionEnabled = true;
let advisorEnabled = false;
let extendedContextEnabled = false;
let fastModeEnabled = false;
let fastModeSupported = true;
let steeringMode = 'one-at-a-time';
let activePreset = null;
let goal = null;
let isStreaming = false;
let todoPhases = [];
let cost = 0.0012;
let contextTokens = 4200;
let messages = [];
let steeredMessages = [];
let followUpMessages = [];
let unexpectedUiResponses = [];
let abortedCount = 0;
let pendingUiResolvers = new Map();

const models = [
	activeModel,
	{
		id: 'mistral-5-0-flash',
		provider: 'mistral',
		name: 'Mistral 5 Flash',
		contextWindow: 256000,
		input: ['text'],
		thinking: { defaultLevel: 'medium', efforts: ['off', 'low', 'medium', 'high'] },
	},
];

function send(obj) {
	process.stdout.write(JSON.stringify(obj) + '\n');
}

function respond(id, command, data, error) {
	if (error) {
		send({ id, type: 'response', command, success: false, error });
	} else {
		send({ id, type: 'response', command, success: true, data });
	}
}

function buildState() {
	return {
		model: activeModel,
		thinkingLevel,
		configuredThinkingLevel: thinkingLevel,
		thinkingLevels,
		isStreaming,
		isCompacting: false,
		steeringMode,
		followUpMode: 'one-at-a-time',
		interruptMode: 'immediate',
		sessionId,
		sessionName: sessionName || undefined,
		autoCompactionEnabled,
		queuedMessageCount: 0,
		todoPhases,
		fastModeEnabled,
		fastModeActive: fastModeEnabled,
		fastModeSupported,
		slowModeEnabled: false,
		slowModeSupported: false,
		planModeEnabled,
		extendedContextEnabled,
		advisorEnabled,
		advisors: advisorEnabled ? [{ name: 'default', status: 'running', model: { provider: 'anthropic', id: 'claude-opus' } }] : [],
		tokensPerSecond: 84,
		messageCount: messages.length,
		contextUsage: {
			tokens: contextTokens,
			contextWindow: activeModel.contextWindow,
			percent: (contextTokens / activeModel.contextWindow) * 100,
		},
		modelPresets: {
			names: ['fast', 'deep'],
			active: activePreset,
		},
		goal,
		loop: null,
	};
}

// Emit startup ready + available commands
send({ type: 'ready', protocolVersion: 1, supportedProtocolVersions: [1, 2], supportsBashExcludeFromContext: true });
send({
	type: 'available_commands_update',
	commands: [
		{ name: 'plan', description: 'Toggle plan mode', input: { hint: '[on|off|prompt]' }, source: 'builtin' },
		{ name: 'goal', description: 'Toggle goal mode', input: { hint: '[objective]' }, source: 'builtin' },
		{ name: 'commit', description: 'Commit agent changes', source: 'builtin' },
	],
});

rl.on('line', (line) => {
	const trimmed = line.trim();
	if (!trimmed) return;
	let msg;
	try {
		msg = JSON.parse(trimmed);
	} catch {
		return;
	}

	if (msg.type === 'extension_ui_response') {
		const resolver = pendingUiResolvers.get(msg.id);
		if (resolver) {
			pendingUiResolvers.delete(msg.id);
			resolver(msg);
		} else {
			unexpectedUiResponses.push(msg);
		}
		return;
	}

	const id = msg.id;
	switch (msg.type) {
		case 'get_state':
			respond(id, 'get_state', buildState());
			return;
		case 'get_available_models':
			respond(id, 'get_available_models', { models });
			return;
		case 'get_session_stats':
			respond(id, 'get_session_stats', {
				sessionId,
				userMessages: 1,
				assistantMessages: 1,
				toolCalls: 1,
				toolResults: 1,
				totalMessages: messages.length,
				tokens: { input: 3000, output: 1200, reasoning: 200, cacheRead: 500, cacheWrite: 0, total: 4200 },
				cost,
				contextUsage: { tokens: contextTokens, contextWindow: activeModel.contextWindow },
			});
			return;
		case 'get_messages':
			respond(id, 'get_messages', { messages });
			return;
		case 'set_model': {
			const found = models.find((m) => m.provider === msg.provider && m.id === msg.modelId);
			if (!found) {
				respond(id, 'set_model', undefined, 'Model not found');
				return;
			}
			activeModel = found;
			thinkingLevels = ['auto', ...found.thinking.efforts];
			send({ type: 'model_changed', model: activeModel });
			respond(id, 'set_model', activeModel);
			return;
		}
		case 'set_thinking_level':
			thinkingLevel = msg.level;
			send({ type: 'thinking_level_changed', thinkingLevel });
			respond(id, 'set_thinking_level');
			return;
		case 'set_auto_compaction':
			autoCompactionEnabled = Boolean(msg.enabled);
			respond(id, 'set_auto_compaction');
			return;
		case 'set_fast_mode':
			fastModeEnabled = Boolean(msg.enabled);
			respond(id, 'set_fast_mode', { enabled: fastModeEnabled, active: fastModeEnabled });
			return;
		case 'set_steering_mode':
			steeringMode = msg.mode;
			respond(id, 'set_steering_mode');
			return;
		case 'set_session_name':
			sessionName = msg.name;
			respond(id, 'set_session_name');
			return;
		case 'new_session':
			sessionId = 'omp-sess-new';
			sessionName = '';
			messages = [];
			todoPhases = [];
			goal = null;
			respond(id, 'new_session', { cancelled: false });
			return;
		case 'switch_session':
			if (typeof msg.sessionPath !== 'string' || !msg.sessionPath) {
				respond(id, 'switch_session', undefined, 'sessionPath is required');
				return;
			}
			sessionId = 'omp-sess-resumed';
			sessionName = 'Resumed Session';
			messages = [
				{ role: 'user', content: [{ type: 'text', text: 'Previous question' }], timestamp: 1700000000000 },
				{ role: 'assistant', content: [{ type: 'text', text: 'Previous answer' }], timestamp: 1700000001000 },
			];
			respond(id, 'switch_session', { cancelled: false });
			return;
		case 'compact':
			respond(id, 'compact', { summary: 'Compacted summary text', tokensBefore: 50000 });
			return;
		case 'bash':
			respond(id, 'bash', { exitCode: 0, cancelled: false, output: 'hello from bash\n' });
			return;
		case 'steer':
			steeredMessages.push(msg.message);
			if (msg.message === 'trigger-cancel-ui') {
				send({
					type: 'extension_ui_request',
					id: 'ui-cancel-frame',
					method: 'cancel',
					targetId: 'ui-cancel-target',
				});
				send({
					type: 'tool_execution_end',
					toolCallId: 'tc-cancel',
					toolName: 'bash',
					result: { content: [{ type: 'text', text: 'cancelled' }] },
					isError: true,
				});
				isStreaming = false;
				send({ type: 'agent_end', messages: [] });
			}
			respond(id, 'steer');
			return;
		case 'follow_up':
			followUpMessages.push(msg.message);
			send({ type: 'command_output', text: 'FOLLOW_UP_QUEUED:' + msg.message });
			respond(id, 'follow_up');
			return;
		case 'abort':
			abortedCount += 1;
			isStreaming = false;
			send({ type: 'agent_end', messages });
			respond(id, 'abort');
			return;
		case 'prompt': {
			const text = String(msg.message || '');
			if (text === '/plan on') {
				planModeEnabled = true;
				send({ type: 'command_output', text: 'Plan mode on.' });
				respond(id, 'prompt', { agentInvoked: false });
				return;
			}
			if (text === '/plan off') {
				planModeEnabled = false;
				send({ type: 'command_output', text: 'Plan mode off.' });
				respond(id, 'prompt', { agentInvoked: false });
				return;
			}
			if (text === '/advisor on') {
				advisorEnabled = true;
				send({ type: 'command_output', text: 'Advisor enabled.' });
				respond(id, 'prompt', { agentInvoked: false });
				return;
			}
			if (text === '/extended-context on') {
				extendedContextEnabled = true;
				send({ type: 'command_output', text: 'Extended context enabled.' });
				respond(id, 'prompt', { agentInvoked: false });
				return;
			}
			if (text.startsWith('/modelpreset switch ')) {
				activePreset = text.slice('/modelpreset switch '.length).trim();
				send({ type: 'command_output', text: 'Switched preset to ' + activePreset });
				respond(id, 'prompt', { agentInvoked: false });
				return;
			}
			if (text.startsWith('/goal ')) {
				goal = { objective: text.slice('/goal '.length).trim(), status: 'active', paused: false };
				send({ type: 'command_output', text: 'Goal started.' });
				respond(id, 'prompt', { agentInvoked: false });
				return;
			}
			if (text === 'run-interactive-turn') {
				isStreaming = true;
				respond(id, 'prompt');
				send({ type: 'agent_start' });
				send({ type: 'turn_start' });
				send({ type: 'message_start', message: { role: 'user', content: [{ type: 'text', text }] } });
				send({ type: 'message_start', message: { role: 'assistant', content: [] } });
				send({ type: 'message_update', assistantMessageEvent: { type: 'thinking_start' } });
				send({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'Planning edits...' } });
				send({ type: 'message_update', assistantMessageEvent: { type: 'thinking_end', content: 'Planning edits...' } });
				send({ type: 'tool_execution_start', toolCallId: 'tc-todo', toolName: 'todo', args: { op: 'init' } });
				todoPhases = [{ name: 'Build', tasks: [{ content: 'Wire OMP', status: 'in_progress' }] }];
				send({
					type: 'tool_execution_end',
					toolCallId: 'tc-todo',
					toolName: 'todo',
					result: { content: [{ type: 'text', text: '1 task active' }], details: { phases: todoPhases } },
					isError: false,
				});
				send({ type: 'tool_execution_start', toolCallId: 'tc-bash', toolName: 'bash', args: { command: 'echo ok' } });
				send({
					type: 'extension_ui_request',
					id: 'ui-approve-1',
					method: 'select',
					title: 'Allow tool: bash\nCommand: echo ok',
					options: ['Approve', 'Approve bash for this session', 'Deny'],
					approval: true,
					toolCallId: 'tc-bash',
				});
				pendingUiResolvers.set('ui-approve-1', (approvalResp) => {
					send({
						type: 'tool_execution_end',
						toolCallId: 'tc-bash',
						toolName: 'bash',
						result: { content: [{ type: 'text', text: 'approved:' + approvalResp.value }] },
						isError: false,
					});
					send({
						type: 'extension_ui_request',
						id: 'ui-form-1',
						method: 'form',
						html: '<form><fieldset><legend>Choose mode</legend><label><input type="radio" name="choice" value="fast" checked>Fast</label><label><input type="radio" name="choice" value="safe">Safe</label></fieldset></form>',
					});
					pendingUiResolvers.set('ui-form-1', (formResp) => {
						const picked = formResp.data && formResp.data.choice ? formResp.data.choice : 'none';
						send({ type: 'message_update', assistantMessageEvent: { type: 'text_start' } });
						send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Done with ' + picked } });
						send({ type: 'message_update', assistantMessageEvent: { type: 'text_end', content: 'Done with ' + picked } });
						send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Done with ' + picked }] } });
						isStreaming = false;
						cost += 0.0025;
						send({ type: 'agent_end', messages: [] });
					});
				});
				return;
			}
			if (text === 'run-auto-approve-turn') {
				isStreaming = true;
				respond(id, 'prompt');
				send({ type: 'agent_start' });
				send({ type: 'turn_start' });
				send({ type: 'tool_execution_start', toolCallId: 'tc-auto-bash', toolName: 'bash', args: { command: 'echo auto' } });
				send({
					type: 'extension_ui_request',
					id: 'ui-auto-approve-1',
					method: 'select',
					title: 'Allow tool: bash\nCommand: echo auto',
					options: ['Approve', 'Approve bash for this session', 'Deny'],
					approval: true,
					toolCallId: 'tc-auto-bash',
				});
				pendingUiResolvers.set('ui-auto-approve-1', (approvalResp) => {
					send({
						type: 'tool_execution_end',
						toolCallId: 'tc-auto-bash',
						toolName: 'bash',
						result: { content: [{ type: 'text', text: 'auto-approved:' + approvalResp.value }] },
						isError: false,
					});
					isStreaming = false;
					send({ type: 'agent_end', messages: [] });
				});
				return;
			}
			if (text === 'run-long-turn') {
				isStreaming = true;
				respond(id, 'prompt');
				send({ type: 'agent_start' });
				send({ type: 'message_start', message: { role: 'assistant', content: [] } });
				send({ type: 'message_update', assistantMessageEvent: { type: 'text_start' } });
				send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Working...' } });
				return;
			}
			if (text === 'run-cancelled-ui') {
				isStreaming = true;
				respond(id, 'prompt');
				send({ type: 'agent_start' });
				send({ type: 'tool_execution_start', toolCallId: 'tc-cancel', toolName: 'bash', args: { command: 'sleep 1' } });
				send({
					type: 'extension_ui_request',
					id: 'ui-cancel-target',
					method: 'select',
					title: 'Allow tool: bash',
					options: ['Approve', 'Deny'],
					approval: true,
					toolCallId: 'tc-cancel',
				});
				return;
			}
			if (text === '/trigger-cancel-ui') {
				send({
					type: 'extension_ui_request',
					id: 'ui-cancel-frame',
					method: 'cancel',
					targetId: 'ui-cancel-target',
				});
				send({
					type: 'tool_execution_end',
					toolCallId: 'tc-cancel',
					toolName: 'bash',
					result: { content: [{ type: 'text', text: 'cancelled' }] },
					isError: true,
				});
				isStreaming = false;
				send({ type: 'agent_end', messages: [] });
				respond(id, 'prompt', { agentInvoked: false });
				return;
			}
			if (text === '/check-unexpected-ui') {
				send({ type: 'command_output', text: 'UNEXPECTED_UI_COUNT:' + unexpectedUiResponses.length });
				respond(id, 'prompt', { agentInvoked: false });
				return;
			}
			respond(id, 'prompt', { agentInvoked: false });
			return;
		}
		default:
			respond(id, msg.type, undefined, 'Unknown command: ' + msg.type);
	}
});
`;

function waitForState(
	session: OmpSession,
	predicate: (state: HarnessUiState) => boolean,
	timeoutMs: number = 5_000
): Promise<HarnessUiState> {
	return new Promise<HarnessUiState>((resolve, reject) => {
		let lastStatus = 'unknown';
		let settled = false;
		let sub: { dispose(): void } | undefined;
		// Real child-process IPC integration test safety deadline.
		const timer = setTimeout(() => {
			if (!settled) {
				settled = true;
				sub?.dispose();
				reject(new Error(`Timed out waiting for expected OMP UI state. Last status=${lastStatus}`));
			}
		}, timeoutMs);

		sub = session.onStateChange((state) => {
			lastStatus = state.status;
			if (!settled && predicate(state)) {
				settled = true;
				clearTimeout(timer);
				sub?.dispose();
				resolve(state);
			}
		});
		if (settled) {
			sub.dispose();
		}
	});
}

suite('ompSession', () => {
	let tempDir: string;
	let mockScriptPath: string;

	setup(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omvs-omp-test-'));
		mockScriptPath = path.join(tempDir, 'mock-omp-rpc.js');
		fs.writeFileSync(mockScriptPath, MOCK_OMP_RPC_SERVER, 'utf8');
	});

	teardown(() => {
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	test('drives full OMP RPC-UI lifecycle: models, thinking, agents, approval policies, approvals, ask form, bash, and sessions', async function () {
		this.timeout(15_000);

		const storedSessions: OmpStoredSession[] = [
			{
				id: 'omp-sess-resumed',
				filePath: path.join(tempDir, 'resumed.jsonl'),
				title: 'Resumed Session',
				cwd: tempDir,
				createdAt: 1700000000000,
				updatedAt: 1700000005000,
			},
		];

		let latestState!: HarnessUiState;
		let trackAutoApproveCallbacks = false;
		let sawAutoApproveCallback = false;
		const session = new OmpSession({
			tabId: 'tab-omp-1',
			cwd: tempDir,
			args: [],
			hasUnderlyingTerminal: true,
			extensionVersion: '0.0.1',
			sessionLister: () => storedSessions,
			clientFactory: (opts) =>
				new OmpRpcClient({
					...opts,
					spawnCommand: process.execPath,
					spawnArgs: [mockScriptPath],
					env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
				}),
		});

		const sub = session.onStateChange((state) => {
			latestState = state;
			if (
				trackAutoApproveCallbacks &&
				state.activeCallbacks.some((cb) => cb.detail.kind === 'approval')
			) {
				sawAutoApproveCallback = true;
			}
		});

		try {
			await session.start();
			const ready = await waitForState(
				session,
				(s) => s.status === 'ready' && s.commands.length === 3
			);

			assert.strictEqual(ready.harnessId, 'omp');
			assert.strictEqual(ready.displayName, 'OMP');
			assert.strictEqual(ready.activeModel?.alias, 'antigravity-cli/gemini-4-neon');
			assert.deepStrictEqual(ready.activeModel?.thinkingLevels, [
				'auto',
				'low',
				'medium',
				'high',
				'xhigh',
			]);
			assert.deepStrictEqual(
				ready.agents.map((a) => a.name),
				['default', 'plan']
			);
			assert.ok(ready.agents.every((a) => a.agentType === 'agent'));
			assert.strictEqual(ready.activeAgent?.name, 'default');
			assert.deepStrictEqual(
				ready.approvalPolicies.map((p) => p.name),
				['ask', 'auto']
			);
			assert.strictEqual(ready.activeApprovalPolicy?.name, 'ask');
			assert.strictEqual(ready.capabilities?.canDeleteSession, true);
			assert.strictEqual(ready.capabilities?.supportsSteer, true);

			// Switch model & thinking level
			await session.handleAction({
				type: 'setModel',
				modelAlias: 'mistral/mistral-5-0-flash',
				reasoningEffort: 'medium',
			});
			assert.strictEqual(latestState.activeModel?.alias, 'mistral/mistral-5-0-flash');
			assert.strictEqual(latestState.activeModel?.thinking, 'medium');

			// Switch agent into Plan mode
			await session.handleAction({ type: 'setAgent', agentName: 'plan' });
			assert.strictEqual(latestState.activeAgent?.name, 'plan');

			// Run interactive turn: thinking + bash approval (ask mode) + ask form + streamed answer
			await session.handleAction({ type: 'sendPrompt', text: 'run-interactive-turn' });

			const awaitingApproval = await waitForState(
				session,
				(s) => s.activeCallbacks.length === 1 && s.activeCallbacks[0].detail.kind === 'approval'
			);

			await session.handleAction({
				type: 'answerApproval',
				callbackId: awaitingApproval.activeCallbacks[0].callbackId,
				decisionType: 'approve',
				optionId: 'Approve',
			});

			const awaitingForm = await waitForState(
				session,
				(s) => s.activeCallbacks.length === 1 && s.activeCallbacks[0].detail.kind === 'elicitation'
			);
			await session.handleAction({
				type: 'answerElicitation',
				callbackId: awaitingForm.activeCallbacks[0].callbackId,
				action: 'accept',
				content: { choice: 'safe' },
			});

			const finished = await waitForState(
				session,
				(s) =>
					!s.isRunning &&
					s.history.some(
						(e) =>
							e.type === 'message' &&
							e.role === 'assistant' &&
							e.content[0]?.type === 'text' &&
							e.content[0].text.includes('Done with safe')
					)
			);
			assert.ok(
				finished.history.some((e) => e.type === 'reasoning' && e.text.includes('Planning edits'))
			);
			assert.ok(
				finished.history.some(
					(e) =>
						e.type === 'effect' &&
						e.detail.toolName === 'bash' &&
						e.state.status === 'completed' &&
						e.state.outputText?.includes('approved:Approve')
				)
			);

			// Switch to Auto-approve policy and verify approval requests auto-resolve without a callback card
			await session.handleAction({ type: 'setApprovalPolicy', policyName: 'auto' });
			assert.strictEqual(latestState.activeApprovalPolicy?.name, 'auto');

			trackAutoApproveCallbacks = true;
			await session.handleAction({ type: 'sendPrompt', text: 'run-auto-approve-turn' });
			const autoApproved = await waitForState(
				session,
				(s) =>
					!s.isRunning &&
					s.history.some(
						(e) =>
							e.type === 'effect' &&
							e.detail.toolName === 'bash' &&
							e.state.status === 'completed' &&
							e.state.outputText?.includes('auto-approved:Approve')
					)
			);
			trackAutoApproveCallbacks = false;
			assert.strictEqual(sawAutoApproveCallback, false);
			assert.strictEqual(autoApproved.activeCallbacks.length, 0);

			// Direct bash shortcut `!echo hi`
			await session.handleAction({ type: 'sendPrompt', text: '!echo hi' });
			assert.ok(
				latestState.history.some(
					(e) =>
						e.type === 'effect' &&
						e.detail.toolName === 'bash' &&
						e.state.status === 'completed' &&
						e.state.outputText?.includes('hello from bash')
				)
			);

			// Local slash commands `/rename`, `/compact`, `/resume`, and `newSession`
			await session.handleAction({ type: 'sendPrompt', text: '/rename My OMP Session' });
			assert.strictEqual(latestState.title, 'My OMP Session');

			await session.handleAction({ type: 'sendPrompt', text: '/compact' });
			assert.ok(
				latestState.history.some(
					(e) => e.type === 'checkpoint' && e.message?.includes('Compacted summary text')
				)
			);

			// Resume by ID prefix without opening listSessions first (resolves to sessionPath)
			await session.handleAction({ type: 'sendPrompt', text: '/resume omp-sess-res' });
			assert.strictEqual(latestState.sessionId, 'omp-sess-resumed');
			assert.ok(
				latestState.history.some(
					(e) =>
						e.type === 'message' &&
						e.role === 'user' &&
						e.content[0]?.type === 'text' &&
						e.content[0].text === 'Previous question'
				)
			);

			await session.handleAction({ type: 'newSession' });
			assert.strictEqual(latestState.sessionId, 'omp-sess-new');
			assert.strictEqual(latestState.history.length, 0);
		} finally {
			sub.dispose();
			await session.dispose();
		}
	});

	test('supports --goal startup flag, steering while running, and abort', async function () {
		this.timeout(15_000);

		let latestState!: HarnessUiState;
		const session = new OmpSession({
			tabId: 'tab-omp-2',
			cwd: tempDir,
			args: ['--goal', 'Refactor parser'],
			hasUnderlyingTerminal: false,
			extensionVersion: '0.0.1',
			clientFactory: (opts) =>
				new OmpRpcClient({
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
			const withGoal = await waitForState(
				session,
				(s) =>
					s.status === 'ready' &&
					s.history.some(
						(e) =>
							e.type === 'message' &&
							e.role === 'assistant' &&
							e.content[0]?.type === 'text' &&
							e.content[0].text.includes('Goal started.')
					)
			);
			assert.ok(withGoal);

			await session.handleAction({ type: 'sendPrompt', text: 'run-long-turn' });
			await waitForState(session, (s) => s.isRunning);

			// Steer while running
			await session.handleAction({ type: 'sendPrompt', text: 'Focus on edge cases' });
			assert.ok(
				latestState.history.some(
					(e) => e.type === 'message' && e.role === 'user' && e.source === 'turn_steer'
				)
			);

			// Abort running turn
			await session.handleAction({ type: 'interruptTurn' });
			const stopped = await waitForState(session, (s) => !s.isRunning);
			assert.strictEqual(stopped.isRunning, false);
		} finally {
			sub.dispose();
			await session.dispose();
		}
	});

	test('enters picking_session when launched with bare --resume', async function () {
		this.timeout(10_000);

		const session = new OmpSession({
			tabId: 'tab-omp-3',
			cwd: tempDir,
			args: ['--resume'],
			hasUnderlyingTerminal: true,
			extensionVersion: '0.0.1',
			sessionLister: () => [
				{
					id: 'sess-pick-1',
					filePath: path.join(tempDir, 'pick.jsonl'),
					title: 'Saved Work',
					cwd: tempDir,
					createdAt: 1700000000000,
					updatedAt: 1700000001000,
				},
			],
			clientFactory: (opts) =>
				new OmpRpcClient({
					...opts,
					spawnCommand: process.execPath,
					spawnArgs: [mockScriptPath],
					env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
				}),
		});

		try {
			await session.start();
			const picking = await waitForState(
				session,
				(s) => s.status === 'picking_session'
			);
			assert.strictEqual(picking.sessionList?.length, 1);
			assert.strictEqual(picking.sessionList?.[0].title, 'Saved Work');
		} finally {
			await session.dispose();
		}
	});

	test('deletes inactive and active sessions, starting a new session before deleting the active one', async function () {
		this.timeout(10_000);

		const activePath = path.join(tempDir, 'active.jsonl');
		const inactivePath = path.join(tempDir, 'inactive.jsonl');
		let storedSessions: OmpStoredSession[] = [
			{
				id: 'omp-sess-1',
				filePath: activePath,
				title: 'Active Session',
				cwd: tempDir,
				createdAt: 1700000000000,
				updatedAt: 1700000002000,
			},
			{
				id: 'omp-sess-inactive',
				filePath: inactivePath,
				title: 'Inactive Session',
				cwd: tempDir,
				createdAt: 1700000000000,
				updatedAt: 1700000001000,
			},
		];

		let latestState!: HarnessUiState;
		const deleteCalls: Array<{ filePath: string; sessionIdAtDelete: string | undefined }> = [];

		const session = new OmpSession({
			tabId: 'tab-omp-delete',
			cwd: tempDir,
			args: [],
			hasUnderlyingTerminal: true,
			extensionVersion: '0.0.1',
			sessionLister: () => [...storedSessions],
			sessionDeleter: async (filePath) => {
				deleteCalls.push({ filePath, sessionIdAtDelete: latestState.sessionId });
				storedSessions = storedSessions.filter((s) => s.filePath !== filePath);
				return true;
			},
			clientFactory: (opts) =>
				new OmpRpcClient({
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
			await waitForState(session, (s) => s.status === 'ready');

			await session.handleAction({ type: 'listSessions' });
			assert.deepStrictEqual(
				latestState.sessionList?.map((s) => s.id),
				['omp-sess-1', 'omp-sess-inactive']
			);

			// Delete an inactive session: should unlink directly without starting a new session
			await session.handleAction({ type: 'deleteSession', sessionId: 'omp-sess-inactive' });
			assert.strictEqual(deleteCalls.length, 1);
			assert.strictEqual(deleteCalls[0].filePath, inactivePath);
			assert.strictEqual(deleteCalls[0].sessionIdAtDelete, 'omp-sess-1');
			assert.strictEqual(latestState.sessionId, 'omp-sess-1');
			assert.deepStrictEqual(
				latestState.sessionList?.map((s) => s.id),
				['omp-sess-1']
			);

			// Delete the active session: must start new_session FIRST before invoking sessionDeleter
			await session.handleAction({ type: 'deleteSession', sessionId: 'omp-sess-1' });
			assert.strictEqual(deleteCalls.length, 2);
			assert.strictEqual(deleteCalls[1].filePath, activePath);
			assert.strictEqual(deleteCalls[1].sessionIdAtDelete, 'omp-sess-new');
			assert.strictEqual(latestState.sessionId, 'omp-sess-new');
			assert.deepStrictEqual(latestState.sessionList, []);
		} finally {
			sub.dispose();
			await session.dispose();
		}
	});

	test('clears pending callback on method="cancel" extension_ui_request without replying', async function () {
		this.timeout(10_000);

		const session = new OmpSession({
			tabId: 'tab-omp-4',
			cwd: tempDir,
			args: [],
			hasUnderlyingTerminal: true,
			extensionVersion: '0.0.1',
			clientFactory: (opts) =>
				new OmpRpcClient({
					...opts,
					spawnCommand: process.execPath,
					spawnArgs: [mockScriptPath],
					env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
				}),
		});

		try {
			await session.start();
			await waitForState(session, (s) => s.status === 'ready');

			await session.handleAction({ type: 'sendPrompt', text: 'run-cancelled-ui' });
			await waitForState(
				session,
				(s) => s.activeCallbacks.length === 1 && s.activeCallbacks[0].callbackId === 'ui-cancel-target'
			);

			await session.handleAction({ type: 'sendPrompt', text: 'trigger-cancel-ui' });

			const cleared = await waitForState(
				session,
				(s) => !s.isRunning && s.activeCallbacks.length === 0
			);
			assert.strictEqual(cleared.activeCallbacks.length, 0);

			await session.handleAction({ type: 'sendPrompt', text: '/check-unexpected-ui' });
			const checked = await waitForState(
				session,
				(s) =>
					s.history.some(
						(e) =>
							e.type === 'message' &&
							e.role === 'assistant' &&
							e.content[0]?.type === 'text' &&
							e.content[0].text.includes('UNEXPECTED_UI_COUNT:0')
					)
			);
			assert.ok(checked);
		} finally {
			await session.dispose();
		}
	});

	test('queues additional positional startup prompts as separate follow-up turns', async function () {
		this.timeout(10_000);

		const session = new OmpSession({
			tabId: 'tab-omp-5',
			cwd: tempDir,
			args: ['run-long-turn', 'Follow-up turn'],
			hasUnderlyingTerminal: false,
			extensionVersion: '0.0.1',
			clientFactory: (opts) =>
				new OmpRpcClient({
					...opts,
					spawnCommand: process.execPath,
					spawnArgs: [mockScriptPath],
					env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
				}),
		});

		try {
			await session.start();
			const queued = await waitForState(
				session,
				(s) =>
					s.history.some(
						(e) =>
							e.type === 'message' &&
							e.role === 'assistant' &&
							e.content[0]?.type === 'text' &&
							e.content[0].text.includes('FOLLOW_UP_QUEUED:Follow-up turn')
					)
			);
			assert.ok(queued);
			await session.handleAction({ type: 'interruptTurn' });
		} finally {
			await session.dispose();
		}
	});
});
