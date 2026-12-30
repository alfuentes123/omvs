import * as assert from 'node:assert';
import { applyJsonPatch } from '../harnesses/vibe/jsonPatch';

suite('jsonPatch', () => {
	test('appends streamed text chunks without mutating input', () => {
		const original = {
			id: 'msg-1',
			content: [{ type: 'text', text: 'hello' }],
		};

		const patched = applyJsonPatch(original, [
			{ op: 'append', path: '/content/0/text', value: ' world' },
		]);

		assert.strictEqual(original.content[0].text, 'hello');
		assert.strictEqual(patched.content[0].text, 'hello world');
	});

	test('supports add, replace, remove, test, JSON Pointer escaping, and array "-"', () => {
		const input: Record<string, unknown> = {
			items: ['a', 'b'],
			meta: { 'a/b': 1, 't~k': 'x' },
		};

		const patched = applyJsonPatch(input, [
			{ op: 'test', path: '/meta/a~1b', value: 1 },
			{ op: 'replace', path: '/meta/t~0k', value: 'y' },
			{ op: 'add', path: '/items/-', value: 'c' },
			{ op: 'add', path: '/items/1', value: 'inserted' },
			{ op: 'remove', path: '/items/0' },
			{ op: 'add', path: '/meta/added', value: true },
		]);

		assert.deepStrictEqual(patched, {
			items: ['inserted', 'b', 'c'],
			meta: { 'a/b': 1, 't~k': 'y', added: true },
		});
	});

	test('tolerates missing intermediate parents without throwing', () => {
		const input = { a: 1 };
		const patched = applyJsonPatch(input, [
			{ op: 'replace', path: '/missing/nested/key', value: 42 },
		]);
		assert.deepStrictEqual(patched, { a: 1 });
	});
});
