/* global acquireVsCodeApi */
/**
 * Shared bootstrapping and mutable UI state for the webview client.
 * Split out of media/panel.js; bundled by esbuild into media/panel.js.
 */

export const vscode = acquireVsCodeApi();
export const boot = JSON.parse(document.getElementById('bootstrap').textContent);
export const bootUi = boot.ui || {};

export const clone = (value) => JSON.parse(JSON.stringify(value));

/** Missing/unknown semantic modes fall back to `hint` (0.6.x behaviour). */
export function normalizeSemanticCheck(value) {
  return value === 'off' || value === 'filter' ? value : 'hint';
}

export const REMOTE_SEP = '\u0000';

/** Key used for remote confidence and remote exclusion sets. */
export function remoteKey(uid, id) {
  return `${uid}${REMOTE_SEP}${Number(id)}`;
}

/** Preview limit: `0` (and any non-positive value) means "show all rows". */
export function limitOf(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return Infinity;
  return Math.floor(number);
}

export const state = {
  langLabel: boot.langLabel,
  style: boot.style,
  returnTypePosition: boot.returnTypePosition,
  syntax: boot.syntax,
  canEditName: boot.canEditName !== false,
  hasReturnType: boot.hasReturnType !== false,
  name: boot.name,
  returnType: boot.returnType || '',
  params: clone(boot.params || []),
  original: {
    name: boot.name,
    returnType: boot.returnType || '',
    params: clone(boot.params || []),
  },
  longPressMs:
    typeof boot.longPressMs === 'number'
      ? boot.longPressMs
      : typeof bootUi.longPressMs === 'number'
        ? bootUi.longPressMs
        : 200,
  maxImpactItems:
    typeof boot.maxImpactItems === 'number'
      ? boot.maxImpactItems
      : typeof bootUi.maxImpactItems === 'number'
        ? bootUi.maxImpactItems
        : 20,
  locale: bootUi.locale || 'zh-cn',
  strings: bootUi.strings || {},
  fileLine: boot.fileLine || '',
  subtitle: boot.subtitle || '',
  errors: boot.errors || [],
  warnings: boot.warnings || [],
  previews: boot.previews || [],
  stats: null,
  /** Call-site ids the user unchecked manually. */
  excludedCallIds: new Set(),
  /** Call-site ids excluded automatically (and locked) by `filter` mode. */
  autoExcludedCallIds: new Set(),
  /** Semantic verification mode: off | hint | filter. */
  semanticCheck: normalizeSemanticCheck(
    boot.semanticCheck !== undefined ? boot.semanticCheck : bootUi.semanticCheck,
  ),
  /** Parameter ids the user deleted locally; the host confirms usages first. */
  removedParamIds: new Set(),
  /** Locally added parameters. Negative ids mark them as additions. */
  drafts: [],
  canAddParam: boot.canAddParam === true,
  /** Whether the language supports default parameter values (C++ / TS). */
  defaultsEnabled: boot.defaultsEnabled === true,
  /** id -> semantic | mismatch | unverified, from the language server. */
  callConfidence: new Map(),
  /** Project layer: scan status plus the calls found in other files. */
  remote: boot.remote || { status: 'off' },
  remoteFiles: [],
  remoteStats: null,
  /** `${uid}\u0000${id}` keys the user unchecked manually in other files. */
  excludedRemote: new Set(),
  /** Remote keys excluded automatically (and locked) by `filter` mode. */
  autoExcludedRemote: new Set(),
  remoteConfidence: new Map(),
  remoteOpen: true,
  remoteFocus: null,
  dragging: false,
  holdUntil: 0,
  focusKey: null,
  impactOpen: true,
  busy: false,
  structure: boot.structure || null,
  structureEnabled: boot.structureEnabled !== false,
  structureOpen: boot.structureOpen === true,
  structureForced: boot.structureForced === true,
  structureOnly: boot.structureOnly === true,
  returnTypeReadonly: boot.returnTypeReadonly === true,
  reorderEnabled: boot.reorderEnabled !== false,
  structuredSignature: boot.structuredSignature || '',
  signatureBefore: boot.structuredSignature || boot.subtitle || '',
  signatureAfter: boot.structuredSignature || boot.subtitle || '',
  /** Keys of nodes the user collapsed; everything else starts expanded. */
  collapsed: new Set(),
  treeFocusKey: 'root',
};

export const ctx = {};
