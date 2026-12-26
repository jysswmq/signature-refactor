/**
 * VS Code glue: owns the webview panel, keeps a session in sync with the
 * document, and applies the plan as a single undoable workspace edit.
 */

import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import {
  analyzeText,
  computePlan,
  initialPreviews,
  limitOf,
  maskForDocument,
  relocateDeclaration,
  toEdited,
} from './session.js';
import {
  canAddParameter,
  canDeleteParameter,
  declarationsHaveSameSignature,
  describeEditable,
  findLinkedDeclarations,
  isPinnedParam,
  previewSignature,
} from '../core/plan.js';
import { listDeclarations } from '../core/signature.js';
import { buildHierarchy } from '../core/hierarchy.js';
import { supportsParameterDefaults } from '../core/lang.js';
import { findParameterUsages } from '../core/usage.js';
import {
  canExtractTypedef,
  extractTypedef,
  suggestTypedefName,
} from '../core/typedef-extract.js';
import { renderHtml } from '../webview/html.js';
import { readConfig } from './config.js';
import {
  DEFAULT_SEMANTIC_TIMEOUT_MS,
  resolveCallSiteConfidence,
  resolveRemoteCallSiteConfidence,
} from './confidence.js';
import { showSignatureDiff } from './diff.js';
import { logLine } from './log.js';
import { canScanWorkspace } from './workspace-calls.js';
import { createRemoteController } from './remote.js';
import { getStrings, resolveLocale, setLocale, translate } from '../i18n.js';
import { lineAt, lineStarts } from '../core/text.js';

const VIEW_TYPE = 'signatureRefactor.panel';

/**
 * @typedef {Object} ActivePanel
 * @property {vscode.WebviewPanel} panel
 * @property {any} session
 * @property {any} settings
 * @property {string} locale
 * @property {boolean} [applying]
 * @property {any} [remote]
 * @property {(options?: {force?: boolean}) => Promise<void>} [refreshSemanticConfidence]
 * @property {() => void} [rescanRemoteIfNeeded]
 * @property {() => void} [startRemoteScan]
 * @property {(paramId:any) => Promise<void>} [extractTypedef]
 * @property {(paramId:any) => Promise<void>} [deleteParam]
 */

/** @type {ActivePanel|null} */
let active = null;

/**
 * Drop malformed/stale call-site ids coming from the webview. Only ids that
 * still point at a call site in the current analysis survive.
 */
