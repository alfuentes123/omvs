import * as crypto from 'node:crypto';
import * as http from 'node:http';

const MAX_BODY_BYTES = 65_536;

export interface LaunchRequest {
	readonly tabId: string;
	readonly command: string;
	readonly cwd: string;
	readonly args: string[];
}

export interface LaunchResponse {
	readonly accepted: boolean;
	readonly reason?: string;
}

export type LaunchHandler = (request: LaunchRequest) => Promise<LaunchResponse>;

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function parseLaunchPayload(raw: string): LaunchRequest | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}

	if (typeof parsed !== 'object' || parsed === null) {
		return undefined;
	}

	const record = parsed as Record<string, unknown>;
	if (
		typeof record.tabId !== 'string' ||
		record.tabId.trim().length === 0 ||
		typeof record.command !== 'string' ||
		record.command.trim().length === 0 ||
		typeof record.cwd !== 'string' ||
		record.cwd.trim().length === 0 ||
		!isStringArray(record.args)
	) {
		return undefined;
	}

	return {
		tabId: record.tabId,
		command: record.command,
		cwd: record.cwd,
		args: record.args,
	};
}

function timingSafeBearerMatch(authHeader: string | undefined, expectedToken: string): boolean {
	if (!authHeader) {
		return false;
	}
	const prefix = 'Bearer ';
	if (!authHeader.startsWith(prefix)) {
		return false;
	}
	const actualBuf = Buffer.from(authHeader.slice(prefix.length), 'utf8');
	const expectedBuf = Buffer.from(expectedToken, 'utf8');
	if (actualBuf.length !== expectedBuf.length) {
		return false;
	}
	return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

export class LaunchBridgeServer {
	public readonly token: string;
	private server: http.Server | undefined;
	private boundPort = 0;

	constructor(private readonly onLaunch: LaunchHandler) {
		this.token = crypto.randomBytes(32).toString('hex');
	}

	public get port(): number {
		return this.boundPort;
	}

	public async start(): Promise<number> {
		if (this.server && this.boundPort > 0) {
			return this.boundPort;
		}

		const server = http.createServer((req, res) => {
			void this.handleRequest(req, res);
		});

		await new Promise<void>((resolve, reject) => {
			server.once('error', reject);
			server.listen(0, '127.0.0.1', () => {
				server.off('error', reject);
				resolve();
			});
		});

		const address = server.address();
		if (!address || typeof address === 'string') {
			server.close();
			throw new Error('Failed to bind LaunchBridgeServer to an ephemeral IPv4 port.');
		}

		this.server = server;
		this.boundPort = address.port;
		return this.boundPort;
	}

	public dispose(): void {
		if (!this.server) {
			return;
		}
		const server = this.server;
		this.server = undefined;
		this.boundPort = 0;
		try {
			server.close();
		} catch {
			// Ignore close errors during shutdown.
		}
	}

	private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const urlPath = (req.url ?? '').split('?')[0];
		if (req.method !== 'POST' || urlPath !== '/launch') {
			this.sendJson(res, 404, { error: 'not_found' });
			return;
		}

		const authHeader =
			typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
		if (!timingSafeBearerMatch(authHeader, this.token)) {
			this.sendJson(res, 401, { error: 'unauthorized' });
			return;
		}

		let bodyText: string;
		try {
			bodyText = await this.readBody(req);
		} catch (err) {
			if (err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE') {
				this.sendJson(res, 413, { error: 'payload_too_large' });
				return;
			}
			this.sendJson(res, 400, { error: 'invalid_body' });
			return;
		}

		const payload = parseLaunchPayload(bodyText);
		if (!payload) {
			this.sendJson(res, 400, { error: 'invalid_payload' });
			return;
		}

		try {
			const response = await this.onLaunch(payload);
			this.sendJson(res, 200, response);
		} catch {
			this.sendJson(res, 500, { accepted: false, reason: 'internal_error' });
		}
	}

	private readBody(req: http.IncomingMessage): Promise<string> {
		return new Promise((resolve, reject) => {
			const chunks: Buffer[] = [];
			let totalBytes = 0;
			let finished = false;

			req.on('data', (chunk: Buffer) => {
				if (finished) {
					return;
				}
				totalBytes += chunk.length;
				if (totalBytes > MAX_BODY_BYTES) {
					finished = true;
					req.destroy();
					reject(new Error('PAYLOAD_TOO_LARGE'));
					return;
				}
				chunks.push(chunk);
			});

			req.on('end', () => {
				if (!finished) {
					finished = true;
					resolve(Buffer.concat(chunks).toString('utf8'));
				}
			});

			req.on('error', (err) => {
				if (!finished) {
					finished = true;
					reject(err);
				}
			});
		});
	}

	private sendJson(res: http.ServerResponse, statusCode: number, body: unknown): void {
		if (res.writableEnded) {
			return;
		}
		const payload = JSON.stringify(body);
		res.writeHead(statusCode, {
			'Content-Type': 'application/json; charset=utf-8',
			'Content-Length': Buffer.byteLength(payload, 'utf8'),
		});
		res.end(payload);
	}
}
