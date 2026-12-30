import * as assert from 'node:assert';
import * as vscode from 'vscode';

suite('OMVS Extension Test Suite', () => {
	test('activates and registers all OMVS commands', async () => {
		const extension = vscode.extensions.all.find((ext) => {
			const pkg: unknown = ext.packageJSON;
			return typeof pkg === 'object' && pkg !== null && 'name' in pkg && pkg.name === 'omvs';
		});
		assert.ok(extension, 'Expected OMVS extension to be loaded in test host');

		await extension.activate();
		assert.strictEqual(extension.isActive, true);

		const commands = await vscode.commands.getCommands(true);
		const expected = [
			'omvs.newTerminal',
			'omvs.newVibe',
			'omvs.newAntigravity',
			'omvs.newOpencode',
			'omvs.newOmp',
			'omvs.focus',
			'omvs.restart',
			'omvs.clear',
			'omvs.openSettings',
		];

		for (const cmd of expected) {
			assert.ok(commands.includes(cmd), `Expected command "${cmd}" to be registered`);
		}
	});
});
