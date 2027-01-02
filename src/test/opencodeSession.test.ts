import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AcpClient } from '../harnesses/antigravity/acpClient';
import { OpenCodeSession } from '../harnesses/opencode/opencodeSession';
import type { HarnessUiState } from '../protocol';

const MOCK_OPENCODE_ACP_SERVER = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

const requireAuth = process.env.MOCK_OC_REQUIRE_AUTH === '1';
const supportSteering = process.env.MOCK_OC_STEERING !== '0';
const steerOutcome = process.env.MOCK_OC_STEER_OUTCOME || 'injected';
let authenticated = !requireAuth;
let activeModel = 'mistral/mistral-5-flash';
let activeEffort = 'default';
let activeMode = 'build';
let sessionSeq = 0;
let activeSessionId = '';
let pendingPermissionPrompt = null;
let pendingElicitationPrompt = null;
let pendingHeldPrompt = null;
const deletedSessionIds = [];
const sessions = [
	{
		sessionId: 'ses_prev_1',
		cwd: process.cwd(),
		title: 'Previous Feature Work',
		updatedAt: '2026-12-29T10:00:00.000Z',
	},
	{
		sessionId: 'ses_child_hidden',
		cwd: process.cwd(),
		title: 'Hidden Subagent',
		updatedAt: '2026-12-29T10:01:00.000Z',
		_meta: {
			'opencode/child-session': {
				id: 'ses_child_hidden',
				parentID: 'ses_prev_1',
				depth: 1,
				title: 'Hidden Subagent',
			},
		},
	},
	{
		sessionId: 'ses_prev_2',
		cwd: process.cwd(),
		title: 'Bug Investigation',
		updatedAt: '2026-12-29T09:00:00.000Z',
	},
];

function send(msg) {
	process.stdout.write(JSON.stringify(msg) + '\\n');
}

function makeConfigOptions() {
	const effortOptions = activeModel === 'mistral/mistral-5-flash'
		? [
			{ value: 'low', name: 'Low' },
			{ value: 'high', name: 'High' },
			{ value: 'max', name: 'Max' },
			{ value: 'default', name: 'Default' },
		]
		: [
			{ value: 'medium', name: 'Medium' },
			{ value: 'high', name: 'High' },
			{ value: 'default', name: 'Default' },
		];
	return [
		{
			id: 'model',
			name: 'Model',
			category: 'model',
			type: 'select',
			currentValue: activeModel,
			options: [
				{ value: 'mistral/mistral-5-flash', name: 'Mistral / Mistral 5 Flash' },
				{ value: 'google/gemini-4-neon', name: 'Google / Gemini 4 Neon' },
			],
		},
		{
			id: 'effort',
			name: 'Effort',
			description: 'Available effort levels for this model',
			category: 'thought_level',
			type: 'select',
			currentValue: activeEffort,
			options: effortOptions,
		},
		{
			id: 'mode',
			name: 'Session Mode',
			category: 'mode',
			type: 'select',
			currentValue: activeMode,
			options: [
				{ value: 'build', name: 'Build', description: 'Default implementation agent' },
				{ value: 'plan', name: 'Plan', description: 'Read-only planning agent' },
				{ value: 'ask', name: 'ask', description: 'Question-answering agent' },
			],
		},
	];
}

function makeModes() {
	return {
		currentModeId: activeMode,
		availableModes: [
			{ id: 'build', name: 'Build', description: 'Default implementation agent' },
			{ id: 'plan', name: 'Plan', description: 'Read-only planning agent' },
			{ id: 'ask', name: 'ask', description: 'Question-answering agent' },
		],
	};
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
					{ name: 'init', description: 'guided AGENTS.md setup' },
					{ name: 'review', description: 'review changes [commit|branch|pr]' },
					{ name: 'compact', description: 'Compact the session' },
					{ name: 'opencode', description: 'OpenCode documentation skill' },
				],
			},
		},
	});
}

