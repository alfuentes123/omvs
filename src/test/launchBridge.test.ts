import * as assert from 'node:assert';
import * as http from 'node:http';
import { LaunchBridgeServer, type LaunchRequest } from '../ipc/launchBridge';

function sendRawRequest(options: {
	port: number;
	method: string;
	path: string;
	token?: string;
	body?: string;
}): Promise<{ statusCode: number; body: string }> {
	return new Promise((resolve, reject) => {
		const body = options.body ?? '';
		const headers: Record<string, string | number> = {
			'Content-Type': 'application/json',
			'Content-Length': Buffer.byteLength(body, 'utf8'),
		};
		if (options.token !== undefined) {
			headers.Authorization = `Bearer ${options.token}`;
		}

		const req = http.request(
			{
				host: '127.0.0.1',
				port: options.port,
				method: options.method,
				path: options.path,
				headers,
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on('data', (chunk: Buffer) => chunks.push(chunk));
				res.on('end', () => {
					resolve({
						statusCode: res.statusCode ?? 0,
						body: Buffer.concat(chunks).toString('utf8'),
					});
				});
			}
		);
		req.on('error', reject);
		if (body) {
			req.write(body);
		}
		req.end();
	});
}

suite('LaunchBridgeServer', () => {
	test('rejects invalid bearer token with 401 and dispatches valid /launch payload', async () => {
		const received: LaunchRequest[] = [];
		let allowAccept = true;

		const server = new LaunchBridgeServer(async (req) => {
			received.push(req);
			return allowAccept ? { accepted: true } : { accepted: false, reason: 'disabled' };
		});

		const port = await server.start();
		try {
			// Wrong method/path -> 404
			const notFound = await sendRawRequest({
				port,
				method: 'GET',
				path: '/other',
				token: server.token,
			});
			assert.strictEqual(notFound.statusCode, 404);

			// Bad token -> 401
			const unauthorized = await sendRawRequest({
				port,
				method: 'POST',
				path: '/launch',
				token: 'wrong-token',
				body: JSON.stringify({ tabId: 'tab-1', command: 'vibe', cwd: '/repo', args: [] }),
			});
			assert.strictEqual(unauthorized.statusCode, 401);
			assert.strictEqual(received.length, 0);

			// Invalid JSON -> 400
			const badJson = await sendRawRequest({
				port,
				method: 'POST',
				path: '/launch',
				token: server.token,
				body: '{bad json',
			});
			assert.strictEqual(badJson.statusCode, 400);

			// Valid payload -> 200 { accepted: true }
			const valid = await sendRawRequest({
				port,
				method: 'POST',
				path: '/launch',
				token: server.token,
				body: JSON.stringify({
					tabId: 'tab-1',
					command: 'vibe',
					cwd: '/repo',
					args: ['--model', 'mistral-large-4'],
				}),
			});
			assert.strictEqual(valid.statusCode, 200);
			assert.deepStrictEqual(JSON.parse(valid.body), { accepted: true });
			assert.deepStrictEqual(received, [
				{
					tabId: 'tab-1',
					command: 'vibe',
					cwd: '/repo',
					args: ['--model', 'mistral-large-4'],
				},
			]);

			// Disabled handler -> 200 { accepted: false, reason: 'disabled' }
			allowAccept = false;
			const disabled = await sendRawRequest({
				port,
				method: 'POST',
				path: '/launch',
				token: server.token,
				body: JSON.stringify({ tabId: 'tab-1', command: 'vibe', cwd: '/repo', args: [] }),
			});
			assert.strictEqual(disabled.statusCode, 200);
			assert.deepStrictEqual(JSON.parse(disabled.body), {
				accepted: false,
				reason: 'disabled',
			});
		} finally {
			server.dispose();
		}
	});
});
