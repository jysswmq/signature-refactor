/**
 * "Edit function signature" lightbulb.
 *
 * The declaration itself advertises the refactor through the same review panel
 * as the keyboard shortcut. Call sites also offer a lightweight action that
 * points the panel directly at the declaration they resolve to (the model comes
 * from the parser's call-site analysis, so overloads stay precise).
 *
 * The provider never edits anything: it returns a command that opens the same
 * review panel, so every safety rule (preview, diff, atomic WorkspaceEdit)
 * applies unchanged.
 */

import * as vscode from 'vscode';
import { maskForDocument } from './session.js';
import { analyzeAt } from '../core/signature.js';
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
  if (!LANGUAGE_IDS.includes(document.languageId)) return [];

  let analysis;
  try {
    const offset = document.offsetAt(range.start);
    const text = document.getText();
    // Lightweight parse only: no call-site scan, editability probe or typedef
    // collection is needed to decide whether an action belongs here.
    analysis = analyzeAt(text, offset, document.languageId, maskForDocument(document, text));
  } catch {
    return [];
  }
  if (!analysis || analysis.ok !== true || !analysis.model) return [];

  if (analysis.fromCallSite) {
    const title = t('codeAction.editCalledSignature', { name: analysis.model.name });
    const action = new vscode.CodeAction(title, vscode.CodeActionKind.RefactorRewrite);
    action.command = {
      command: 'signatureRefactor.open',
      title,
      arguments: [
        {
          uri: document.uri.toString(),
          offset: analysis.model.nameStart,
        },
      ],
    };
    return [action];
  }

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
