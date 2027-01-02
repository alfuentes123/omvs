import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { PublicSession } from '../vibe/wireTypes';

export interface OmpStoredSession {
	readonly id: string;
	readonly filePath: string;
	readonly title: string | null;
	readonly cwd: string;
	readonly createdAt: number;
	readonly updatedAt: number;
}

export interface ListOmpSessionsOptions {
	readonly cwd: string;
	readonly sessionDir?: string;
	readonly profile?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly homeDir?: string;
	readonly platform?: NodeJS.Platform;
	readonly limit?: number;
}

const READ_PREFIX_BYTES = 4096;
const LEADING_TITLE_ICONS = /^[\uE000-\uF8FF\u{F0000}-\u{FFFFF}\s]+/u;

interface OmpSessionLogRecord {
	readonly type?: unknown;
	readonly id?: unknown;
	readonly cwd?: unknown;
	readonly timestamp?: unknown;
	readonly title?: unknown;
	readonly updatedAt?: unknown;
}

export function resolveOmpSessionsRoot(options: {
	sessionDir?: string;
	profile?: string;
	env?: NodeJS.ProcessEnv;
	homeDir?: string;
}): string {
	const sessionDir = options.sessionDir?.trim();
	if (sessionDir) {
		return path.resolve(sessionDir);
	}

	const env = options.env ?? process.env;
	const home = options.homeDir ?? os.homedir();
	const profile = options.profile?.trim() || env.OMP_PROFILE?.trim();
	if (profile) {
		return path.join(home, '.omp', 'profiles', profile, 'agent', 'sessions');
	}

	const codingAgentDir = env.PI_CODING_AGENT_DIR?.trim();
	if (codingAgentDir) {
		return path.join(codingAgentDir, 'sessions');
	}
	return path.join(home, '.omp', 'agent', 'sessions');
}

/**
 * Finds recent omp JSONL sessions without allowing bad files to break listing.
 */
export function listOmpSessions(options: ListOmpSessionsOptions): OmpStoredSession[] {
	try {
		const root = resolveOmpSessionsRoot(options);
		const sessions: OmpStoredSession[] = [];
		for (const filePath of listSessionFiles(root)) {
			try {
				const session = readSessionFile(filePath);
				if (session) {
					sessions.push(session);
				}
			} catch {
				// A single unreadable or malformed session must not hide the others.
			}
		}

		const platform = options.platform ?? process.platform;
		const expectedCwd = normalizeCwd(options.cwd, platform);
		const matchingSessions = sessions.filter(
			(session) => normalizeCwd(session.cwd, platform) === expectedCwd
		);
		const hasExplicitSessionDir = options.sessionDir !== undefined;
		const selectedSessions = !hasExplicitSessionDir
			? matchingSessions
			: matchingSessions.length > 0
				? matchingSessions
				: sessions;
		selectedSessions.sort((left, right) => right.updatedAt - left.updatedAt);

		const seenIds = new Set<string>();
		const deduplicated: OmpStoredSession[] = [];
		for (const session of selectedSessions) {
			if (seenIds.has(session.id)) {
				continue;
			}
			seenIds.add(session.id);
			deduplicated.push(session);
		}
		return deduplicated.slice(0, options.limit ?? 50);
	} catch {
		return [];
	}
}

export function toPublicOmpSession(session: OmpStoredSession): PublicSession {
	return {
		id: session.id,
		title: session.title,
		status: { type: 'idle' },
		createdAt: session.createdAt,
		updatedAt: session.updatedAt,
		cwd: session.cwd,
	};
}

export async function deleteOmpSessionFile(filePath: string): Promise<boolean> {
	try {
		await fs.promises.unlink(filePath);
		return true;
	} catch (err) {
		if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT') {
			return false;
		}
		throw err;
	}
}

