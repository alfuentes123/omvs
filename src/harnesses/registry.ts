import type { HarnessId } from '../protocol';
import { antigravityHarnessDefinition } from './antigravity/antigravitySession';
import { ompHarnessDefinition } from './omp/ompSession';
import { opencodeHarnessDefinition } from './opencode/opencodeSession';
import type { HarnessDefinition } from './types';
import { vibeHarnessDefinition } from './vibe/vibeSession';

export class HarnessRegistry {
	private readonly definitions: readonly HarnessDefinition[];

	constructor(
		definitions: readonly HarnessDefinition[] = [
			vibeHarnessDefinition,
			antigravityHarnessDefinition,
			opencodeHarnessDefinition,
			ompHarnessDefinition,
		]
	) {
		this.definitions = [...definitions];
	}

	public list(): readonly HarnessDefinition[] {
		return this.definitions;
	}

	public getById(id: HarnessId): HarnessDefinition | undefined {
		return this.definitions.find((def) => def.id === id);
	}

	public findByCommand(command: string): HarnessDefinition | undefined {
		const normalized = command.trim().toLowerCase();
		if (!normalized) {
			return undefined;
		}
		return this.definitions.find((def) =>
			def.commandNames.some((name) => name.toLowerCase() === normalized)
		);
	}

	public allCommandNames(): string[] {
		const names: string[] = [];
		const seen = new Set<string>();
		for (const def of this.definitions) {
			for (const cmd of def.commandNames) {
				const lower = cmd.toLowerCase();
				if (!seen.has(lower)) {
					seen.add(lower);
					names.push(cmd);
				}
			}
		}
		return names;
	}
}