rl.on('line', (line) => {
	if (!line.trim()) return;
	const msg = JSON.parse(line);

	// Client reply to session/request_permission
	if (msg.id === 8001 && msg.result && pendingPermissionPrompt) {
		const { promptId, sessionId } = pendingPermissionPrompt;
		pendingPermissionPrompt = null;
		const outcome = msg.result.outcome;
		if (outcome && outcome.outcome === 'selected' && outcome.optionId === 'once') {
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
							{ type: 'content', content: { type: 'text', text: 'Edited index.ts' } },
							{ type: 'diff', path: '/repo/index.ts', oldText: 'const x = 1;', newText: 'const x = 2;' },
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
						messageId: 'm-perm-done',
						content: { type: 'text', text: 'Permission approved and edit applied.' },
					},
				},
			});
			send({
				jsonrpc: '2.0',
				id: promptId,
				result: {
					stopReason: 'end_turn',
					usage: { inputTokens: 800, outputTokens: 120, totalTokens: 920 },
				},
			});
		} else {
			send({
				jsonrpc: '2.0',
				method: 'session/update',
				params: {
					sessionId,
					update: {
						sessionUpdate: 'tool_call_update',
						toolCallId: 'call-edit-1',
						status: 'failed',
						content: [{ type: 'content', content: { type: 'text', text: 'Permission denied' } }],
					},
				},
			});
			send({
				jsonrpc: '2.0',
				id: promptId,
				result: { stopReason: 'end_turn' },
			});
		}
		return;
	}

	// Client reply to elicitation/create
	if (msg.id === 8002 && msg.result && pendingElicitationPrompt) {
		const { promptId, sessionId } = pendingElicitationPrompt;
		pendingElicitationPrompt = null;
		const pm = (msg.result.content && msg.result.content.pm) || 'unknown';
		send({
			jsonrpc: '2.0',
			method: 'session/update',
			params: {
				sessionId,
				update: {
					sessionUpdate: 'agent_message_chunk',
					messageId: 'm-elicit-done',
					content: { type: 'text', text: 'Selected package manager: ' + pm },
				},
			},
		});
		send({
			jsonrpc: '2.0',
			id: promptId,
			result: { stopReason: 'end_turn' },
		});
		return;
	}

	if (msg.method === 'initialize') {
		send({
			jsonrpc: '2.0',
			id: msg.id,
			result: {
				protocolVersion: 1,
				agentCapabilities: {
					loadSession: true,
					mcpCapabilities: { http: true, sse: false },
					promptCapabilities: { embeddedContext: true, image: true },
					sessionCapabilities: {
						additionalDirectories: {},
						close: {},
						delete: {},
						fork: {},
						list: {},
						resume: {},
					},
					_meta: { 'opencode/child-session-updates': true },
				},
				authMethods: [
					{
						id: 'opencode-login',
						name: 'Login with opencode',
						description: 'Run \`opencode auth login\` in the terminal',
						type: 'terminal',
						args: ['--login'],
					},
				],
				_meta: supportSteering ? { steering: { supported: true } } : {},
				agentInfo: { name: 'OpenCode', version: '2.7.0' },
			},
		});
		return;
	}

	if (msg.method === 'session/new') {
		if (!authenticated) {
			send({
				jsonrpc: '2.0',
				id: msg.id,
				error: { code: -32000, message: 'Authentication required' },
			});
			return;
		}
		activeSessionId = 'ses_oc_' + (++sessionSeq);
		send({
			jsonrpc: '2.0',
			id: msg.id,
			result: {
				sessionId: activeSessionId,
				configOptions: makeConfigOptions(),
				modes: makeModes(),
			},
		});
		sendAvailableCommands(activeSessionId);
		return;
	}

	if (msg.method === 'session/list') {
		const visible = sessions.filter((s) => !deletedSessionIds.includes(s.sessionId));
		if (!msg.params || !msg.params.cursor) {
			send({
				jsonrpc: '2.0',
				id: msg.id,
				result: {
					sessions: visible.slice(0, 2),
					nextCursor: visible.length > 2 ? 'page-2' : null,
				},
			});
		} else if (msg.params.cursor === 'page-2') {
			send({
				jsonrpc: '2.0',
				id: msg.id,
				result: {
					sessions: visible.slice(2),
					nextCursor: null,
				},
			});
		}
		return;
	}

	if (msg.method === 'session/load') {
		const sid = msg.params.sessionId;
		if (sid === 'ses_stale_deleted') {
			send({
				jsonrpc: '2.0',
				id: msg.id,
				error: {
					code: -32002,
					message: 'Session not found',
				},
			});
			return;
		}
		if (sid === 'ses_worktree_broken') {
			if (msg.params.cwd !== '/worktree/missing') {
				send({
					jsonrpc: '2.0',
					id: msg.id,
					error: {
						code: -32602,
						message: 'Session belongs to another directory',
						data: { directory: '/worktree/missing' },
					},
				});
			} else {
				send({
					jsonrpc: '2.0',
					id: msg.id,
					error: {
						code: -32602,
						message: 'Directory is outside project',
					},
				});
			}
			return;
		}
		if (sid === 'ses_worktree' && msg.params.cwd !== '/worktree/alt') {
			send({
				jsonrpc: '2.0',
				id: msg.id,
				error: {
					code: -32602,
					message: 'Session belongs to another directory',
					data: { directory: '/worktree/alt' },
				},
			});
			return;
		}
		activeSessionId = sid;
		send({
			jsonrpc: '2.0',
			method: 'session/update',
			params: {
				sessionId: sid,
				update: {
					sessionUpdate: 'user_message_chunk',
					messageId: 'replay-u1',
					content: { type: 'text', text: 'Replayed user question' },
				},
			},
		});
		send({
			jsonrpc: '2.0',
			method: 'session/update',
			params: {
				sessionId: sid,
				update: {
					sessionUpdate: 'agent_message_chunk',
					messageId: 'replay-a1',
					content: { type: 'text', text: 'Replayed assistant answer' },
				},
			},
		});
		send({
			jsonrpc: '2.0',
			id: msg.id,
			result: {
				sessionId: sid,
				configOptions: makeConfigOptions(),
				modes: makeModes(),
			},
		});
		sendAvailableCommands(sid);
		return;
	}

	if (msg.method === 'session/fork') {
		activeSessionId = 'ses_fork_' + (++sessionSeq);
		send({
			jsonrpc: '2.0',
			id: msg.id,
			result: {
				sessionId: activeSessionId,
				configOptions: makeConfigOptions(),
				modes: makeModes(),
			},
		});
		return;
	}

	if (msg.method === 'session/delete') {
		deletedSessionIds.push(msg.params.sessionId);
		send({ jsonrpc: '2.0', id: msg.id, result: {} });
		return;
	}

	if (msg.method === 'session/close') {
		send({ jsonrpc: '2.0', id: msg.id, result: {} });
		return;
	}

	if (msg.method === 'session/set_config_option') {
		if (msg.params.configId === 'model') {
			activeModel = String(msg.params.value);
		} else if (msg.params.configId === 'effort') {
			const effortConfig = makeConfigOptions().find((o) => o.id === 'effort');
			const validValues = effortConfig ? effortConfig.options.map((o) => o.value) : [];
			if (!validValues.includes(String(msg.params.value))) {
				send({
					jsonrpc: '2.0',
					id: msg.id,
					error: {
						code: -32602,
						message: 'Invalid effort value: ' + String(msg.params.value),
					},
				});
				return;
			}
			activeEffort = String(msg.params.value);
		} else if (msg.params.configId === 'mode') {
			activeMode = String(msg.params.value);
		}
		send({
			jsonrpc: '2.0',
			id: msg.id,
			result: { configOptions: makeConfigOptions() },
		});
		return;
	}

	if (msg.method === '_session/steering') {
		const steerText = msg.params.prompt && msg.params.prompt[0] ? msg.params.prompt[0].text : '';
		if (steerOutcome === 'promptRequired') {
			if (pendingHeldPrompt) {
				const held = pendingHeldPrompt;
				pendingHeldPrompt = null;
				send({
					jsonrpc: '2.0',
					id: held.promptId,
					result: { stopReason: 'end_turn' },
				});
			}
			send({
				jsonrpc: '2.0',
				id: msg.id,
				result: { outcome: 'promptRequired' },
			});
			return;
		}
		send({
			jsonrpc: '2.0',
			id: msg.id,
			result: { outcome: 'injected' },
		});
		if (pendingHeldPrompt) {
			const { promptId, sessionId } = pendingHeldPrompt;
			pendingHeldPrompt = null;
			send({
				jsonrpc: '2.0',
				method: 'session/update',
				params: {
					sessionId,
					update: {
						sessionUpdate: 'agent_message_chunk',
						messageId: 'm-steered',
						content: { type: 'text', text: 'Steered with: ' + steerText },
					},
				},
			});
			send({
				jsonrpc: '2.0',
				id: promptId,
				result: { stopReason: 'end_turn' },
			});
		}
		return;
	}

	if (msg.method === 'session/cancel') {
		if (pendingHeldPrompt) {
			const { promptId } = pendingHeldPrompt;
			pendingHeldPrompt = null;
			send({
				jsonrpc: '2.0',
				id: promptId,
				result: { stopReason: 'cancelled' },
			});
		}
		return;
	}

	if (msg.method === 'session/prompt') {
		const sessionId = msg.params.sessionId;
		const text = msg.params.prompt && msg.params.prompt[0] ? msg.params.prompt[0].text : '';

		if (text === 'trigger-permission') {
			pendingPermissionPrompt = { promptId: msg.id, sessionId };
			send({
				jsonrpc: '2.0',
				id: 8001,
				method: 'session/request_permission',
				params: {
					sessionId,
					toolCall: {
						toolCallId: 'call-edit-1',
						title: 'Edit index.ts',
						kind: 'edit',
						status: 'pending',
					},
					options: [
						{ optionId: 'once', name: 'Allow once', kind: 'allow_once' },
						{ optionId: 'always', name: 'Always allow', kind: 'allow_always' },
						{ optionId: 'reject', name: 'Reject', kind: 'reject_once' },
					],
				},
			});
			return;
		}

		if (text === 'trigger-elicitation') {
			pendingElicitationPrompt = { promptId: msg.id, sessionId };
			send({
				jsonrpc: '2.0',
				id: 8002,
				method: 'elicitation/create',
				params: {
					sessionId,
					toolCallId: 'call-q-1',
					mode: 'form',
					message: 'Which package manager?',
					requestedSchema: {
						type: 'object',
						properties: {
							pm: {
								type: 'string',
								title: 'Package Manager',
								oneOf: [
									{ const: 'npm', title: 'npm' },
									{ const: 'bun', title: 'Bun' },
								],
							},
						},
						required: ['pm'],
					},
				},
			});
			return;
		}

		if (text === 'hold-turn') {
			pendingHeldPrompt = { promptId: msg.id, sessionId };
			send({
				jsonrpc: '2.0',
				method: 'session/update',
				params: {
					sessionId,
					update: {
						sessionUpdate: 'agent_thought_chunk',
						messageId: 't-hold',
						content: { type: 'text', text: 'Working on task...' },
					},
				},
			});
			return;
		}

		if (text === 'trigger-retry-and-subagent') {
			send({
				jsonrpc: '2.0',
				method: 'session/update',
				params: {
					sessionId,
					update: {
						sessionUpdate: 'session_info_update',
						title: 'Refactored Router',
						_meta: {
							'opencode/retry': {
								attempt: 2,
								nextRetryAt: new Date(Date.now() + 5000).toISOString(),
								error: { type: 'provider.rate-limit', message: 'Rate limit exceeded', status: 429 },
							},
						},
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
						toolCallId: 'ses_sub_1:call_grep',
						title: 'Search router files',
						kind: 'search',
						status: 'completed',
						_meta: {
							'opencode/child-session': {
								id: 'ses_sub_1',
								parentID: sessionId,
								depth: 1,
								title: 'Explore router',
							},
						},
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
						content: { type: 'text', text: 'Found 3 router handlers.' },
						_meta: {
							'opencode/child-session': {
								id: 'ses_sub_1',
								parentID: sessionId,
								depth: 1,
								title: 'Explore router',
							},
						},
					},
				},
			});
			send({
				jsonrpc: '2.0',
				method: 'session/update',
				params: {
					sessionId,
					update: {
						sessionUpdate: 'session_info_update',
						_meta: { 'opencode/retry': null },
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
						messageId: 'm-parent-1',
						content: { type: 'text', text: 'Parent summary complete.' },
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
						used: 3200,
						size: 128000,
						cost: { amount: 0.025, currency: 'USD' },
					},
				},
			});
			send({
				jsonrpc: '2.0',
				id: msg.id,
				result: {
					stopReason: 'end_turn',
					usage: { inputTokens: 2000, outputTokens: 500, totalTokens: 2500 },
				},
			});
			return;
		}

		if (text.startsWith('/compact')) {
			send({
				jsonrpc: '2.0',
				method: 'session/update',
				params: {
					sessionId,
					update: {
						sessionUpdate: 'compaction_update',
						compactionId: 'cmp-1',
						status: 'completed',
						summary: [{ type: 'text', text: 'Compacted 12 messages.' }],
					},
				},
			});
			send({
				jsonrpc: '2.0',
				method: 'session/update',
				params: {
					sessionId,
					update: {
						sessionUpdate: 'session_info_update',
						_meta: {
							'opencode/compaction': {
								status: 'completed',
								messageId: 'cmp-meta-2',
								reason: 'auto',
							},
						},
					},
				},
			});
			send({
				jsonrpc: '2.0',
				id: msg.id,
				result: { stopReason: 'end_turn' },
			});
			return;
		}

		send({
			jsonrpc: '2.0',
			method: 'session/update',
			params: {
				sessionId,
				update: {
					sessionUpdate: 'agent_message_chunk',
					messageId: 'm-echo-' + msg.id,
					content: { type: 'text', text: 'Echo: ' + text },
				},
			},
		});
		send({
			jsonrpc: '2.0',
			id: msg.id,
			result: {
				stopReason: 'end_turn',
				usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
			},
		});
	}
});
`;

function waitForState(
	session: OpenCodeSession,
	predicate: (state: HarnessUiState) => boolean,
	timeoutMs = 5_000
): Promise<HarnessUiState> {
	return new Promise<HarnessUiState>((resolve, reject) => {
		let lastStatus: string | undefined;
		let settled = false;
		let subscription: { dispose(): void } | undefined;

		const finish = (fn: () => void): void => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			subscription?.dispose();
			fn();
		};

		// Safety deadline for real child-process IPC integration tests.
		const timer = setTimeout(() => {
			finish(() =>
				reject(
					new Error(
						`Timed out waiting for OpenCode state. Last state: ${JSON.stringify(lastStatus)}`
					)
				)
			);
		}, timeoutMs);

		subscription = session.onStateChange((state) => {
			lastStatus = state.status;
			if (predicate(state)) {
				finish(() => resolve(state));
			}
		});
	});
}

suite('OpenCodeSession', () => {
	let tmpDir: string;
	let serverScriptPath: string;

	setup(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omvs-opencode-test-'));
		serverScriptPath = path.join(tmpDir, 'mock-opencode-acp.js');
		fs.writeFileSync(serverScriptPath, MOCK_OPENCODE_ACP_SERVER, 'utf8');
	});

	teardown(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	function createSession(options?: {
		args?: readonly string[];
		env?: Record<string, string>;
	}): OpenCodeSession {
		return new OpenCodeSession({
			tabId: 'tab-oc-1',
			cwd: tmpDir,
			args: options?.args ?? [],
			hasUnderlyingTerminal: false,
			extensionVersion: '0.1.0',
			clientFactory: (_spawnArgs, cwd) =>
				new AcpClient({
					cwd,
					spawnCommand: process.execPath,
					spawnArgs: [serverScriptPath],
					env: { ...process.env, ...options?.env },
				}),
		});
	}

	test('initializes OpenCode capabilities, models, effort, primary agents, commands, and approval policies', async () => {
		const session = createSession();
		try {
			await session.start();
			const ready = await waitForState(
				session,
				(s) => s.status === 'ready' && s.commands.length >= 4
			);

			assert.strictEqual(ready.harnessId, 'opencode');
			assert.strictEqual(ready.displayName, 'OpenCode');
			assert.strictEqual(ready.activeModel?.alias, 'mistral/mistral-5-flash');
			assert.deepStrictEqual(ready.activeModel?.thinkingLevels, [
				'low',
				'high',
				'max',
				'default',
			]);
			assert.deepStrictEqual(ready.activeModel?.thinkingLevelLabels, {
				low: 'Low',
				high: 'High',
				max: 'Max',
				default: 'Default',
			});
			assert.strictEqual(ready.activeAgent?.name, 'build');
			assert.strictEqual(ready.activeAgent?.agentType, 'agent');
			assert.strictEqual(ready.agents.length, 3);
			assert.deepStrictEqual(
				ready.agents.map((a) => a.name),
				['build', 'plan', 'ask']
			);
			assert.ok(ready.agents.every((a) => a.agentType === 'agent'));

			assert.strictEqual(ready.approvalPolicies.length, 2);
			assert.deepStrictEqual(
				ready.approvalPolicies.map((p) => p.name),
				['ask', 'auto']
			);
			assert.strictEqual(ready.activeApprovalPolicy?.name, 'ask');
			assert.strictEqual(ready.activeApprovalPolicy?.safety, 'neutral');
			assert.strictEqual(ready.capabilities?.canDeleteSession, true);
			assert.strictEqual(ready.capabilities?.supportsSteer, true);
			assert.ok(ready.builtinCommands?.some((c) => c.name === 'new'));

			// Switch primary agent via setAgent (build -> plan)
			await session.handleAction({ type: 'setAgent', agentName: 'plan' });
			const afterAgent = await waitForState(
				session,
				(s) => s.activeAgent?.name === 'plan'
			);
			assert.strictEqual(afterAgent.activeAgent?.displayName, 'Plan');
			assert.strictEqual(afterAgent.activeAgent?.agentType, 'agent');

			// Switch model without reasoningEffort (undefined) — should not send invalid effort
			await session.handleAction({
				type: 'setModel',
				modelAlias: 'google/gemini-4-neon',
			});
			const afterModelNoEffort = await waitForState(
				session,
				(s) => s.activeModel?.alias === 'google/gemini-4-neon'
			);
			assert.deepStrictEqual(afterModelNoEffort.activeModel?.thinkingLevels, [
				'medium',
				'high',
				'default',
			]);
			assert.deepStrictEqual(afterModelNoEffort.activeModel?.thinkingLevelLabels, {
				medium: 'Medium',
				high: 'High',
				default: 'Default',
			});
			assert.strictEqual(afterModelNoEffort.notices.length, 0);

			// Switch model with empty reasoningEffort ('') — should not send invalid effort
			await session.handleAction({
				type: 'setModel',
				modelAlias: 'mistral/mistral-5-flash',
				reasoningEffort: '',
			});
			const afterModelEmptyEffort = await waitForState(
				session,
				(s) => s.activeModel?.alias === 'mistral/mistral-5-flash'
			);
			assert.strictEqual(afterModelEmptyEffort.notices.length, 0);

			// Switch model & valid effort
			await session.handleAction({
				type: 'setModel',
				modelAlias: 'google/gemini-4-neon',
				reasoningEffort: 'high',
			});
			const afterModel = await waitForState(
				session,
				(s) =>
					s.activeModel?.alias === 'google/gemini-4-neon' &&
					s.activeModel?.thinking === 'high'
			);
			assert.deepStrictEqual(afterModel.activeModel?.thinkingLevels, [
				'medium',
				'high',
				'default',
			]);
			assert.deepStrictEqual(afterModel.activeModel?.thinkingLevelLabels, {
				medium: 'Medium',
				high: 'High',
				default: 'Default',
			});
			assert.strictEqual(afterModel.notices.length, 0);
		} finally {
			await session.dispose();
		}
	});

	test('handles retry metadata and child subagent updates', async () => {
		const session = createSession();
		try {
			await session.start();
			await waitForState(session, (s) => s.status === 'ready');

			await session.handleAction({
				type: 'sendPrompt',
				text: 'trigger-retry-and-subagent',
			});

			const finalState = await waitForState(
				session,
				(s) => !s.isRunning && s.title === 'Refactored Router'
			);

			// Retry status cleared after null update / prompt completion
			assert.strictEqual(finalState.retrying, undefined);

			// Child tool call labeled with subagent title
			const toolEntry = finalState.history.find((e) => e.type === 'effect');
			if (!toolEntry || toolEntry.type !== 'effect') {
				assert.fail('Expected effect entry for child tool call');
			}
			assert.strictEqual(toolEntry.title, 'Explore router: Search router files');
			assert.strictEqual(toolEntry.detail.childSessionId, 'ses_sub_1');

			// Child assistant output isolated into agent_result entry, not merged into parent message
			const childResult = finalState.history.find((e) => e.type === 'agent_result');
			if (!childResult || childResult.type !== 'agent_result') {
				assert.fail('Expected agent_result entry for child subagent output');
			}
			assert.strictEqual(childResult.agentPath, 'Explore router');
			assert.strictEqual(childResult.output, 'Found 3 router handlers.');

			const parentMsg = finalState.history.find(
				(e) => e.type === 'message' && e.role === 'assistant'
			);
			if (!parentMsg || parentMsg.type !== 'message') {
				assert.fail('Expected parent assistant message');
			}
			assert.strictEqual(
				parentMsg.content[0].type === 'text' ? parentMsg.content[0].text : '',
				'Parent summary complete.'
			);
		} finally {
			await session.dispose();
		}
	});

	test('supports mid-turn _session/steering injection and promptRequired fallback', async () => {
		const session = createSession();
		try {
			await session.start();
			await waitForState(session, (s) => s.status === 'ready');

			const turnPromise = session.handleAction({ type: 'sendPrompt', text: 'hold-turn' });
			await waitForState(session, (s) => s.isRunning);

			await session.handleAction({ type: 'sendPrompt', text: 'focus on tests first' });
			await turnPromise;

			const done = await waitForState(session, (s) => !s.isRunning);
			const assistantMsg = done.history.find(
				(e) => e.type === 'message' && e.role === 'assistant'
			);
			if (!assistantMsg || assistantMsg.type !== 'message') {
				assert.fail('Expected assistant message after steer');
			}
			assert.strictEqual(
				assistantMsg.content[0].type === 'text' ? assistantMsg.content[0].text : '',
				'Steered with: focus on tests first'
			);
		} finally {
			await session.dispose();
		}

		// promptRequired fallback should seamlessly send a new session/prompt
		const fallbackSession = createSession({ env: { MOCK_OC_STEER_OUTCOME: 'promptRequired' } });
		try {
			await fallbackSession.start();
			await waitForState(fallbackSession, (s) => s.status === 'ready');

			const heldPromise = fallbackSession.handleAction({
				type: 'sendPrompt',
				text: 'hold-turn',
			});
			await waitForState(fallbackSession, (s) => s.isRunning);

			await fallbackSession.handleAction({ type: 'sendPrompt', text: 'follow up' });
			await heldPromise;

			const finalFallback = await waitForState(
				fallbackSession,
				(s) =>
					!s.isRunning &&
					s.history.some(
						(e) =>
							e.type === 'message' &&
							e.role === 'assistant' &&
							e.content[0].type === 'text' &&
							e.content[0].text === 'Echo: follow up'
					)
			);
			assert.ok(finalFallback);
		} finally {
			await fallbackSession.dispose();
		}
	});

	test('exposes supportsSteer=false when OpenCode does not advertise steering', async () => {
		const session = createSession({ env: { MOCK_OC_STEERING: '0' } });
		try {
			await session.start();
			const ready = await waitForState(session, (s) => s.status === 'ready');
			assert.strictEqual(ready.capabilities?.supportsSteer, false);
		} finally {
			await session.dispose();
		}
	});

	test('handles manual permission approvals and Auto-approve policy', async () => {
		const session = createSession();
		try {
			await session.start();
			await waitForState(session, (s) => s.status === 'ready');

			const promptPromise = session.handleAction({
				type: 'sendPrompt',
				text: 'trigger-permission',
			});

			const blocked = await waitForState(
				session,
				(s) => s.activeCallbacks.length === 1
			);
			const cb = blocked.activeCallbacks[0];
			assert.strictEqual(cb.detail.kind, 'approval');

			await session.handleAction({
				type: 'answerApproval',
				callbackId: cb.callbackId,
				decisionType: 'approve',
				optionId: 'once',
			});
			await promptPromise;

			const afterManual = await waitForState(
				session,
				(s) => !s.isRunning && s.activeCallbacks.length === 0
			);
			const editTool = afterManual.history.find((e) => e.type === 'effect');
			if (!editTool || editTool.type !== 'effect') {
				assert.fail('Expected completed effect entry after permission approval');
			}
			assert.strictEqual(editTool.state.status, 'completed');
			assert.strictEqual(editTool.detail.diffs?.length, 1);

			// Switch approval policy to Auto-approve and verify permission auto-resolves without blocking callback
			await session.handleAction({
				type: 'setApprovalPolicy',
				policyName: 'auto',
			});
			const autoState = await waitForState(
				session,
				(s) => s.activeApprovalPolicy?.name === 'auto'
			);
			assert.strictEqual(autoState.activeApprovalPolicy?.safety, 'yolo');

			await session.handleAction({
				type: 'sendPrompt',
				text: 'trigger-permission',
			});
			const afterAuto = await waitForState(session, (s) => !s.isRunning);
			assert.strictEqual(afterAuto.activeCallbacks.length, 0);
		} finally {
			await session.dispose();
		}
	});

	test('handles form elicitation and both compaction formats', async () => {
		const session = createSession();
		try {
			await session.start();
			await waitForState(session, (s) => s.status === 'ready');

			const elicitPromise = session.handleAction({
				type: 'sendPrompt',
				text: 'trigger-elicitation',
			});
			const asked = await waitForState(session, (s) => s.activeCallbacks.length === 1);
			assert.strictEqual(asked.activeCallbacks[0].detail.kind, 'elicitation');

			await session.handleAction({
				type: 'answerElicitation',
				callbackId: asked.activeCallbacks[0].callbackId,
				action: 'accept',
				content: { pm: 'bun' },
			});
			await elicitPromise;

			await session.handleAction({ type: 'sendPrompt', text: '/compact' });
			const compacted = await waitForState(
				session,
				(s) =>
					!s.isRunning &&
					s.history.filter((e) => e.type === 'checkpoint' && e.kind === 'compaction')
						.length === 2
			);
			const checkpoints = compacted.history.filter((e) => e.type === 'checkpoint');
			assert.strictEqual(checkpoints.length, 2);
		} finally {
			await session.dispose();
		}
	});

	test('paginates session/list, filters child sessions, deletes, and retries worktree cwd on load', async () => {
		const session = createSession();
		try {
			await session.start();
			const ready = await waitForState(session, (s) => s.status === 'ready');
			const originalSessionId = ready.sessionId;
			assert.ok(originalSessionId);

			// Paginated list should combine both pages and hide child subagent session
			await session.handleAction({ type: 'listSessions' });
			const listed = await waitForState(
				session,
				(s) => Array.isArray(s.sessionList) && s.sessionList.length === 2
			);
			assert.deepStrictEqual(
				listed.sessionList?.map((s) => s.id),
				['ses_prev_1', 'ses_prev_2']
			);

			// Delete a listed session
			await session.handleAction({ type: 'deleteSession', sessionId: 'ses_prev_2' });
			const afterDelete = await waitForState(
				session,
				(s) => s.sessionList?.length === 1
			);
			assert.strictEqual(afterDelete.sessionList?.[0].id, 'ses_prev_1');

			// Resume a session from another worktree directory using data.directory fallback
			await session.handleAction({ type: 'resumeSession', sessionId: 'ses_worktree' });
			const loaded = await waitForState(
				session,
				(s) => s.status === 'ready' && s.sessionId === 'ses_worktree'
			);
			assert.strictEqual(loaded.cwd, '/worktree/alt');
			assert.ok(
				loaded.history.some(
					(e) =>
						e.type === 'message' &&
						e.role === 'assistant' &&
						e.content[0].type === 'text' &&
						e.content[0].text === 'Replayed assistant answer'
				)
			);
		} finally {
			await session.dispose();
		}
	});

	test('keeps failed session loads out of ready state, clears sessionId, and restores cwd', async () => {
		const session = createSession();
		try {
			await session.start();
			const ready = await waitForState(session, (s) => s.status === 'ready');
			const originalCwd = ready.cwd;

			// Stale/deleted session fails session/load -> picking_session, no sessionId, error notice
			await session.handleAction({ type: 'resumeSession', sessionId: 'ses_stale_deleted' });
			const afterStale = await waitForState(
				session,
				(s) =>
					s.status === 'picking_session' &&
					Array.isArray(s.sessionList) &&
					s.sessionList.length === 2
			);
			assert.strictEqual(afterStale.sessionId, undefined);
			assert.strictEqual(afterStale.cwd, originalCwd);
			assert.ok(
				afterStale.notices.some(
					(n) => n.level === 'error' && n.message.includes('Session not found')
				)
			);

			// Failed worktree retry must also stay non-ready and restore original cwd
			await session.handleAction({ type: 'resumeSession', sessionId: 'ses_worktree_broken' });
			const afterBrokenWorktree = await waitForState(
				session,
				(s) =>
					s.status === 'picking_session' &&
					s.notices.some(
						(n) =>
							n.level === 'error' &&
							n.message.includes('Directory is outside project')
					)
			);
			assert.strictEqual(afterBrokenWorktree.sessionId, undefined);
			assert.strictEqual(afterBrokenWorktree.cwd, originalCwd);

			// User can still recover cleanly by starting a fresh session
			await session.handleAction({ type: 'newSession' });
			const recovered = await waitForState(
				session,
				(s) => s.status === 'ready' && Boolean(s.sessionId)
			);
			assert.strictEqual(recovered.cwd, originalCwd);
		} finally {
			await session.dispose();
		}
	});

	test('enters needs_auth with terminal auth method on auth_required error', async () => {
		const session = createSession({
			env: { MOCK_OC_REQUIRE_AUTH: '1' },
		});
		try {
			await session.start();
			const authState = await waitForState(session, (s) => s.status === 'needs_auth');
			assert.strictEqual(authState.authDetails?.methods.length, 1);
			assert.strictEqual(authState.authDetails?.methods[0].id, 'opencode-login');
			assert.strictEqual(authState.authDetails?.methods[0].type, 'terminal');
		} finally {
			await session.dispose();
		}
	});
});