function normalizeExcluded(analysis, raw) {
  const count = analysis && Array.isArray(analysis.sites) ? analysis.sites.length : 0;
  if (!Array.isArray(raw) || count === 0) return [];
  const seen = new Set();
  const out = [];
  for (const value of raw) {
    const id = Number(value);
    if (!Number.isInteger(id) || id < 0 || id >= count || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out.sort((a, b) => a - b);
}

function makeNonce() {
  return randomBytes(16).toString('base64');
}

/** Value of `vscode.env.language`, with a safe fallback for tests. */
export function appLanguage() {
  return vscode.env && typeof vscode.env.language === 'string' ? vscode.env.language : 'en';
}

/** Everything the webview needs to localise + theme itself. */
function uiPayload(locale, settings) {
  return {
    locale,
    strings: getStrings(locale),
    fontFamily: settings.fontFamily,
    fontSize: settings.fontSize,
    codeFontFamily: settings.codeFontFamily,
    codeFontSize: settings.codeFontSize,
    colorTheme: settings.colorTheme,
    accentColor: settings.accentColor,
    groupBorderColor: settings.groupBorderColor,
    longPressMs: settings.longPressMs,
    maxImpactItems: settings.maxImpactItems,
    semanticCheck: settings.semanticCheck,
    semanticTimeoutMs: settings.semanticTimeoutMs,
    showHierarchy: settings.showHierarchy,
    expandHierarchy: settings.expandHierarchy,
  };
}

function relativeName(document) {
  const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
  if (folder) {
    try {
      const relative = vscode.workspace.asRelativePath(document.uri, false);
      if (relative && !relative.startsWith('..')) return relative;
    } catch {
      /* fall through */
    }
  }
  return document.fileName || document.uri.path;
}

/** The unchanged signature, used for baseline remote previews. */
function identityEditFor(model) {
  return {
    name: model.name,
    returnType: model.returnType.text,
    params: model.params.map((param) => ({
      id: param.index,
      name: param.name,
      type: param.type,
    })),
  };
}

/** Turn an analysis into the JSON payload the webview boots with. */
function buildBootState(document, analysis, settings, locale, options = {}) {
  const { model, info } = analysis;
  const documentText = analysis.text ?? document.getText();
  const editable =
    analysis.editable || describeEditable(model, document.getText(), analysis.mask);
  const identityEdit = identityEditFor(model);
  const file = relativeName(document);
  const crossFileEnabled = settings.crossFileCallSites !== false;
  const remoteStatus = !crossFileEnabled
    ? 'off'
    : canScanWorkspace(document)
      ? 'scanning'
      : 'unsupported';
  const line = analysis.lineOf(model.nameStart);
  const signature = previewSignature(model, identityEdit);

  /** @type {{key:string, params?:any}[]} */
  const warnings = [];
  const { linked, unsynced } = findLinkedDeclarations(model, analysis.declarations);
  if (linked.length > 0) {
    warnings.push({ key: 'host.warn.linkedDeclarations', params: { count: linked.length } });
  }
  if (unsynced.length > 0) {
    warnings.push({ key: 'host.warn.multipleDeclarations', params: { count: unsynced.length } });
  }
  if (analysis.fromCallSite) {
    warnings.push({ key: 'host.warn.fromCallSite' });
  }

  const structure = buildHierarchy(model, { typedefs: analysis.typedefs });
  if (options.focusStructure && !structure.available) {
    warnings.push({ key: 'host.warn.noStructure' });
  }

  return {
    langLabel: info.label,
    style: model.style,
    returnTypePosition: model.returnTypePosition,
    syntax: model.syntax,
    canEditName: model.syntax !== 'constructor' && editable.name,
    hasReturnType: !(model.syntax === 'constructor' && model.returnType.text === ''),
    returnTypeReadonly:
      !(model.syntax === 'constructor' && model.returnType.text === '') &&
      !editable.returnType,
    reorderEnabled: editable.reorder,
    name: model.name,
    returnType: model.returnType.text,
    params: model.params.map((param) => ({
      id: param.index,
      name: param.name,
      type: param.type,
      mode: param.mode,
      variadic: param.variadic,
      star: param.star || '',
      pinned: isPinnedParam(model, param.index),
      optional: param.optional,
      defaultValue: param.defaultValue,
      nameEditable: Boolean(editable.paramNames[param.index]),
      typeEditable: Boolean(editable.paramTypes[param.index]),
      canExtractTypedef: canExtractTypedef(analysis, param.index, {
        placement: settings.typedefPlacement,
      }),
      canDelete: canDeleteParameter(model, analysis.text, analysis.mask, editable, param.index),
    })),
    longPressMs: settings.longPressMs,
    maxImpactItems: settings.maxImpactItems,
    semanticCheck: settings.semanticCheck,
    semanticTimeoutMs: settings.semanticTimeoutMs,
    canAddParam: canAddParameter(model, documentText, analysis.mask, editable, info),
    defaultsEnabled: supportsParameterDefaults(info),
    fileLine: `${file}:${line}`,
    subtitle: `${file}:${line} · ${signature}`,
    structure: structure.available ? structure : null,
    structureEnabled: settings.showHierarchy,
    structureOpen:
      Boolean(options.focusStructure) ||
      settings.expandHierarchy ||
      Boolean(editable.structureOnly),
    structureForced: Boolean(options.focusStructure),
    structureOnly: Boolean(editable.structureOnly),
    structuredSignature: model.signatureText || '',
    previews: initialPreviews(analysis, limitOf(settings.maxImpactItems)),
    remote: {
      status: remoteStatus,
    },
    warnings,
    ui: uiPayload(locale, settings),
  };
}

/** Quick-pick rows for every parameter that can be extracted into a typedef. */
function extractableParamItems(analysis, locale, placement) {
  const items = [];
  analysis.model.params.forEach((param, index) => {
    if (!canExtractTypedef(analysis, index, { placement })) return;
    const name = param.name || translate(locale, 'param.unnamed');
    items.push({
      label: `${name}: ${param.type}`,
      description: translate(locale, 'host.extract.quickDescription', {
        index: index + 1,
      }),
      index,
    });
  });
  return items;
}

/**
 * @param {vscode.ExtensionContext} context
 * @param {{focusStructure?: boolean, target?: {uri?: string, offset?: number}}} [options]
 */
export async function openRefactorPanel(context, options = {}) {
  const settings = readConfig();
  const locale = resolveLocale(settings.language, appLanguage());
  setLocale(locale);

  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showWarningMessage(translate(locale, 'host.warn.noEditor'));
    return;
  }

  const document = editor.document;
  let text = document.getText();
  let offset = document.offsetAt(editor.selection.active);
  const target = options && options.target;
  if (target && typeof target === 'object') {
    const targetOffset = Number(target.offset);
    if (
      typeof target.uri === 'string' &&
      target.uri === document.uri.toString() &&
      Number.isInteger(targetOffset) &&
      targetOffset >= 0 &&
      targetOffset <= text.length
    ) {
      offset = targetOffset;
    }
  }

  let analysis;
  try {
    analysis = analyzeText(text, offset, document.languageId, maskForDocument(document, text));
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    vscode.window.showErrorMessage(translate(locale, 'host.error.parse', { message }));
    return;
  }

  if (!analysis.ok) {
    const canPick =
      analysis.code === 'no-identifier' || analysis.code === 'not-a-function';
    if (!canPick) {
      vscode.window.showWarningMessage(analysis.message);
      return;
    }
    if (typeof vscode.window.showQuickPick !== 'function') {
      vscode.window.showWarningMessage(analysis.message);
      return;
    }
    const mask = analysis.mask || maskForDocument(document, text);
    const declarations = listDeclarations(text, mask, analysis.info);
    if (declarations.length === 0) {
      vscode.window.showWarningMessage(translate(locale, 'host.warn.noDeclarations'));
      return;
    }
    const starts = lineStarts(text);
    const items = declarations.map((decl) => ({
      label: previewSignature(decl, identityEditFor(decl)),
      description: translate(locale, 'host.quickPick.line', {
        line: lineAt(starts, decl.nameStart) + 1,
      }),
      offset: decl.nameStart,
    }));
    let picked;
    try {
      picked = await vscode.window.showQuickPick(items, {
        title: translate(locale, 'host.quickPick.title'),
        placeHolder: translate(locale, 'host.quickPick.placeholder'),
        matchOnDescription: true,
        ignoreFocusOut: true,
      });
    } catch {
      return;
    }
    if (!picked || !Number.isInteger(picked.offset)) return;
    const currentEditor = vscode.window.activeTextEditor;
    if (!currentEditor || currentEditor.document !== document) return;
    text = document.getText();
    if (picked.offset < 0 || picked.offset > text.length) return;
    try {
      analysis = analyzeText(
        text,
        picked.offset,
        document.languageId,
        maskForDocument(document, text),
      );
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      vscode.window.showErrorMessage(translate(locale, 'host.error.parse', { message }));
      return;
    }
    if (!analysis.ok) {
      vscode.window.showWarningMessage(analysis.message);
      return;
    }
  }

  if (active) {
    active.panel.dispose();
    active = null;
  }

  const { model } = analysis;
  const panelTitle = translate(locale, 'panel.title', { name: model.name });

  const panel = vscode.window.createWebviewPanel(
    VIEW_TYPE,
    panelTitle,
    vscode.ViewColumn.Active,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')],
    },
  );

  const mediaRoot = vscode.Uri.joinPath(context.extensionUri, 'media');

  panel.webview.html = renderHtml({
    cspSource: panel.webview.cspSource,
    nonce: makeNonce(),
    cssUri: panel.webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'panel.css')).toString(),
    jsUri: panel.webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'panel.js')).toString(),
    state: buildBootState(document, analysis, settings, locale, options),
    title: panelTitle,
  });

  const session = {
    document,
    analysis,
    version: document.version,
    /**
     * Re-analyse when the document changed while the panel was open.
     * @returns {boolean} false when the function can no longer be found
     */
    refresh() {
      if (document.version === this.version) return true;
      const current = document.getText();
      const mask = maskForDocument(document, current);
      const model = relocateDeclaration(current, document.languageId, this.analysis.model, mask);
      if (!model) return false;
      let next;
      try {
        next = analyzeText(current, model.nameStart, document.languageId, mask);
      } catch {
        return false;
      }
      if (!next.ok) return false;
      if (next.model.name !== this.analysis.model.name) return false;
      if (next.model.params.length !== this.analysis.model.params.length) return false;
      if (
        Boolean(next.model.returnType.synthetic) !==
        Boolean(this.analysis.model.returnType.synthetic)
      ) {
        return false;
      }
      this.analysis = next;
      this.version = document.version;
      return true;
    },
    plan(edited, excludedCallSites = []) {
      return computePlan(this.analysis, edited, {
        applyRecursivelyToCalls: instance.settings.applyRecursivelyToCalls,
        excludedCallSites,
      });
    },
  };

  const scanAvailable = canScanWorkspace(document);
  const remoteEnabled = settings.crossFileCallSites !== false && scanAvailable;
  const instance = {
    panel,
    session,
    settings,
    locale,
    confidenceToken: 0,
    applying: false,
    semantic: {
      generation: 0,
      key: '',
      done: false,
      task: Promise.resolve(),
      localToken: 0,
      localPending: null,
      local: { key: '', items: [], stats: null },
      remote: { key: '', items: [], stats: null },
    },
    remote: {
      enabled: remoteEnabled,
      status: !settings.crossFileCallSites
        ? 'off'
        : scanAvailable
          ? 'scanning'
          : 'unsupported',
      files: [],
      scannedFiles: 0,
      candidateFiles: 0,
      totalSites: 0,
      truncated: false,
      error: '',
      modelName: analysis.model.name,
      paramCount: analysis.model.params.length,
      scanToken: 0,
      confidenceToken: 0,
      ready: Promise.resolve(),
    },
  };
  active = instance;

  const tr = (key, params) => translate(instance.locale, key, params);

  const postBusy = (value) => {
    if (active !== instance) return;
    void panel.webview.postMessage({ type: 'busy', value });
  };

  const postValidation = (plan, excluded = [], remoteView = null) => {
    if (active !== instance) return;
    const errors = plan.errors.slice();
    if (remoteView && Array.isArray(remoteView.errors)) {
      for (const error of remoteView.errors) errors.push(error);
    }
    void panel.webview.postMessage({
      type: 'validation',
      payload: {
        errors,
        warnings: plan.warnings,
        previews: plan.previews.slice(0, limitOf(instance.settings.maxImpactItems)),
        stats: plan.stats,
        excluded: excluded.slice(),
        remoteFiles: remoteView ? remoteView.files : [],
        remoteStats: remoteView ? remoteView.stats : null,
        signatureBefore: plan.signatureBefore || '',
        signature: plan.signaturePreview || '',
      },
    });
  };

  const emptySemanticStats = () => ({
    total: 0,
    semantic: 0,
    mismatch: 0,
    unverified: 0,
    timeouts: 0,
    aborted: false,
  });

  const postConfidenceItems = (items, stats) => {
    if (active !== instance) return;
    void panel.webview.postMessage({
      type: 'confidence',
      payload: { items, stats: stats || null },
    });
  };

  const postRemoteConfidenceItems = (items, stats) => {
    if (active !== instance) return;
    void panel.webview.postMessage({
      type: 'remoteConfidence',
      payload: { items, stats: stats || null },
    });
  };

  /**
   * Validity key of the semantic confidence state: document version, function
   * name, parameter count and the current remote scan token/status.
   */
  const semanticStateKey = () =>
    [
      session.version,
      session.analysis.model.name,
      session.analysis.model.params.length,
      instance.remote.scanToken,
      instance.remote.status,
    ].join('|');

  const localSemanticKey = () =>
    [session.version, session.analysis.model.name, session.analysis.model.params.length].join('|');

  const remoteSemanticEligible = () => {
    const remote = instance.remote;
    return Boolean(
      remote.enabled &&
        remote.status === 'ready' &&
        remote.files.length > 0 &&
        remote.modelName === session.analysis.model.name &&
        remote.paramCount === session.analysis.model.params.length,
    );
  };

  /** Name ranges of the active declaration plus same-signature siblings. */
  const activeDeclarationRanges = (analysis) => {
    const model = analysis.model;
    const ranges = [];
    const push = (decl) => {
      if (
        decl &&
        Number.isInteger(decl.nameStart) &&
        Number.isInteger(decl.nameEnd) &&
        decl.nameEnd > decl.nameStart
      ) {
        ranges.push({ start: decl.nameStart, end: decl.nameEnd });
      }
    };
    push(model);
    const { linked } = findLinkedDeclarations(model, analysis.declarations || []);
    for (const decl of linked) push(decl);
    return ranges;
  };

  /** Accepted definition ranges for remote calls: active file + paired files. */
  const acceptedForRemoteCalls = (analysis) => {
    const model = analysis.model;
    const entries = [{ document, ranges: activeDeclarationRanges(analysis) }];
    for (const file of instance.remote.files || []) {
      if (!file || file.paired !== true || !file.document || !Array.isArray(file.declarations)) {
        continue;
      }
      const ranges = [];
      for (const decl of file.declarations) {
        if (!decl || decl.name !== model.name) continue;
        if (!declarationsHaveSameSignature(model, decl)) continue;
        if (
          Number.isInteger(decl.nameStart) &&
          Number.isInteger(decl.nameEnd) &&
          decl.nameEnd > decl.nameStart
        ) {
          ranges.push({ start: decl.nameStart, end: decl.nameEnd });
        }
      }
      if (ranges.length > 0) entries.push({ document: file.document, ranges });
    }
    return entries;
  };

  /**
   * Start (or reuse) the single semantic confidence task covering every local
   * and remote call site. Local and remote resolver pools are bounded to four
   * workers and run one after another; a module-wide gate in `confidence.js`
   * keeps at most four definition requests holding/waiting for a slot across
   * overlapping resolver generations. Already timed-out underlying provider
   * calls cannot be cancelled and may linger briefly; the consecutive-timeout
   * breaker stops further work.
   *
   * @param {{force?: boolean}} [options]
   */
  const startSemanticConfidence = (options = {}) => {
    if (active !== instance) return Promise.resolve();
    const semantic = instance.semantic;
    const force = options && options.force === true;
    const mode = instance.settings.semanticCheck;

    if (mode === 'off') {
      semantic.generation++;
      semantic.localToken++;
      semantic.localPending = null;
      semantic.key = semanticStateKey();
      semantic.done = true;
      semantic.task = Promise.resolve();
      semantic.local = { key: '', items: [], stats: null };
      semantic.remote = { key: '', items: [], stats: null };
      postConfidenceItems([], null);
      postRemoteConfidenceItems([], null);
      return semantic.task;
    }

    const key = semanticStateKey();
    if (!force && semantic.key === key && semantic.task) return semantic.task;
    semantic.generation++;
    const generation = semantic.generation;
    semantic.key = key;
    semantic.done = false;
    if (force) {
      semantic.local = { key: '', items: [], stats: null };
      semantic.remote = { key: '', items: [], stats: null };
    }

    const analysis = session.analysis;
    const localKey = localSemanticKey();
    const remoteEligible = remoteSemanticEligible();
    const remoteKey = remoteEligible
      ? [
          localKey,
          instance.remote.scanToken,
          instance.remote.modelName,
          instance.remote.paramCount,
        ].join('|')
      : '';
    if (!remoteEligible) {
      semantic.remote = { key: '', items: [], stats: null };
    }
    const timeoutMs = instance.settings.semanticTimeoutMs;
    const stale = () =>
      active !== instance || generation !== semantic.generation || key !== semanticStateKey();

    const task = (async () => {
      let localItems;
      let localStats;
      if (!force && semantic.local.key === localKey) {
        localItems = semantic.local.items;
        localStats = semantic.local.stats;
      } else {
        // Local resolution is keyed only by document state, so a scan finishing
        // (which changes the remote key) reuses a pending local request
        // instead of issuing duplicate definition calls.
        let pending =
          !force && semantic.localPending && semantic.localPending.key === localKey
            ? semantic.localPending
            : null;
        if (!pending) {
          const localToken = ++semantic.localToken;
          const promise = resolveCallSiteConfidence(document, analysis, {
            acceptedRanges: activeDeclarationRanges(analysis),
            timeoutMs,
            isCancelled: () =>
              active !== instance ||
              semantic.localToken !== localToken ||
              localSemanticKey() !== localKey,
          }).catch(() => null);
          const entry = { key: localKey, promise, startedAt: Date.now(), logged: false };
          pending = entry;
          semantic.localPending = entry;
          void promise.then(() => {
            if (semantic.localPending === entry) semantic.localPending = null;
          });
        }
        const result = await pending.promise;
        if (!result || stale()) return;
        localItems = result.items;
        localStats = result.stats;
        semantic.local = { key: localKey, items: localItems, stats: localStats };
        if (!pending.logged) {
          pending.logged = true;
          logLine(
            `[confidence] local total=${localStats.total} semantic=${localStats.semantic} mismatch=${localStats.mismatch} unverified=${localStats.unverified} timeouts=${localStats.timeouts} aborted=${localStats.aborted} ms=${Date.now() - pending.startedAt}`,
          );
        }
      }
      if (stale()) return;
      postConfidenceItems(localItems, localStats);

      if (remoteEligible) {
        let remoteItems;
        let remoteStats;
        if (!force && semantic.remote.key === remoteKey) {
          remoteItems = semantic.remote.items;
          remoteStats = semantic.remote.stats;
        } else {
          const started = Date.now();
          const result = await resolveRemoteCallSiteConfidence(
            instance.remote.files,
            document,
            analysis,
            {
              accepted: acceptedForRemoteCalls(analysis),
              timeoutMs,
              isCancelled: stale,
            },
          );
          if (stale()) return;
          remoteItems = result.items;
          remoteStats = result.stats;
          semantic.remote = { key: remoteKey, items: remoteItems, stats: remoteStats };
          logLine(
            `[confidence] remote total=${remoteStats.total} semantic=${remoteStats.semantic} mismatch=${remoteStats.mismatch} unverified=${remoteStats.unverified} timeouts=${remoteStats.timeouts} aborted=${remoteStats.aborted} ms=${Date.now() - started}`,
          );
        }
        if (stale()) return;
        postRemoteConfidenceItems(remoteItems, remoteStats);
      } else if (instance.remote.enabled && instance.remote.status === 'ready') {
        postRemoteConfidenceItems([], emptySemanticStats());
      }

      if (stale()) return;
      semantic.done = true;
    })().catch(() => {
      if (active === instance && generation === semantic.generation && semantic.key === key) {
        semantic.done = true;
      }
    });

    semantic.task = task;
    return task;
  };
  instance.refreshSemanticConfidence = (options = {}) => startSemanticConfidence(options);

  /**
   * `filter` mode applies only after waiting at most `semanticTimeoutMs` for
   * the semantic task of the current state to finish. A timeout falls back to
   * the user's own selection; it never waits indefinitely.
   */
  const waitForSemanticBudget = async (timeoutMs) => {
    const semantic = instance.semantic;
    const budget =
      Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
        ? Math.floor(Number(timeoutMs))
        : DEFAULT_SEMANTIC_TIMEOUT_MS;
    const key = semanticStateKey();
    if (!(semantic.key === key && semantic.task)) void startSemanticConfidence();
    if (semantic.key === key && semantic.done) {
      logLine('[confidence] apply-wait mode=filter result=ready ms=0');
      return { ready: true, key };
    }
    const started = Date.now();
    let timedOut = false;
    let timer = null;
    try {
      await Promise.race([
        semantic.task || Promise.resolve(),
        new Promise((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve(undefined);
          }, budget);
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
    const ready = !timedOut && semantic.key === key && semantic.done === true;
    logLine(
      `[confidence] apply-wait mode=filter result=${ready ? 'ready' : 'timeout'} ms=${Date.now() - started}`,
    );
    return { ready, key };
  };

  /* ----- project layer: calls in other workspace files -------------- */

  const remoteController = createRemoteController({
    panel,
    document,
    instance,
    session,
    identityEditFor,
    isActive: () => active === instance,
    onRemoteReady: () => {
      void startSemanticConfidence();
    },
  });
  const {
    computeRemoteView,
    normalizeExcludedRemote,
    startRemoteScan,
    waitForRemoteScan,
    verifyRemoteFiles,
    rescanRemoteIfNeeded,
    dispose: disposeRemoteController,
  } = remoteController;
  const statusMessage = (message, timeout = 5000) => {
    if (typeof vscode.window.setStatusBarMessage === 'function') {
      vscode.window.setStatusBarMessage(message, timeout);
    }
  };

  /**
   * Put every edit into one WorkspaceEdit and apply it once. Keeping this in a
   * single helper is what makes both signature edits and typedef extraction a
   * single undo step.
   */
  const commitEdits = async (edits, remotePlans = []) => {
    const workspaceEdit = new vscode.WorkspaceEdit();
    for (const edit of edits) {
      workspaceEdit.replace(
        document.uri,
        new vscode.Range(document.positionAt(edit.start), document.positionAt(edit.end)),
        edit.newText,
      );
    }
    for (const plan of remotePlans) {
      for (const edit of plan.edits) {
        workspaceEdit.replace(
          plan.uri,
          new vscode.Range(
            plan.document.positionAt(edit.start),
            plan.document.positionAt(edit.end),
          ),
          edit.newText,
        );
      }
    }
    try {
      return await vscode.workspace.applyEdit(workspaceEdit);
    } catch {
      return false;
    }
  };

  const applyEdit = async (editedPayload, rawExcluded, rawExcludedRemote) => {
    // Host-side reentrancy guard: the webview disables its Apply button while
    // busy, but a duplicate `apply` message must never run a second concurrent
    // edit against the same snapshot.
    if (active !== instance || instance.applying) return;
    instance.applying = true;
    postBusy(true);
    const logApply = (result, reason = '', extra = {}) => {
      logLine(
        `[apply] result=${result} localEdits=${extra.localEdits || 0} remoteFiles=${
          extra.remoteFiles || 0
        } excluded=${extra.excluded || 0} skipped=${extra.skipped || 0}${
          reason ? ` reason=${reason}` : ''
        }`,
      );
    };
    try {
      // A project-layer apply must include the scanned remote calls. Waiting a
      // few seconds is better than silently applying the declaration alone.
      await waitForRemoteScan();
      if (active !== instance) return;
      if (instance.remote.enabled && instance.remote.status === 'scanning') {
        logApply('rejected', 'scan-incomplete');
        postBusy(false);
        vscode.window.showWarningMessage(tr('host.warn.remoteScanIncomplete'));
        return;
      }
      // A failed scan is not the same as "no other files": refuse the whole
      // apply instead of silently touching only the active declaration.
      if (instance.remote.enabled && instance.remote.status === 'error') {
        logApply('rejected', 'scan-error');
        postBusy(false);
        vscode.window.showWarningMessage(tr('host.warn.remoteScanFailed'));
        return;
      }

      if (!session.refresh()) {
        logApply('rejected', 'relocate-failed');
        postBusy(false);
        vscode.window.showWarningMessage(tr('host.warn.relocateFailed'));
        return;
      }
      if (session.analysis.editable && session.analysis.editable.structureOnly) {
        logApply('rejected', 'structure-only');
        postBusy(false);
        vscode.window.showErrorMessage(tr('core.plan.structuredReadOnly'));
        return;
      }

      // `filter` mode enforces the semantic rule host-side: wait at most
      // `semanticTimeoutMs` for the current semantic task, then force every
      // `mismatch` site of the active state into this apply's exclusions.
      let semanticReady = false;
      if (instance.settings.semanticCheck === 'filter') {
        const waited = await waitForSemanticBudget(instance.settings.semanticTimeoutMs);
        if (active !== instance) return;
        semanticReady = waited.ready === true;
      }

      const rawLocal = Array.isArray(rawExcluded) ? rawExcluded.slice() : [];
      const rawRemote = Array.isArray(rawExcludedRemote) ? rawExcludedRemote.slice() : [];
      if (semanticReady) {
        for (const item of instance.semantic.local.items) {
          if (item && item.level === 'mismatch') rawLocal.push(item.id);
        }
        if (remoteSemanticEligible()) {
          for (const item of instance.semantic.remote.items) {
            if (item && item.level === 'mismatch') rawRemote.push({ file: item.file, id: item.id });
          }
        }
      }
      const excluded = normalizeExcluded(session.analysis, rawLocal);
      const edited = toEdited(session.analysis.model, editedPayload);
      const plan = session.plan(edited, excluded);
      const remoteExcluded = normalizeExcludedRemote(rawRemote);
      const remoteView = computeRemoteView(edited, remoteExcluded);

      if (!plan.ok) {
        logApply('rejected', 'plan-invalid', {
          remoteFiles: remoteView.plans.length,
          excluded: (plan.stats.excludedCalls || 0) + (remoteView.stats.excludedCalls || 0),
          skipped: (plan.stats.skippedCalls || 0) + (remoteView.stats.skippedCalls || 0),
        });
        postValidation(plan, excluded, remoteView);
        postBusy(false);
        const first = plan.errors[0];
        vscode.window.showErrorMessage(first ? first.message : tr('host.error.noEdit'));
        return;
      }
      if (!plan.stats.changed && !remoteView.stats.changed) {
        logApply('rejected', 'no-changes');
        panel.dispose();
        statusMessage(tr('host.status.noChanges'));
        return;
      }
      if (remoteView.stats.failedFiles > 0) {
        logApply('rejected', 'remote-plan', {
          localEdits: plan.edits.length,
          excluded: (plan.stats.excludedCalls || 0) + (remoteView.stats.excludedCalls || 0),
          skipped: (plan.stats.skippedCalls || 0) + (remoteView.stats.skippedCalls || 0),
        });
        postBusy(false);
        vscode.window.showWarningMessage(
          tr('host.warn.remotePlan', { count: remoteView.stats.failedFiles }),
        );
        return;
      }

      if (remoteView.plans.length > 0) {
        const unchanged = await verifyRemoteFiles(remoteView.plans);
        if (active !== instance) return;
        if (!unchanged) {
          logApply('rejected', 'remote-changed', {
            localEdits: plan.edits.length,
            remoteFiles: remoteView.plans.length,
          });
          postBusy(false);
          vscode.window.showWarningMessage(tr('host.warn.remoteChanged'));
          if (instance.remote.enabled) startRemoteScan();
          return;
        }
      }

      const excludedCalls = (plan.stats.excludedCalls || 0) + (remoteView.stats.excludedCalls || 0);
      const skippedCalls = (plan.stats.skippedCalls || 0) + (remoteView.stats.skippedCalls || 0);
      const applied = await commitEdits(plan.edits, remoteView.plans);
      if (!applied) {
        logApply('failed', 'apply-failed', {
          localEdits: plan.edits.length,
          remoteFiles: remoteView.plans.length,
          excluded: excludedCalls,
          skipped: skippedCalls,
        });
        postBusy(false);
        vscode.window.showErrorMessage(tr('host.error.applyFailed'));
        return;
      }
      logApply('ok', '', {
        localEdits: plan.edits.length,
        remoteFiles: remoteView.plans.length,
        excluded: excludedCalls,
        skipped: skippedCalls,
      });

      const stats = plan.stats;
      const parts = [];
      if (stats.nameChanged) parts.push(tr('host.summary.name'));
      if (stats.returnTypeChanged) parts.push(tr('host.summary.returnType'));
      if (stats.renamedParams) parts.push(tr('host.summary.paramsRenamed', { count: stats.renamedParams }));
      if (stats.retypedParams) parts.push(tr('host.summary.paramsRetyped', { count: stats.retypedParams }));
      if (stats.paramsRemoved) parts.push(tr('host.summary.paramsRemoved', { count: stats.paramsRemoved }));
      if (stats.paramsAdded) parts.push(tr('host.summary.paramsAdded', { count: stats.paramsAdded }));
      if (stats.paramOrderChanged) parts.push(tr('host.summary.paramOrder'));
      if (stats.syncedDeclarations) {
        parts.push(tr('host.summary.syncedDeclarations', { count: stats.syncedDeclarations }));
      }
      const reorderedCalls = (stats.reorderedCalls || 0) + (remoteView.stats.reorderedCalls || 0);
      if (reorderedCalls) parts.push(tr('host.summary.callsReordered', { count: reorderedCalls }));
      if (remoteView.stats.syncedDeclarations) {
        parts.push(
          tr('host.summary.remoteDeclarations', { count: remoteView.stats.syncedDeclarations }),
        );
      }
      if (remoteView.stats.syncedBindings) {
        parts.push(tr('host.summary.remoteBindings', { count: remoteView.stats.syncedBindings }));
      }
      if (remoteView.stats.filesWithEdits > 0) {
        parts.push(tr('host.summary.remoteFiles', { count: remoteView.stats.filesWithEdits }));
      }
      const summary = parts.length ? parts.join(tr('host.summary.separator')) : tr('host.summary.declaration');

      if (excludedCalls > 0 && skippedCalls > 0) {
        vscode.window.showWarningMessage(
          tr('host.warn.appliedWithExcludedAndSkipped', {
            summary,
            excluded: excludedCalls,
            skipped: skippedCalls,
          }),
        );
      } else if (excludedCalls > 0) {
        vscode.window.showWarningMessage(
          tr('host.warn.appliedWithExcluded', { summary, count: excludedCalls }),
        );
      } else if (skippedCalls > 0) {
        vscode.window.showWarningMessage(
          tr('host.warn.appliedWithSkipped', { summary, count: skippedCalls }),
        );
      } else {
        statusMessage(tr('host.status.applied', { summary }));
      }

      panel.dispose();
    } finally {
      instance.applying = false;
    }
  };

  /**
   * Ask for the alias, rebuild the extraction against a freshly analysed
   * document and commit both edits as one WorkspaceEdit.
   */
  const beginTypedefExtraction = async (rawParamId) => {
    if (active !== instance) return;
    if (!session.refresh()) {
      vscode.window.showWarningMessage(tr('host.warn.relocateFailed'));
      return;
    }

    const paramId = Number(rawParamId);
    const analysis = session.analysis;
    const placement = instance.settings.typedefPlacement;
    if (
      !Number.isInteger(paramId) ||
      paramId < 0 ||
      paramId >= analysis.model.params.length ||
      !canExtractTypedef(analysis, paramId, { placement })
    ) {
      vscode.window.showWarningMessage(tr('host.extract.notAvailable'));
      return;
    }

    const param = analysis.model.params[paramId];
    const suggested = suggestTypedefName(analysis, paramId);
    if (!suggested) {
      vscode.window.showWarningMessage(tr('host.extract.notAvailable'));
      return;
    }

    let input = suggested;
    if (instance.settings.typedefExtractPrompt !== 'never') {
      const validateInput = (value) => {
        if (typeof value !== 'string' || value.trim() === '') {
          return tr('host.extract.nameRequired');
        }
        const probe = extractTypedef(analysis, paramId, value, { placement });
        return probe.ok ? undefined : probe.errors[0]?.message || tr('host.error.noEdit');
      };

      try {
        input = await vscode.window.showInputBox({
          title: tr('host.extract.inputTitle', { name: param.name || tr('param.unnamed') }),
          prompt: tr('host.extract.prompt', {
            name: param.name || tr('param.unnamed'),
            type: param.type,
          }),
          placeHolder: suggested,
          value: suggested,
          ignoreFocusOut: true,
          validateInput,
        });
      } catch {
        return;
      }

      // Cancel keeps the panel open and changes nothing.
      if (input === undefined) return;
    }

    if (active !== instance) return;
    if (!session.refresh()) {
      vscode.window.showWarningMessage(tr('host.warn.relocateFailed'));
      return;
    }

    const current = session.analysis;
    const currentParam = current.model.params[paramId];
    if (
      !currentParam ||
      currentParam.name !== param.name ||
      !canExtractTypedef(current, paramId, { placement })
    ) {
      vscode.window.showWarningMessage(tr('host.extract.notAvailable'));
      return;
    }

    const result = extractTypedef(current, paramId, input, { placement });
    if (!result.ok) {
      vscode.window.showErrorMessage(
        result.errors[0]?.message || tr('host.error.noEdit'),
      );
      return;
    }

    postBusy(true);
    const applied = await commitEdits(result.edits);
    if (!applied) {
      postBusy(false);
      vscode.window.showErrorMessage(tr('host.error.applyFailed'));
      return;
    }

    statusMessage(tr('host.extract.applied', { name: result.typedefName }));
    panel.dispose();
  };

  instance.extractTypedef = beginTypedefExtraction;

  /**
   * Confirm before removing a parameter that is still referenced (or whose
   * references cannot be traced reliably). The webview removes it from its
   * local model only after this message comes back, so cancel is a no-op.
   */
  const beginParamDeletion = async (rawParamId) => {
    if (active !== instance) return;
    if (!session.refresh()) {
      vscode.window.showWarningMessage(tr('host.warn.relocateFailed'));
      return;
    }

    const analysis = session.analysis;
    const paramId = Number(rawParamId);
    if (
      !canDeleteParameter(
        analysis.model,
        analysis.text,
        analysis.mask,
        analysis.editable,
        paramId,
      )
    ) {
      vscode.window.showWarningMessage(tr('host.delete.notAvailable'));
      return;
    }

    const param = analysis.model.params[paramId];
    const name = param.name || tr('param.unnamed');
    const usage = findParameterUsages(analysis.text, analysis.mask, analysis.model, paramId);
    const needsConfirm = usage.count > 0 || usage.uncertain || Boolean(param.variadic);
    if (needsConfirm) {
      let message;
      if (usage.count > 0) {
        const lines = usage.lines.slice(0, 5).map((line) => `L${line}`).join(', ');
        message = tr('host.delete.usedWarning', {
          name,
          count: usage.count,
          lines: usage.lines.length > 5 ? `${lines}, …` : lines,
        });
      } else if (param.variadic) {
        message = tr('host.delete.variadicWarning', { name });
      } else {
        message = tr('host.delete.uncertainWarning', { name });
      }
      const confirm = tr('host.delete.confirm');
      let choice;
      try {
        choice = await vscode.window.showWarningMessage(message, { modal: true }, confirm);
      } catch {
        return;
      }
      if (choice !== confirm) return;
      if (active !== instance) return;
    }

    if (session.version !== document.version) {
      if (!session.refresh()) {
        vscode.window.showWarningMessage(tr('host.warn.relocateFailed'));
        return;
      }
      const current = session.analysis.model.params[paramId];
      if (!current || current.text !== param.text) {
        vscode.window.showWarningMessage(tr('host.delete.notAvailable'));
        return;
      }
    }

    void panel.webview.postMessage({ type: 'removeParam', payload: { paramId } });
  };

  instance.deleteParam = beginParamDeletion;
  instance.startRemoteScan = startRemoteScan;

  // Start the workspace scan first so the semantic confidence task settles on
  // a stable scan token; the scan's ready callback refreshes remote confidence.
  if (instance.remote.enabled) startRemoteScan();
  void startSemanticConfidence();

  // Re-evaluate the setting when `signatureRefactor.crossFileCallSites` changes
  // while the panel is open.
  instance.rescanRemoteIfNeeded = rescanRemoteIfNeeded;

  const messageSubscription = panel.webview.onDidReceiveMessage(async (message) => {
    if (!message || typeof message !== 'object') return;
    switch (message.type) {
      case 'cancel':
        panel.dispose();
        break;
      case 'preview': {
        if (active !== instance) return;
        const previousVersion = session.version;
        if (!session.refresh()) {
          void panel.webview.postMessage({
            type: 'notice',
            text: tr('host.notice.relocateFailed'),
          });
          return;
        }
        const excluded = normalizeExcluded(session.analysis, message.excluded);
        const edited = toEdited(session.analysis.model, message.edited);
        const remoteView = computeRemoteView(edited, normalizeExcludedRemote(message.excludedRemote));
        postValidation(session.plan(edited, excluded), excluded, remoteView);
        if (session.version !== previousVersion) {
          if (instance.remote.enabled) startRemoteScan();
          void startSemanticConfidence();
        }
        break;
      }
      case 'apply':
        await applyEdit(message.edited, message.excluded, message.excludedRemote);
        break;
      case 'diff': {
        if (active !== instance) return;
        const previousVersion = session.version;
        if (!session.refresh()) {
          void panel.webview.postMessage({
            type: 'notice',
            text: tr('host.notice.relocateFailed'),
          });
          return;
        }
        if (session.version !== previousVersion) {
          if (instance.remote.enabled) startRemoteScan();
          void startSemanticConfidence();
        }
        const excluded = normalizeExcluded(session.analysis, message.excluded);
        const edited = toEdited(session.analysis.model, message.edited);
        const plan = session.plan(edited, excluded);
        const remoteView = computeRemoteView(edited, normalizeExcludedRemote(message.excludedRemote));
        postValidation(plan, excluded, remoteView);
        if (!plan.ok) {
          const first = plan.errors[0];
          if (first) vscode.window.showErrorMessage(first.message);
          return;
        }
        if (!plan.stats.changed && !remoteView.stats.changed) {
          vscode.window.showInformationMessage(tr('host.diff.noChanges'));
          return;
        }
        const extras = remoteView.plans.map((entry) => ({
          label: entry.file,
          before: entry.text,
          after: entry.renderedText,
        }));
        const shown = await showSignatureDiff(
          document,
          plan,
          extras.length > 0
            ? tr('host.diff.titleMulti', {
                name: session.analysis.model.name,
                files: extras.length,
              })
            : tr('host.diff.title', { name: session.analysis.model.name }),
          { extras, activeLabel: relativeName(document) },
        );
        if (!shown) vscode.window.showWarningMessage(tr('host.diff.failed'));
        break;
      }
      case 'extractTypedef':
        await beginTypedefExtraction(message.paramId);
        break;
      case 'deleteParam':
        await beginParamDeletion(message.paramId);
        break;
      default:
        break;
    }
  });

  const disposeSubscription = panel.onDidDispose(() => {
    messageSubscription.dispose();
    disposeSubscription.dispose();
    instance.semantic.generation++;
    instance.semantic.localToken++;
    instance.semantic.localPending = null;
    if (typeof disposeRemoteController === 'function') disposeRemoteController();
    instance.applying = false;
    if (active === instance) active = null;
  });
}

/**
 * Re-read `signatureRefactor.*` and push the new values into the open panel.
 * Called from the activation-level `onDidChangeConfiguration` listener, so UI
 * font, size, language and colours update without reopening the panel.
 */
export function applyConfigurationChange() {
  if (!active) return;
  const settings = readConfig();
  const locale = resolveLocale(settings.language, appLanguage());

  const previousScan = {
    maxFiles: active.settings.scanMaxFiles,
    maxSites: active.settings.scanMaxSites,
    maxFileSizeKB: active.settings.scanMaxFileSizeKB,
    scanTimeoutMs: active.settings.scanTimeoutMs,
  };
  const previousSemantic = {
    check: active.settings.semanticCheck,
    timeoutMs: active.settings.semanticTimeoutMs,
  };
  Object.assign(active.settings, settings);
  active.locale = locale;
  active.panel.title = translate(locale, 'panel.title', {
    name: active.session.analysis.model.name,
  });

  void active.panel.webview.postMessage({
    type: 'settings',
    payload: uiPayload(locale, settings),
  });
  if (typeof active.rescanRemoteIfNeeded === 'function') active.rescanRemoteIfNeeded();
  const scanChanged =
    active.settings.scanMaxFiles !== previousScan.maxFiles ||
    active.settings.scanMaxSites !== previousScan.maxSites ||
    active.settings.scanMaxFileSizeKB !== previousScan.maxFileSizeKB ||
    active.settings.scanTimeoutMs !== previousScan.scanTimeoutMs;
  if (
    scanChanged &&
    active.remote &&
    active.remote.enabled &&
    active.remote.status === 'ready' &&
    typeof active.startRemoteScan === 'function'
  ) {
    active.startRemoteScan();
  }
  const semanticChanged =
    active.settings.semanticCheck !== previousSemantic.check ||
    active.settings.semanticTimeoutMs !== previousSemantic.timeoutMs;
  if (semanticChanged && typeof active.refreshSemanticConfidence === 'function') {
    void active.refreshSemanticConfidence({ force: true });
  }
}

/**
 * Command-palette entry for typedef extraction. It deliberately requires an
 * already-open refactor panel so the selected parameter always belongs to the
 * function the user was just looking at.
 */
export async function extractTypedefCommand() {
  const instance = active;
  if (!instance) {
    const settings = readConfig();
    const locale = resolveLocale(settings.language, appLanguage());
    vscode.window.showWarningMessage(translate(locale, 'host.extract.noPanel'));
    return;
  }

  const tr = (key, params) => translate(instance.locale, key, params);
  if (!instance.session.refresh()) {
    vscode.window.showWarningMessage(tr('host.warn.relocateFailed'));
    return;
  }

  const items = extractableParamItems(
    instance.session.analysis,
    instance.locale,
    instance.settings.typedefPlacement,
  );
  if (items.length === 0) {
    vscode.window.showWarningMessage(tr('host.extract.none'));
    return;
  }

  const picked = await vscode.window.showQuickPick(items, {
    title: tr('host.extract.quickTitle'),
    placeHolder: tr('host.extract.quickPlaceholder'),
    matchOnDescription: true,
    ignoreFocusOut: true,
  });
  if (!picked) return;
  if (active !== instance) return;
  await instance.extractTypedef(picked.index);
}