function listSessionFiles(root: string): string[] {
	const files: string[] = [];
	const entries = fs.readdirSync(root, { withFileTypes: true });
	for (const entry of entries) {
		const entryPath = path.join(root, entry.name);
		if (entry.isFile() && entry.name.toLowerCase().endsWith('.jsonl')) {
			files.push(entryPath);
			continue;
		}
		if (!entry.isDirectory()) {
			continue;
		}

		try {
			const nestedEntries = fs.readdirSync(entryPath, { withFileTypes: true });
			for (const nestedEntry of nestedEntries) {
				if (nestedEntry.isFile() && nestedEntry.name.toLowerCase().endsWith('.jsonl')) {
					files.push(path.join(entryPath, nestedEntry.name));
				}
			}
		} catch {
			// Unreadable subdirectories are equivalent to empty ones for listing.
		}
	}
	return files.sort((left, right) => left.localeCompare(right));
}

function readSessionFile(filePath: string): OmpStoredSession | null {
	const stat = fs.statSync(filePath);
	const content = readFilePrefix(filePath);
	if (content === null) {
		return null;
	}

	let id: string | undefined;
	let title: string | null = null;
	let cwd = '';
	let createdAt: number | undefined;
	let updatedAt: number | undefined;
	let foundSessionRecord = false;

	for (const line of content.split(/\r?\n/)) {
		if (!line.trim()) {
			continue;
		}
		const record = parseSessionLogRecord(line);
		if (!record) {
			continue;
		}

		if (record.type === 'session') {
			foundSessionRecord = true;
			if (typeof record.id === 'string' && record.id.trim()) {
				id = record.id.trim();
			}
			if (typeof record.cwd === 'string') {
				cwd = record.cwd;
			}
			createdAt = parseTimestamp(record.timestamp) ?? createdAt;
		} else if (record.type === 'title') {
			foundSessionRecord = true;
			if (typeof record.title === 'string') {
				title = cleanTitle(record.title);
			}
			updatedAt = parseTimestamp(record.updatedAt) ?? updatedAt;
		}
	}

	if (!foundSessionRecord) {
		return null;
	}
	return {
		id: id ?? path.basename(filePath, path.extname(filePath)),
		filePath,
		title,
		cwd,
		createdAt: createdAt ?? stat.mtimeMs,
		updatedAt: updatedAt ?? stat.mtimeMs,
	};
}

function readFilePrefix(filePath: string): string | null {
	let descriptor: number | undefined;
	try {
		descriptor = fs.openSync(filePath, 'r');
		const buffer = Buffer.alloc(READ_PREFIX_BYTES);
		const bytesRead = fs.readSync(descriptor, buffer, 0, READ_PREFIX_BYTES, 0);
		return buffer.toString('utf8', 0, bytesRead);
	} catch {
		return null;
	} finally {
		if (descriptor !== undefined) {
			try {
				fs.closeSync(descriptor);
			} catch {
				// The read result is still usable if closing the descriptor fails.
			}
		}
	}
}

function parseSessionLogRecord(line: string): OmpSessionLogRecord | undefined {
	try {
		const value = JSON.parse(line) as unknown;
		if (typeof value !== 'object' || value === null || Array.isArray(value)) {
			return undefined;
		}
		return value as OmpSessionLogRecord;
	} catch {
		return undefined;
	}
}

function parseTimestamp(value: unknown): number | undefined {
	if (typeof value !== 'string' || !value.trim()) {
		return undefined;
	}
	const timestamp = Date.parse(value);
	return Number.isFinite(timestamp) ? timestamp : undefined;
}

function cleanTitle(value: string): string | null {
	const trimmed = value.trim();
	if (!trimmed) {
		return null;
	}
	const withoutIcon = trimmed.replace(LEADING_TITLE_ICONS, '').trim();
	return withoutIcon || trimmed;
}

function normalizeCwd(cwd: string, platform: NodeJS.Platform): string {
	if (!cwd) {
		return '';
	}
	const normalized = path.resolve(cwd).replace(/[\\/]+$/, '');
	return platform === 'win32' ? normalized.toLowerCase() : normalized;
}
