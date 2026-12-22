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
  describeEditable,
  findLinkedDeclarations,
  previewSignature,
} from '../core/plan.js';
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
import { resolveCallSiteConfidence } from './confidence.js';
import { showSignatureDiff } from './diff.js';
import { canScanWorkspace } from './workspace-calls.js';
import { createRemoteController } from './remote.js';
import { getStrings, resolveLocale, setLocale, translate } from '../i18n.js';

const VIEW_TYPE = 'signatureRefactor.panel';

/**
 * @typedef {Object} ActivePanel
 * @property {vscode.WebviewPanel} panel
 * @property {any} session
 * @property {any} settings
 * @property {string} locale
 * @property {boolean} [applying]
 * @property {any} [remote]
 * @property {() => void} [refreshConfidence]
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
 * @param {{focusStructure?: boolean}} [options]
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
  const offset = document.offsetAt(editor.selection.active);
  const text = document.getText();

  let analysis;
  try {
    analysis = analyzeText(text, offset, document.languageId, maskForDocument(document, text));
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    vscode.window.showErrorMessage(translate(locale, 'host.error.parse', { message }));
    return;
  }

  if (!analysis.ok) {
    vscode.window.showWarningMessage(analysis.message);
    return;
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

  /**
   * Ask the language server which declaration each visible call site resolves
   * to. This is deliberately fire-and-forget: no provider means every row stays
   * `unverified`, and the panel remains fully usable.
   */
  const postConfidence = () => {
    if (active !== instance) return;
    const token = ++instance.confidenceToken;
    const analysis = session.analysis;
    resolveCallSiteConfidence(document, analysis, {
      limit: limitOf(instance.settings.maxImpactItems),
      isCancelled: () => active !== instance || token !== instance.confidenceToken,
    })
      .then((items) => {
        if (active !== instance || token !== instance.confidenceToken) return;
        void panel.webview.postMessage({ type: 'confidence', payload: { items } });
      })
      .catch(() => {
        /* confidence is optional */
      });
  };
  instance.refreshConfidence = postConfidence;

  /* ----- project layer: calls in other workspace files -------------- */

  const remoteController = createRemoteController({
    panel,
    document,
    instance,
    session,
    identityEditFor,
    isActive: () => active === instance,
  });
  const {
    computeRemoteView,
    normalizeExcludedRemote,
    startRemoteScan,
    waitForRemoteScan,
    verifyRemoteFiles,
    rescanRemoteIfNeeded,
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
    try {
      // A project-layer apply must include the scanned remote calls. Waiting a
      // few seconds is better than silently applying the declaration alone.
      await waitForRemoteScan();
      if (active !== instance) return;
      if (instance.remote.enabled && instance.remote.status === 'scanning') {
        postBusy(false);
        vscode.window.showWarningMessage(tr('host.warn.remoteScanIncomplete'));
        return;
      }
      // A failed scan is not the same as "no other files": refuse the whole
      // apply instead of silently touching only the active declaration.
      if (instance.remote.enabled && instance.remote.status === 'error') {
        postBusy(false);
        vscode.window.showWarningMessage(tr('host.warn.remoteScanFailed'));
        return;
      }

      if (!session.refresh()) {
        postBusy(false);
        vscode.window.showWarningMessage(tr('host.warn.relocateFailed'));
        return;
      }
      if (session.analysis.editable && session.analysis.editable.structureOnly) {
        postBusy(false);
        vscode.window.showErrorMessage(tr('core.plan.structuredReadOnly'));
        return;
      }
      const excluded = normalizeExcluded(session.analysis, rawExcluded);
      const edited = toEdited(session.analysis.model, editedPayload);
      const plan = session.plan(edited, excluded);
      const remoteExcluded = normalizeExcludedRemote(rawExcludedRemote);
      const remoteView = computeRemoteView(edited, remoteExcluded);

      if (!plan.ok) {
        postValidation(plan, excluded, remoteView);
        postBusy(false);
        const first = plan.errors[0];
        vscode.window.showErrorMessage(first ? first.message : tr('host.error.noEdit'));
        return;
      }
      if (!plan.stats.changed && !remoteView.stats.changed) {
        panel.dispose();
        statusMessage(tr('host.status.noChanges'));
        return;
      }
      if (remoteView.stats.failedFiles > 0) {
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
          postBusy(false);
          vscode.window.showWarningMessage(tr('host.warn.remoteChanged'));
          if (instance.remote.enabled) startRemoteScan();
          return;
        }
      }

      const applied = await commitEdits(plan.edits, remoteView.plans);
      if (!applied) {
        postBusy(false);
        vscode.window.showErrorMessage(tr('host.error.applyFailed'));
        return;
      }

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

      const excludedCalls = (stats.excludedCalls || 0) + (remoteView.stats.excludedCalls || 0);
      const skippedCalls = (stats.skippedCalls || 0) + (remoteView.stats.skippedCalls || 0);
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

  // Start resolving call-site definitions as soon as the panel opens; the
  // result only decorates the impact list. The workspace scan runs in parallel.
  void postConfidence();
  if (instance.remote.enabled) startRemoteScan();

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
          postConfidence();
          if (instance.remote.enabled) startRemoteScan();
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
          postConfidence();
          if (instance.remote.enabled) startRemoteScan();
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

  const previousMaxImpactItems = active.settings.maxImpactItems;
  const previousScan = {
    maxFiles: active.settings.scanMaxFiles,
    maxSites: active.settings.scanMaxSites,
    maxFileSizeKB: active.settings.scanMaxFileSizeKB,
    scanTimeoutMs: active.settings.scanTimeoutMs,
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
  if (
    active.settings.maxImpactItems !== previousMaxImpactItems &&
    typeof active.refreshConfidence === 'function'
  ) {
    active.refreshConfidence();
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
