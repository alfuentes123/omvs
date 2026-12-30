import type { JsonPatchOperation } from './wireTypes';

function decodePointerSegment(segment: string): string {
	return segment.replace(/~1/g, '/').replace(/~0/g, '~');
}

function parseJsonPointer(pointer: string): string[] {
	if (pointer === '') {
		return [];
	}
	if (!pointer.startsWith('/')) {
		throw new Error(`Invalid JSON Pointer: "${pointer}"`);
	}
	return pointer.slice(1).split('/').map(decodePointerSegment);
}

function deepClone<T>(value: T): T {
	if (typeof structuredClone === 'function') {
		return structuredClone(value);
	}
	return JSON.parse(JSON.stringify(value)) as T;
}

function deepEqual(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) {
		return true;
	}
	if (typeof a !== typeof b || a === null || b === null) {
		return false;
	}
	if (Array.isArray(a)) {
		if (!Array.isArray(b) || a.length !== b.length) {
			return false;
		}
		for (let i = 0; i < a.length; i++) {
			if (!deepEqual(a[i], b[i])) {
				return false;
			}
		}
		return true;
	}
	if (typeof a === 'object' && typeof b === 'object') {
		const recA = a as Record<string, unknown>;
		const recB = b as Record<string, unknown>;
		const keysA = Object.keys(recA);
		const keysB = Object.keys(recB);
		if (keysA.length !== keysB.length) {
			return false;
		}
		for (const key of keysA) {
			if (!Object.prototype.hasOwnProperty.call(recB, key)) {
				return false;
			}
			if (!deepEqual(recA[key], recB[key])) {
				return false;
			}
		}
		return true;
	}
	return false;
}

function parseArrayIndex(token: string, length: number, allowEndDash: boolean): number | undefined {
	if (token === '-') {
		return allowEndDash ? length : undefined;
	}
	if (!/^(0|[1-9]\d*)$/.test(token)) {
		return undefined;
	}
	const index = Number.parseInt(token, 10);
	if (index < 0 || index > (allowEndDash ? length : length - 1)) {
		return undefined;
	}
	return index;
}

