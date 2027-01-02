import * as vscode from 'vscode';
import { TerminalViewProvider } from './terminalViewProvider';

export function activate(context: vscode.ExtensionContext): void {
	const provider = new TerminalViewProvider(context);
	void provider.initialize();

	context.subscriptions.push(
		provider,
		vscode.window.registerWebviewViewProvider(TerminalViewProvider.viewType, provider, {
			webviewOptions: {
				retainContextWhenHidden: true,
			},
		}),
		vscode.commands.registerCommand('omvs.newTerminal', () => {
			void provider.newTerminal();
		}),
		vscode.commands.registerCommand('omvs.newVibe', () => {
			void provider.newVibe();
		}),
		vscode.commands.registerCommand('omvs.newAntigravity', () => {
			void provider.newAntigravity();
		}),
		vscode.commands.registerCommand('omvs.newOpencode', () => {
			void provider.newOpencode();
		}),
		vscode.commands.registerCommand('omvs.newOmp', () => {
			void provider.newOmp();
		}),
		vscode.commands.registerCommand('omvs.focus', () => {
			void provider.focus();
		}),
		vscode.commands.registerCommand('omvs.restart', () => {
			provider.restartActive();
		}),
		vscode.commands.registerCommand('omvs.clear', () => {
			provider.clearActive();
		}),
		vscode.commands.registerCommand('omvs.openSettings', () => {
			void provider.openSettingsView();
		})
	);
}

export function deactivate(): void {}
