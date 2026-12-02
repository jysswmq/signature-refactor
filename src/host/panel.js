/**
 * VS Code glue: owns the webview panel, keeps a session in sync with the
 * document, and applies the plan as a single undoable workspace edit.
 */

import * as vscode from 'vscode';
import { analyzeText, computePlan, initialPreviews, relocateDeclaration, toEdited } from './session.js';
import { describeEditable, previewSignature } from '../core/plan.js';
import { buildHierarchy } from '../core/hierarchy.js';
import {
  canExtractTypedef,
  extractTypedef,
  suggestTypedefName,
} from '../core/typedef-extract.js';
import { renderHtml } from '../webview/html.js';
import { readConfig } from './config.js';
import { getStrings, resolveLocale, setLocale, translate } from '../i18n.js';

const VIEW_TYPE = 'signatureRefactor.panel';

/** @type {{panel: vscode.WebviewPanel, session: any, settings: any, locale: string}|null} */
let active = null;

function makeNonce() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let value = '';
  for (let i = 0; i < 32; i++) value += chars[Math.floor(Math.random() * chars.length)];
  return value;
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

/** Turn an analysis into the JSON payload the webview boots with. */
function buildBootState(document, analysis, settings, locale, options = {}) {
  const { model, info } = analysis;
  const editable =
    analysis.editable || describeEditable(model, document.getText(), analysis.mask);
  const identityEdit = {
    name: model.name,
    returnType: model.returnType.text,
    params: model.params.map((param) => ({ id: param.index, name: param.name, type: param.type })),
  };
  const file = relativeName(document);
  const line = analysis.lineOf(model.nameStart);
  const signature = previewSignature(model, identityEdit);

  /** @type {{key:string}[]} */
  const warnings = [];
  if (analysis.multipleDeclarations) {
    warnings.push({ key: 'host.warn.multipleDeclarations' });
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
    })),
    longPressMs: settings.longPressMs,
    maxImpactItems: settings.maxImpactItems,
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
    previews: initialPreviews(analysis, settings.maxImpactItems).slice(0, settings.maxImpactItems),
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
    analysis = analyzeText(text, offset, document.languageId);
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
      const model = relocateDeclaration(current, document.languageId, this.analysis.model);
      if (!model) return false;
      let next;
      try {
        next = analyzeText(current, model.nameStart, document.languageId);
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
    plan(edited) {
      return computePlan(this.analysis, edited, {
        applyRecursivelyToCalls: instance.settings.applyRecursivelyToCalls,
      });
    },
  };

  const instance = { panel, session, settings, locale };
  active = instance;

  const tr = (key, params) => translate(instance.locale, key, params);

  const postBusy = (value) => {
    if (active !== instance) return;
    void panel.webview.postMessage({ type: 'busy', value });
  };

  const postValidation = (plan) => {
    if (active !== instance) return;
    void panel.webview.postMessage({
      type: 'validation',
      payload: {
        errors: plan.errors,
        warnings: plan.warnings,
        previews: plan.previews.slice(0, instance.settings.maxImpactItems),
        stats: plan.stats,
        signatureBefore: plan.signatureBefore || '',
        signature: plan.signaturePreview || '',
      },
    });
  };

  /** Lightweight success feedback in the status bar, never a notification. */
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
  const commitEdits = async (edits) => {
    const workspaceEdit = new vscode.WorkspaceEdit();
    for (const edit of edits) {
      workspaceEdit.replace(
        document.uri,
        new vscode.Range(document.positionAt(edit.start), document.positionAt(edit.end)),
        edit.newText,
      );
    }
    try {
      return await vscode.workspace.applyEdit(workspaceEdit);
    } catch {
      return false;
    }
  };

  const applyEdit = async (editedPayload) => {
    if (active !== instance) return;
    postBusy(true);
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
    const edited = toEdited(session.analysis.model, editedPayload);
    const plan = session.plan(edited);

    if (!plan.ok) {
      postValidation(plan);
      postBusy(false);
      const first = plan.errors[0];
      vscode.window.showErrorMessage(first ? first.message : tr('host.error.noEdit'));
      return;
    }
    if (!plan.stats.changed) {
      panel.dispose();
      statusMessage(tr('host.status.noChanges'));
      return;
    }

    const applied = await commitEdits(plan.edits);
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
    if (stats.paramOrderChanged) parts.push(tr('host.summary.paramOrder'));
    if (stats.reorderedCalls) parts.push(tr('host.summary.callsReordered', { count: stats.reorderedCalls }));
    const summary = parts.length ? parts.join(tr('host.summary.separator')) : tr('host.summary.declaration');

    if (stats.skippedCalls > 0) {
      vscode.window.showWarningMessage(
        tr('host.warn.appliedWithSkipped', { summary, count: stats.skippedCalls }),
      );
    } else {
      statusMessage(tr('host.status.applied', { summary }));
    }

    panel.dispose();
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

  const messageSubscription = panel.webview.onDidReceiveMessage(async (message) => {
    if (!message || typeof message !== 'object') return;
    switch (message.type) {
      case 'cancel':
        panel.dispose();
        break;
      case 'preview': {
        if (active !== instance) return;
        if (!session.refresh()) {
          void panel.webview.postMessage({
            type: 'notice',
            text: tr('host.notice.relocateFailed'),
          });
          return;
        }
        postValidation(session.plan(toEdited(session.analysis.model, message.edited)));
        break;
      }
      case 'apply':
        await applyEdit(message.edited);
        break;
      case 'extractTypedef':
        await beginTypedefExtraction(message.paramId);
        break;
      default:
        break;
    }
  });

  const disposeSubscription = panel.onDidDispose(() => {
    messageSubscription.dispose();
    disposeSubscription.dispose();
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

  Object.assign(active.settings, settings);
  active.locale = locale;
  active.panel.title = translate(locale, 'panel.title', {
    name: active.session.analysis.model.name,
  });

  void active.panel.webview.postMessage({
    type: 'settings',
    payload: uiPayload(locale, settings),
  });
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
