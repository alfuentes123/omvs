import * as assert from 'node:assert';
import {
	coerceOmpFormSubmission,
	parseOmpFormHtml,
} from '../harnesses/omp/ompFormParser';

suite('ompFormParser', () => {
	test('parseOmpFormHtml parses a fieldset radio group with a checked default', () => {
		const parsed = parseOmpFormHtml(`
			<p>Choose a fix</p>
			<fieldset>
				<legend>Fix strategy</legend>
				<label><input type="radio" name="strategy" value="safe" checked> Safe</label>
				<label><input type="radio" name="strategy" value="fast" required> Fast</label>
			</fieldset>
		`);

		assert.strictEqual(parsed.message, 'Choose a fix');
		assert.deepStrictEqual(parsed.fields, [
			{
				name: 'strategy',
				title: 'Fix strategy',
				fieldType: 'enum',
				options: [
					{ value: 'safe', label: 'Safe' },
					{ value: 'fast', label: 'Fast' },
				],
				defaultValue: 'safe',
				required: true,
			},
		]);
	});

	test('parseOmpFormHtml combines same-name checkboxes and coerces submissions to string arrays', () => {
		const parsed = parseOmpFormHtml(`
			<fieldset>
				<legend>Features</legend>
				<label><input type="checkbox" name="features" value="one" checked> One</label>
				<label><input type="checkbox" name="features" value="two"> Two</label>
				<label><input type="checkbox" name="features" value="three" checked> Three</label>
			</fieldset>
		`);

		assert.deepStrictEqual(parsed.fields, [
			{
				name: 'features',
				title: 'Features',
				fieldType: 'multi_enum',
				options: [
					{ value: 'one', label: 'One' },
					{ value: 'two', label: 'Two' },
					{ value: 'three', label: 'Three' },
				],
				defaultValue: ['one', 'three'],
			},
		]);
		assert.deepStrictEqual([...parsed.checkboxGroupNames], ['features']);
		assert.deepStrictEqual(
			coerceOmpFormSubmission(parsed, {
				features: ['one', 2, '', null, undefined, false],
			}),
			{ features: ['one', '2', 'false'] }
		);
		assert.deepStrictEqual(coerceOmpFormSubmission(parsed, { features: 'two' }), {
			features: ['two'],
		});
	});

	test('parseOmpFormHtml parses a lone checkbox as a boolean', () => {
		const parsed = parseOmpFormHtml(
			'<label><input type="checkbox" name="enabled" checked> Enable</label>'
		);

		assert.deepStrictEqual(parsed.fields, [
			{
				name: 'enabled',
				title: 'Enable',
				fieldType: 'boolean',
				defaultValue: true,
			},
		]);
		assert.deepStrictEqual([...parsed.singleCheckboxNames], ['enabled']);
		assert.deepStrictEqual(coerceOmpFormSubmission(parsed, { enabled: false }), {
			enabled: false,
		});
		assert.deepStrictEqual(coerceOmpFormSubmission(parsed, { enabled: 'yes' }), {
			enabled: true,
		});
	});

	test('parseOmpFormHtml parses input, select, and textarea fields with defaults and formats', () => {
		const parsed = parseOmpFormHtml(`
			<form>
				<p>Display name</p>
				<input type="text" name="name" value="Ada" placeholder="Your name" required>
				<p>Count</p>
				<input type="number" name="count" value="2.5" min="1" max="10">
				<p>Email</p>
				<input type="email" name="email" value="ada@example.com">
				<p>Website</p>
				<input type="url" name="website" value="https://example.com">
				<p>Date</p>
				<input type="date" name="date" value="2026-12-29">
				<p>Color</p>
				<select name="color" required>
					<option value="red">Red</option>
					<option value="blue" selected>Blue</option>
				</select>
				<p>Tags</p>
				<select name="tags" multiple>
					<option value="a" selected>A</option>
					<option value="b">B</option>
					<option value="c" selected>C</option>
				</select>
				<p>Notes</p>
				<textarea name="notes" placeholder="Details" required>Hello world</textarea>
			</form>
		`);

		assert.deepStrictEqual(parsed.fields, [
			{
				name: 'name',
				title: 'Display name',
				fieldType: 'string',
				required: true,
				defaultValue: 'Ada',
				description: 'Your name',
			},
			{
				name: 'count',
				title: 'Count',
				fieldType: 'number',
				minimum: 1,
				maximum: 10,
				defaultValue: 2.5,
			},
			{
				name: 'email',
				title: 'Email',
				fieldType: 'string',
				format: 'email',
				defaultValue: 'ada@example.com',
			},
			{
				name: 'website',
				title: 'Website',
				fieldType: 'string',
				format: 'uri',
				defaultValue: 'https://example.com',
			},
			{
				name: 'date',
				title: 'Date',
				fieldType: 'string',
				format: 'date',
				defaultValue: '2026-12-29',
			},
			{
				name: 'color',
				title: 'Color',
				fieldType: 'enum',
				options: [
					{ value: 'red', label: 'Red' },
					{ value: 'blue', label: 'Blue' },
				],
				required: true,
				defaultValue: 'blue',
			},
			{
				name: 'tags',
				title: 'Tags',
				fieldType: 'multi_enum',
				options: [
					{ value: 'a', label: 'A' },
					{ value: 'b', label: 'B' },
					{ value: 'c', label: 'C' },
				],
				defaultValue: ['a', 'c'],
			},
			{
				name: 'notes',
				title: 'Notes',
				fieldType: 'string',
				defaultValue: 'Hello world',
				required: true,
				description: 'Details',
			},
		]);
		assert.deepStrictEqual([...parsed.checkboxGroupNames], ['tags']);
		assert.deepStrictEqual(
			coerceOmpFormSubmission(parsed, {
				count: '4.75',
				name: 'Grace',
				email: '',
				tags: ['a', 2],
			}),
			{ count: 4.75, name: 'Grace', tags: ['a', '2'] }
		);
	});

	test('parseOmpFormHtml parses booldeck cards and coerces their boolean map', () => {
		const parsed = parseOmpFormHtml(
			'<booldeck><card name="a"><p>Fix A</p></card><card name="b"><p>Fix B</p></card></booldeck>'
		);

		assert.deepStrictEqual(parsed.fields, [
			{ name: 'a', title: 'Fix A', fieldType: 'boolean', defaultValue: false },
			{ name: 'b', title: 'Fix B', fieldType: 'boolean', defaultValue: false },
		]);
		assert.deepStrictEqual([...parsed.booldeckCardNames], ['a', 'b']);
		assert.deepStrictEqual(coerceOmpFormSubmission(parsed, { a: 1, b: 0 }), {
			a: true,
			b: false,
		});
	});

	test('parseOmpFormHtml decodes HTML entities in text and attributes', () => {
		const parsed = parseOmpFormHtml(
			'<p>Fish &amp; Chips &lt;3 &quot;Best&quot; &#39;Ever&#39;</p>' +
				'<input type="text" name="description" value="A &amp; B &lt;C&gt; &quot;D&quot; &#39;E&#39;">'
		);

		assert.strictEqual(parsed.message, 'Fish & Chips <3 "Best" \'Ever\'');
		assert.deepStrictEqual(parsed.fields, [
			{
				name: 'description',
				title: 'Fish & Chips <3 "Best" \'Ever\'',
				fieldType: 'string',
				defaultValue: 'A & B <C> "D" \'E\'',
			},
		]);
	});
});
