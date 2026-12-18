/**
 * "Edit function signature" lightbulb.
 *
 * The Code Action mirrors the command semantics exactly: the cursor must sit on
 * the identifier that starts a declaration (normally the function name). Doing
 * so keeps the lightbulb off every call site — the refactor is advertised once,
 * on the declaration itself, instead of decorating the whole file.
 *
 * The provider never edits anything: it returns a command that opens the same
 * review panel as the keyboard shortcut, so every safety rule (preview, diff,
 * atomic WorkspaceEdit) applies unchanged.
 */

import * as vscode from 'vscode';
import { analyzeText, maskForDocument } from './session.js';
import { LANGUAGE_IDS } from '../core/lang.js';
import { t } from '../i18n.js';

/**
 * Actions for a document range, without touching global state.
 * Exported so the host tests can drive it directly.
 *
 * @param {import('vscode').TextDocument} document
 * @param {import('vscode').Range} range
 * @returns {import('vscode').CodeAction[]}
 */
export function signatureCodeActionsAt(document, range) {
  if (!document || typeof document.getText !== 'function') return [];
  if (!range || !range.start || typeof document.offsetAt !== 'function') return [];

  let analysis;
  try {
    const offset = document.offsetAt(range.start);
    const text = document.getText();
    analysis = analyzeText(text, offset, document.languageId, maskForDocument(document, text));
  } catch {
    return [];
  }
  if (!analysis || analysis.ok !== true || analysis.fromCallSite) return [];

  const title = t('codeAction.editSignature');
  const action = new vscode.CodeAction(title, vscode.CodeActionKind.RefactorRewrite);
  action.command = { command: 'signatureRefactor.open', title };
  return [action];
}

/**
 * Register the provider for every language the parser knows. Safe to call more
 * than once; the registration is disposed with the extension context.
 *
 * @param {vscode.ExtensionContext} [context]
 */
export function registerSignatureCodeActions(context) {
  if (!vscode.languages || typeof vscode.languages.registerCodeActionsProvider !== 'function') {
    return;
  }
  if (!vscode.CodeAction || !vscode.CodeActionKind) return;

  const selector = LANGUAGE_IDS.map((language) => ({ language }));
  const provider = {
    provideCodeActions(document, range, _context, token) {
      if (token && token.isCancellationRequested) return [];
      return signatureCodeActionsAt(document, range);
    },
  };
  const registration = vscode.languages.registerCodeActionsProvider(selector, provider, {
    providedCodeActionKinds: [vscode.CodeActionKind.RefactorRewrite],
  });
  if (context && Array.isArray(context.subscriptions)) {
    context.subscriptions.push(registration);
  }
  return registration;
}
