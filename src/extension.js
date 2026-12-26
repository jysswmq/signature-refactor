import * as vscode from 'vscode';
import {
  openRefactorPanel,
  applyConfigurationChange,
  appLanguage,
  extractTypedefCommand,
} from './host/panel.js';
import { readConfig, CONFIG_SECTION } from './host/config.js';
import { registerPreviewSupport } from './host/diff.js';
import { registerSignatureCodeActions } from './host/code-actions.js';
import { initLogChannel, showLog } from './host/log.js';
import { resolveLocale, setLocale, t } from './i18n.js';

/**
 * @param {vscode.ExtensionContext} context
 */
export function activate(context) {
  const config = readConfig();
  setLocale(resolveLocale(config.language, appLanguage()));
  initLogChannel(context);
  registerPreviewSupport(context);
  registerSignatureCodeActions(context);

  const command = vscode.commands.registerCommand('signatureRefactor.open', async (arg) => {
    try {
      const target =
        arg && typeof arg === 'object' && !Array.isArray(arg)
          ? { uri: arg.uri, offset: arg.offset }
          : undefined;
      await openRefactorPanel(context, target ? { target } : {});
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      console.error('[signature-refactor]', error);
      vscode.window.showErrorMessage(t('host.error.unexpected', { message }));
    }
  });

  const structureCommand = vscode.commands.registerCommand(
    'signatureRefactor.showStructure',
    async () => {
      try {
        await openRefactorPanel(context, { focusStructure: true });
      } catch (error) {
        const message = error && error.message ? error.message : String(error);
        console.error('[signature-refactor]', error);
        vscode.window.showErrorMessage(t('host.error.unexpected', { message }));
      }
    },
  );

  const extractCommand = vscode.commands.registerCommand(
    'signatureRefactor.extractTypedef',
    async () => {
      try {
        await extractTypedefCommand();
      } catch (error) {
        const message = error && error.message ? error.message : String(error);
        console.error('[signature-refactor]', error);
        vscode.window.showErrorMessage(t('host.error.unexpected', { message }));
      }
    },
  );

  const outputCommand = vscode.commands.registerCommand('signatureRefactor.showOutput', () => {
    try {
      showLog(true);
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      vscode.window.showErrorMessage(t('host.error.unexpected', { message }));
    }
  });

  context.subscriptions.push(command, structureCommand, extractCommand, outputCommand);

  // Font, language and colour settings are applied live: the webview receives
  // a `settings` message from the panel layer and updates its CSS variables and
  // labels in place. Only the manifest strings (command titles / setting
  // descriptions) are static and follow VS Code's own display language.
  if (typeof vscode.workspace.onDidChangeConfiguration === 'function') {
    const listener = vscode.workspace.onDidChangeConfiguration((event) => {
      if (!event.affectsConfiguration(CONFIG_SECTION)) return;
      const next = readConfig();
      setLocale(resolveLocale(next.language, appLanguage()));
      applyConfigurationChange();

      if (event.affectsConfiguration(`${CONFIG_SECTION}.language`)) {
        const reload = t('host.action.reloadWindow');
        void vscode.window
          .showInformationMessage(t('host.info.languageChanged'), reload)
          .then((choice) => {
            if (choice === reload) {
              void vscode.commands.executeCommand('workbench.action.reloadWindow');
            }
          });
      }
    });
    context.subscriptions.push(listener);
  }
}

export function deactivate() {
  /* nothing to tear down */
}