function applySingleOperation(root: unknown, operation: JsonPatchOperation): unknown {
	let segments: string[];
	try {
		segments = parseJsonPointer(operation.path);
	} catch (err) {
		console.warn('[OMVS jsonPatch] Ignoring invalid pointer:', err);
		return root;
	}

	if (segments.length === 0) {
		switch (operation.op) {
			case 'add':
			case 'replace':
				return deepClone(operation.value);
			case 'append':
				if (typeof root === 'string' && typeof operation.value === 'string') {
					return root + operation.value;
				}
				if (Array.isArray(root)) {
					root.push(deepClone(operation.value));
					return root;
				}
				return root;
			case 'remove':
				return undefined;
			case 'test':
				if (!deepEqual(root, operation.value)) {
					console.warn('[OMVS jsonPatch] Test operation mismatch at root');
				}
				return root;
		}
	}

	let parent: unknown = root;
	for (let i = 0; i < segments.length - 1; i++) {
		const seg = segments[i];
		if (Array.isArray(parent)) {
			const idx = parseArrayIndex(seg, parent.length, false);
			if (idx === undefined) {
				console.warn(
					`[OMVS jsonPatch] Missing intermediate array index "${seg}" in path "${operation.path}"`
				);
				return root;
			}
			parent = parent[idx];
		} else if (typeof parent === 'object' && parent !== null) {
			const record = parent as Record<string, unknown>;
			if (!(seg in record) || record[seg] === null || record[seg] === undefined) {
				console.warn(
					`[OMVS jsonPatch] Missing intermediate property "${seg}" in path "${operation.path}"`
				);
				return root;
			}
			parent = record[seg];
		} else {
			console.warn(
				`[OMVS jsonPatch] Non-container intermediate at "${seg}" in path "${operation.path}"`
			);
			return root;
		}
	}

	const key = segments[segments.length - 1];

	if (Array.isArray(parent)) {
		switch (operation.op) {
			case 'add': {
				const idx = parseArrayIndex(key, parent.length, true);
				if (idx === undefined) {
					console.warn(`[OMVS jsonPatch] Invalid array add index "${key}" in "${operation.path}"`);
					return root;
				}
				if (idx === parent.length) {
					parent.push(deepClone(operation.value));
				} else {
					parent.splice(idx, 0, deepClone(operation.value));
				}
				return root;
			}
			case 'replace': {
				const idx = parseArrayIndex(key, parent.length, false);
				if (idx === undefined) {
					console.warn(
						`[OMVS jsonPatch] Invalid array replace index "${key}" in "${operation.path}"`
					);
					return root;
				}
				parent[idx] = deepClone(operation.value);
				return root;
			}
			case 'append': {
				const idx = parseArrayIndex(key, parent.length, true);
				if (idx === undefined) {
					console.warn(
						`[OMVS jsonPatch] Invalid array append index "${key}" in "${operation.path}"`
					);
					return root;
				}
				if (idx === parent.length) {
					parent.push(deepClone(operation.value));
					return root;
				}
				const existing = parent[idx];
				if (typeof existing === 'string' && typeof operation.value === 'string') {
					parent[idx] = existing + operation.value;
				} else if (Array.isArray(existing)) {
					existing.push(deepClone(operation.value));
				} else {
					console.warn(
						`[OMVS jsonPatch] Cannot append to non-string/array at "${operation.path}"`
					);
				}
				return root;
			}
			case 'remove': {
				const idx = parseArrayIndex(key, parent.length, false);
				if (idx === undefined) {
					console.warn(
						`[OMVS jsonPatch] Invalid array remove index "${key}" in "${operation.path}"`
					);
					return root;
				}
				parent.splice(idx, 1);
				return root;
			}
			case 'test': {
				const idx = parseArrayIndex(key, parent.length, false);
				if (idx === undefined || !deepEqual(parent[idx], operation.value)) {
					console.warn(`[OMVS jsonPatch] Test operation mismatch at "${operation.path}"`);
				}
				return root;
			}
		}
	}

	if (typeof parent === 'object' && parent !== null) {
		const record = parent as Record<string, unknown>;
		switch (operation.op) {
			case 'add':
			case 'replace': {
				record[key] = deepClone(operation.value);
				return root;
			}
			case 'append': {
				const existing = record[key];
				if (typeof existing === 'string' && typeof operation.value === 'string') {
					record[key] = existing + operation.value;
				} else if (existing === undefined && typeof operation.value === 'string') {
					record[key] = operation.value;
				} else if (Array.isArray(existing)) {
					existing.push(deepClone(operation.value));
				} else {
					console.warn(
						`[OMVS jsonPatch] Cannot append to non-string/array at "${operation.path}"`
					);
				}
				return root;
			}
			case 'remove': {
				delete record[key];
				return root;
			}
			case 'test': {
				if (!deepEqual(record[key], operation.value)) {
					console.warn(`[OMVS jsonPatch] Test operation mismatch at "${operation.path}"`);
				}
				return root;
			}
		}
	}

	console.warn(`[OMVS jsonPatch] Cannot apply "${operation.op}" to non-container at "${operation.path}"`);
	return root;
}

/**
 * Applies a sequence of Vibe JSON Patch operations (`add`, `append`, `replace`,
 * `remove`, `test`) to a deep clone of `target` without mutating the input.
 * Tolerates missing intermediate parents safely by logging and falling back.
 */
export function applyJsonPatch<T>(target: T, ops: readonly JsonPatchOperation[]): T {
	let result: unknown = deepClone(target);
	for (const op of ops) {
		result = applySingleOperation(result, op);
	}
	return result as T;
}
