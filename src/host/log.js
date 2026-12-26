/**
 * Diagnostic output channel for the extension.
 *
 * Logging is local-only (no telemetry, no network) and callers must only pass
 * structured summaries — never source text, parameter names, expressions or
 * function bodies. The channel is created lazily on the first log/show call.
 */

import * as vscode from 'vscode';

export const OUTPUT_CHANNEL_NAME = 'Signature Refactor';

/** @type {any} */
let channel = null;
/** @type {any[]|null} */
let subscriptions = null;

/**
 * Bind logging to the current activation. Called from `activate()` so the
 * channel can be pushed into `context.subscriptions` and a fresh activation
 * (the host test double re-activates per test) never reuses an old channel.
 * @param {any} context
 */
export function initLogChannel(context) {
  channel = null;
  subscriptions = context && Array.isArray(context.subscriptions) ? context.subscriptions : null;
}

/** Lazily create and return the channel, or null when the host API is missing. */
export function getOutputChannel() {
  if (channel) return channel;
  if (!vscode.window || typeof vscode.window.createOutputChannel !== 'function') return null;
  try {
    const created = vscode.window.createOutputChannel(OUTPUT_CHANNEL_NAME);
    if (!created) return null;
    channel = created;
    if (subscriptions && !subscriptions.includes(created)) subscriptions.push(created);
    return channel;
  } catch {
    return null;
  }
}

/** Append one structured English line; never throws into host code paths. */
export function logLine(line) {
  const target = getOutputChannel();
  if (!target || typeof target.appendLine !== 'function') return;
  try {
    target.appendLine(String(line));
  } catch {
    /* diagnostics must never break the refactor flow */
  }
}

/** Reveal the output channel (`showOutput` command). */
export function showLog(preserveFocus = true) {
  const target = getOutputChannel();
  if (!target || typeof target.show !== 'function') return false;
  try {
    target.show(preserveFocus !== false);
    return true;
  } catch {
    return false;
  }
}
