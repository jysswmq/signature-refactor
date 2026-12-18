/**
 * Full-file diff preview.
 *
 * The panel's impact list only shows call sites. This helper exposes the exact
 * proposed file (declaration + declaration body edits + selected call sites) in
 * VS Code's normal side-by-side diff, using two read-only virtual documents.
 * Nothing is written to disk; closing the diff leaves the document untouched.
 */

import * as vscode from 'vscode';

export const DIFF_SCHEME = 'signature-refactor-preview';

const MAX_ENTRIES = 40;
/** @type {Map<string, string>} */
const contents = new Map();
let sequence = 0;

function remember(uri, text) {
  contents.set(uri.toString(), text);
  while (contents.size > MAX_ENTRIES) {
    const oldest = contents.keys().next().value;
    contents.delete(oldest);
  }
}

/**
 * Register the virtual-document provider. Safe to call on every activation;
 * the provider only reads from the in-memory map above.
 *
 * @param {vscode.ExtensionContext} [context]
 */
export function registerPreviewSupport(context) {
  if (
    !vscode.workspace ||
    typeof vscode.workspace.registerTextDocumentContentProvider !== 'function'
  ) {
    return;
  }
  const registration = vscode.workspace.registerTextDocumentContentProvider(DIFF_SCHEME, {
    provideTextDocumentContent(uri) {
      return contents.get(uri.toString()) || '';
    },
  });
  if (context && Array.isArray(context.subscriptions)) {
    context.subscriptions.push(registration);
  }
}

/** One "=== file ===" section per affected file, in a stable order. */
function combinedText(entries) {
  const parts = [];
  for (const entry of entries) {
    parts.push(`=== ${entry.label} ===`, '');
    parts.push(entry.text.endsWith('\n') ? entry.text : `${entry.text}\n`);
    parts.push('');
  }
  return parts.join('\n');
}

/**
 * Open a read-only before/after diff for the plan's proposed text.
 *
 * Project-layer applies can touch several files. Since VS Code's diff command
 * compares exactly two documents, the extra files are appended below the active
 * one, each with a `=== path ===` header on both sides. A single-file diff is
 * written exactly as before (no header), so line numbers stay meaningful.
 *
 * @param {vscode.TextDocument} document
 * @param {{newText?:string}} plan
 * @param {string} title
 * @param {{extras?:{label:string,before:string,after:string}[], activeLabel?:string}} [options]
 * @returns {Promise<boolean>} false when the command is unavailable or fails
 */
export async function showSignatureDiff(document, plan, title, options = {}) {
  if (!document || !plan || typeof plan.newText !== 'string') return false;
  const execute = vscode.commands && vscode.commands.executeCommand;
  if (typeof execute !== 'function' || !vscode.Uri || typeof vscode.Uri.parse !== 'function') {
    return false;
  }

  const fileName =
    (typeof document.fileName === 'string' && document.fileName) ||
    (document.uri && (document.uri.fsPath || document.uri.path)) ||
    'file';
  const baseName = String(fileName).split(/[\\/]/).pop() || 'file';
  const extras = Array.isArray(options.extras) ? options.extras : [];
  const activeLabel = typeof options.activeLabel === 'string' && options.activeLabel
    ? options.activeLabel
    : baseName;

  let beforeText;
  let afterText;
  if (extras.length === 0) {
    beforeText = document.getText();
    afterText = plan.newText;
  } else {
    beforeText = combinedText([
      { label: activeLabel, text: document.getText() },
      ...extras.map((entry) => ({ label: entry.label, text: entry.before })),
    ]);
    afterText = combinedText([
      { label: activeLabel, text: plan.newText },
      ...extras.map((entry) => ({ label: entry.label, text: entry.after })),
    ]);
  }

  const token = `${Date.now().toString(36)}-${++sequence}`;
  const name = extras.length > 0 ? `${baseName}-and-${extras.length}-more` : baseName;
  const beforeUri = vscode.Uri.parse(
    `${DIFF_SCHEME}:/before/${token}/${encodeURIComponent(name)}`,
  );
  const afterUri = vscode.Uri.parse(
    `${DIFF_SCHEME}:/after/${token}/${encodeURIComponent(name)}`,
  );

  try {
    remember(beforeUri, beforeText);
    remember(afterUri, afterText);
    await execute('vscode.diff', beforeUri, afterUri, title, { preview: true });
    return true;
  } catch {
    return false;
  }
}
