/**
 * Project-layer controller: scans other workspace files for calls to the edited
 * function, computes remote call-site previews and validates them at apply time.
 * Split out of panel.js; the panel wires it with createRemoteController().
 */

import * as vscode from 'vscode';
import {
  adaptedEditedForDeclaration,
  buildCallSitePlan,
  buildPlan,
  declarationsHaveSameSignature,
  previewSignature,
} from '../core/plan.js';
import { planModuleBindings } from '../core/modules.js';
import { langInfo } from '../core/lang.js';
import { applyEdits, assertDisjoint, lineAt, lineStarts } from '../core/text.js';
import { t as m } from '../i18n.js';
import { logLine } from './log.js';
import { canScanWorkspace, scanWorkspaceCallSites } from './workspace-calls.js';

/**
 * @param {Object} deps
 * @param {any} deps.panel
 * @param {any} deps.document
 * @param {any} deps.instance
 * @param {any} deps.session
 * @param {(model:any)=>any} deps.identityEditFor
 * @param {() => boolean} deps.isActive
 * @param {() => void} [deps.onRemoteReady]
 */
export function createRemoteController({
  panel,
  document,
  instance,
  session,
  identityEditFor,
  isActive,
  onRemoteReady,
}) {
  const emptyRemoteStats = () => ({
    files: 0,
    filesWithEdits: 0,
    sites: 0,
    reorderedCalls: 0,
    renamedCalls: 0,
    skippedCalls: 0,
    excludedCalls: 0,
    syncedDeclarations: 0,
    syncedBindings: 0,
    failedFiles: 0,
    changed: false,
  });

  /** @param {string} value */
  const squish = (value) => String(value || '').replace(/\s+/g, ' ').trim();

  /**
   * Compute the per-file remote previews and the exact edits for the current
   * `edited` payload. Pure: no document/property changes happen here, so
   * preview, diff and apply all share the same result.
   */
  const computeRemoteView = (edited, excludedMap) => {
    const remote = instance.remote;
    const model = session.analysis.model;
    const info = session.analysis.info;
    const stats = emptyRemoteStats();
    /** @type {{message:string}[]} */
    const errors = [];
    if (
      !remote ||
      !remote.enabled ||
      remote.status !== 'ready' ||
      remote.files.length === 0 ||
      remote.modelName !== model.name ||
      remote.paramCount !== model.params.length
    ) {
      return { files: [], stats, plans: [], errors };
    }

    const activeUid = document.uri.toString();
    let bindingPlan = null;
    if (info.family === 'ts' && remote.activeModule && typeof planModuleBindings === 'function') {
      const filesMap = new Map();
      const activeText = typeof session.analysis.text === 'string' ? session.analysis.text : '';
      filesMap.set(activeUid, {
        uid: activeUid,
        text: activeText,
        mask: session.analysis.mask,
        module: remote.activeModule,
        sites: session.analysis.sites || [],
        info,
      });
      if (remote.moduleMeta && typeof remote.moduleMeta.values === 'function') {
        for (const meta of remote.moduleMeta.values()) {
          if (!meta || !meta.module) continue;
          if (!filesMap.has(meta.uid)) {
            filesMap.set(meta.uid, {
              uid: meta.uid,
              path: meta.path,
              module: meta.module,
            });
          }
        }
      }
      for (const file of remote.files) {
        const previous = filesMap.get(file.uid) || {};
        filesMap.set(file.uid, {
          ...previous,
          uid: file.uid,
          text: file.text,
          mask: file.mask,
          module: file.module || previous.module || null,
          sites: file.sites || [],
          info,
        });
      }
      try {
        bindingPlan = planModuleBindings({
          activeUid,
          oldName: model.name,
          newName: edited.name,
          activeModule: remote.activeModule,
          files: filesMap,
          excludedByFile: excludedMap instanceof Map ? excludedMap : new Map(),
        });
      } catch {
        bindingPlan = null;
      }
    }

    const groups = [];
    const plans = [];

    const pushPlanErrors = (fileName, list, fallback) => {
      let count = 0;
      for (const error of Array.isArray(list) ? list : []) {
        if (!error || !error.message) continue;
        errors.push({ message: `${fileName}: ${error.message}` });
        count++;
      }
      if (count === 0) {
        errors.push({
          message: `${fileName}: ${fallback || m('core.pairing.planFailed')}`,
        });
      }
    };

    for (const file of remote.files) {
      const excludedIds =
        excludedMap && excludedMap.get(file.uid)
          ? Array.from(excludedMap.get(file.uid))
          : [];
      const sites = Array.isArray(file.sites) ? file.sites : [];
      const bindingResult =
        bindingPlan && bindingPlan.byFile ? bindingPlan.byFile.get(file.uid) || null : null;

      if (bindingResult && bindingResult.conflict) {
        stats.failedFiles++;
        errors.push({ message: `${file.file}: ${m('core.pairing.conflict')}` });
        continue;
      }

      const syncRows = [];
      /** @type {any[]} */
      let callRows = [];
      /** @type {any[]} */
      let fileEdits = [];
      let renderedText = file.text;
      let callPlan = null;
      let declPlan = null;

      /* ----- C/C++ paired declaration sync ------------------------- */
      const declarations = Array.isArray(file.declarations) ? file.declarations : [];
      const sameDeclarations =
        file.paired === true
          ? declarations.filter(
              (decl) => decl && decl.name === model.name && declarationsHaveSameSignature(model, decl),
            )
          : [];
      const differentDeclarations =
        file.paired === true
          ? declarations.filter(
              (decl) => decl && decl.name === model.name && !declarationsHaveSameSignature(model, decl),
            )
          : [];

      if (sameDeclarations.length > 0) {
        const fileInfo = langInfo(file.languageId);
        const planInfo = fileInfo && fileInfo.family === info.family ? fileInfo : info;
        const primary = sameDeclarations[0];
        const adapted = adaptedEditedForDeclaration(model, primary, edited);
        try {
          declPlan = buildPlan({
            text: file.text,
            mask: file.mask,
            info: planInfo,
            model: primary,
            edited: adapted,
            sites,
            declarations,
            langId: planInfo.id,
            options: {
              applyRecursivelyToCalls: instance.settings.applyRecursivelyToCalls,
              excludedCallSites: excludedIds,
              renameOccurrences: false,
            },
          });
        } catch {
          declPlan = null;
        }
        if (!declPlan || !declPlan.ok) {
          stats.failedFiles++;
          pushPlanErrors(file.file, declPlan ? declPlan.errors : [], m('core.pairing.planFailed'));
          const starts = lineStarts(file.text);
          for (const decl of sameDeclarations) {
            const declEdited = identityEditFor(decl);
            const before = squish(previewSignature(decl, declEdited));
            syncRows.push({
              kind: 'declaration',
              line: lineAt(starts, decl.nameStart) + 1,
              status: 'skipped',
              before,
              after: before,
              detail: m('core.pairing.planFailed'),
            });
          }
          syncRows.sort((a, b) => a.line - b.line);
          if (syncRows.length > 0) {
            groups.push({ uid: file.uid, file: file.file, rows: [], sync: syncRows });
          }
          continue;
        }
        const starts = lineStarts(file.text);
        for (const decl of sameDeclarations) {
          const declEdited = adaptedEditedForDeclaration(model, decl, edited);
          const before = squish(previewSignature(decl, identityEditFor(decl)));
          const after = squish(previewSignature(decl, declEdited));
          syncRows.push({
            kind: 'declaration',
            line: lineAt(starts, decl.nameStart) + 1,
            status: before === after ? 'unchanged' : 'changed',
            before,
            after,
            detail: '',
          });
        }
        for (const decl of differentDeclarations) {
          const before = squish(previewSignature(decl, identityEditFor(decl)));
          syncRows.push({
            kind: 'declaration',
            line: lineAt(starts, decl.nameStart) + 1,
            status: 'skipped',
            before,
            after: before,
            detail: m('core.pairing.signatureMismatch'),
          });
        }
        syncRows.sort((a, b) => a.line - b.line);
        callRows = declPlan.previews;
        fileEdits = declPlan.edits;
        renderedText = declPlan.renderedText;
        stats.sites += declPlan.stats.totalCalls;
        stats.reorderedCalls += declPlan.stats.reorderedCalls;
        stats.renamedCalls += declPlan.stats.renamedCalls;
        stats.skippedCalls += declPlan.stats.skippedCalls;
        stats.excludedCalls += declPlan.stats.excludedCalls;
      } else if (file.paired === true && differentDeclarations.length > 0) {
        // A paired declaration with a different signature is an overload or a
        // divergent definition: leave the file completely untouched.
        const starts = lineStarts(file.text);
        for (const decl of differentDeclarations) {
          const before = squish(previewSignature(decl, identityEditFor(decl)));
          syncRows.push({
            kind: 'declaration',
            line: lineAt(starts, decl.nameStart) + 1,
            status: 'skipped',
            before,
            after: before,
            detail: m('core.pairing.signatureMismatch'),
          });
        }
        syncRows.sort((a, b) => a.line - b.line);
      }

      /* ----- TS/JS import/export bindings + call sites -------------- */
      if (!declPlan && syncRows.length === 0) {
        if (bindingResult) {
          for (const row of bindingResult.rows || []) syncRows.push(row);
          stats.syncedBindings += bindingResult.changed || 0;
        }
        if (sites.length > 0) {
          const callEdited =
            bindingResult && bindingResult.localName
              ? { ...edited, name: bindingResult.localName }
              : edited;
          try {
            callPlan = buildCallSitePlan({
              text: file.text,
              mask: file.mask,
              info,
              model,
              edited: callEdited,
              sites,
              options: {
                applyRecursivelyToCalls: instance.settings.applyRecursivelyToCalls,
                excludedCallSites: excludedIds,
              },
            });
          } catch {
            callPlan = null;
          }
          if (!callPlan || !callPlan.ok) {
            stats.failedFiles++;
            pushPlanErrors(file.file, callPlan ? callPlan.errors : [], m('core.pairing.planFailed'));
            continue;
          }
          callRows = callPlan.previews;
          stats.sites += callPlan.stats.totalCalls;
          stats.reorderedCalls += callPlan.stats.reorderedCalls;
          stats.renamedCalls += callPlan.stats.renamedCalls;
          stats.skippedCalls += callPlan.stats.skippedCalls;
          stats.excludedCalls += callPlan.stats.excludedCalls;
        }
        const bindingEdits = bindingResult ? bindingResult.edits || [] : [];
        const merged = [...(callPlan ? callPlan.edits : []), ...bindingEdits];
        if (merged.length > 0) {
          try {
            assertDisjoint(merged);
            fileEdits = merged;
            renderedText = applyEdits(file.text, merged);
          } catch {
            stats.failedFiles++;
            errors.push({ message: `${file.file}: ${m('core.pairing.overlap')}` });
            continue;
          }
        } else if (callPlan) {
          fileEdits = [];
          renderedText = file.text;
        }
      }

      if (sameDeclarations.length > 0) {
        stats.syncedDeclarations += syncRows.filter(
          (row) => row.kind === 'declaration' && row.status === 'changed',
        ).length;
      }

      if (callRows.length === 0 && syncRows.length === 0 && fileEdits.length === 0) {
        continue;
      }
      const group = { uid: file.uid, file: file.file, rows: callRows };
      if (syncRows.length > 0) group.sync = syncRows;
      groups.push(group);

      if (fileEdits.length > 0) {
        stats.filesWithEdits++;
        stats.changed = true;
        plans.push({
          uid: file.uid,
          file: file.file,
          uri: file.uri,
          document: file.document,
          version: file.version,
          stat: file.stat,
          text: file.text,
          edits: fileEdits,
          renderedText,
        });
      }
    }
    stats.files = groups.length;
    return { files: groups, stats, plans, errors };
  };

  /** Drop malformed/stale `{file, id}` exclusions coming from the webview. */
  const normalizeExcludedRemote = (raw) => {
    /** @type {Map<string, Set<number>>} */
    const map = new Map();
    if (!Array.isArray(raw) || !Array.isArray(instance.remote.files)) return map;
    const known = new Map(instance.remote.files.map((file) => [file.uid, file]));
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object') continue;
      const uid = typeof entry.file === 'string' ? entry.file : '';
      const id = Number(entry.id);
      const file = known.get(uid);
      if (!file || !Number.isInteger(id) || id < 0 || id >= file.sites.length) continue;
      if (!map.has(uid)) map.set(uid, new Set());
      map.get(uid).add(id);
    }
    return map;
  };

  const postRemoteState = () => {
    if (!isActive()) return;
    const remote = instance.remote;
    const view =
      remote.status === 'ready'
        ? computeRemoteView(identityEditFor(session.analysis.model), new Map())
        : { files: [], stats: emptyRemoteStats() };
    void panel.webview.postMessage({
      type: 'remote',
      payload: {
        status: remote.status,
        files: view.files,
        stats: view.stats,
        scannedFiles: remote.scannedFiles,
        candidateFiles: remote.candidateFiles,
        totalSites: remote.totalSites,
        truncated: remote.truncated,
        error: remote.error,
      },
    });
  };

  /** @type {any} */
  let scanStatusItem = null;

  const disposeScanStatus = () => {
    const item = scanStatusItem;
    scanStatusItem = null;
    if (!item) return;
    try {
      if (typeof item.hide === 'function') item.hide();
    } catch {
      /* status bar item may already be gone */
    }
    try {
      if (typeof item.dispose === 'function') item.dispose();
    } catch {
      /* best-effort cleanup */
    }
  };

  const showScanStatus = () => {
    disposeScanStatus();
    if (!isActive()) return;
    if (
      !vscode.window ||
      typeof vscode.window.createStatusBarItem !== 'function' ||
      !vscode.StatusBarAlignment
    ) {
      return;
    }
    try {
      const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
      if (!item) return;
      item.text = `$(sync~spin) ${m('host.statusBar.scanning')}`;
      item.tooltip = m('host.statusBar.scanningTooltip');
      if (typeof item.show === 'function') item.show();
      scanStatusItem = item;
    } catch {
      scanStatusItem = null;
    }
  };

  const updateScanStatus = (progress) => {
    if (!scanStatusItem) return;
    const done = Math.max(0, Number(progress && progress.done) || 0);
    const total = Math.max(0, Number(progress && progress.total) || 0);
    scanStatusItem.text = `$(sync~spin) Signature Refactor: ${done}/${total}`;
    scanStatusItem.tooltip = m('host.statusBar.scanningTooltip');
  };

  const scanStatusLabel = (result) => {
    const entries = Array.isArray(result && result.files) ? result.files.length : 0;
    if (result && result.error) return 'error';
    if (entries === 0) return 'empty';
    return 'ready';
  };

  /**
   * Scan the workspace asynchronously. The panel is usable immediately; remote
   * rows arrive later through a `remote` message. Any older scan is cancelled
   * by bumping the token.
   */
  const startRemoteScan = () => {
    const remote = instance.remote;
    if (!remote.enabled) return;
    const token = ++remote.scanToken;
    remote.status = 'scanning';
    remote.files = [];
    remote.moduleMeta = new Map();
    remote.activeModule = null;
    remote.confidenceToken++;
    disposeScanStatus();
    showScanStatus();
    const startedAt = Date.now();
    logLine(
      `[scan] start files=${instance.settings.scanMaxFiles} maxSites=${instance.settings.scanMaxSites}`,
    );
    postRemoteState();

    remote.ready = (async () => {
      let result;
      try {
        result = await scanWorkspaceCallSites({
          document,
          analysis: session.analysis,
          isCancelled: () => !isActive() || token !== remote.scanToken,
          maxFiles: instance.settings.scanMaxFiles,
          maxSites: instance.settings.scanMaxSites,
          maxChars: instance.settings.scanMaxFileSizeKB * 1024,
          onProgress: (progress) => {
            if (!isActive() || token !== remote.scanToken) return;
            updateScanStatus(progress);
          },
        });
      } catch {
        result = { error: 'scan' };
      }
      if (!isActive() || token !== remote.scanToken) return;
      if (result.cancelled) {
        disposeScanStatus();
        logLine(
          `[scan] done ms=${Date.now() - startedAt} candidates=0 scanned=0 entries=0 sites=0 truncated=false status=cancelled`,
        );
        return;
      }
      disposeScanStatus();

      if (result.error) {
        remote.status = 'error';
        remote.error = result.error;
        remote.files = [];
        remote.moduleMeta = new Map();
        remote.activeModule = null;
      } else {
        remote.status = 'ready';
        remote.files = result.files;
        remote.scannedFiles = result.scannedFiles;
        remote.candidateFiles = result.candidateFiles;
        remote.totalSites = result.totalSites;
        remote.truncated = result.truncated;
        remote.moduleMeta = result.moduleMeta || new Map();
        remote.activeModule = result.activeModule || null;
        remote.modelName = session.analysis.model.name;
        remote.paramCount = session.analysis.model.params.length;
      }
      logLine(
        `[scan] done ms=${Date.now() - startedAt} candidates=${result.candidateFiles || 0} scanned=${result.scannedFiles || 0} entries=${
          Array.isArray(result.files) ? result.files.length : 0
        } sites=${result.totalSites || 0} truncated=${Boolean(result.truncated)} status=${scanStatusLabel(result)}${
          result.error ? ` error=${result.error}` : ''
        }`,
      );
      postRemoteState();
      // Ready: refresh remote confidence. Error: the key still changed, so a
      // fresh semantic task keeps local labels available for the failed scan.
      if (remote.status === 'ready' || remote.status === 'error') {
        if (typeof onRemoteReady === 'function') {
          try {
            onRemoteReady();
          } catch {
            /* confidence refresh is best-effort */
          }
        }
      }
    })();
  };

  /** Wait for an in-flight scan, but never leave the panel busy forever. */
  const waitForRemoteScan = async (
    timeoutMs = instance.settings.scanTimeoutMs || 5000,
  ) => {
    const remote = instance.remote;
    if (!remote.enabled || remote.status !== 'scanning') return;
    let timer = null;
    try {
      await Promise.race([
        remote.ready,
        new Promise((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  };

  /**
   * Refuse to apply against remote files that changed after the scan. Version
   * catches unsaved editor changes; stat catches on-disk changes for files we
   * opened only for reading.
   */
  const verifyRemoteFiles = async (plans) => {
    for (const plan of plans) {
      let current;
      try {
        current = await vscode.workspace.openTextDocument(plan.uri);
      } catch {
        return false;
      }
      if (!current) return false;
      if (current.version !== plan.version || current.getText() !== plan.text) return false;
      if (plan.stat && vscode.workspace.fs && typeof vscode.workspace.fs.stat === 'function') {
        try {
          const stat = await vscode.workspace.fs.stat(plan.uri);
          if (
            stat &&
            (Number(stat.mtime) !== plan.stat.mtime || Number(stat.size) !== plan.stat.size)
          ) {
            return false;
          }
        } catch {
          /* stat is best-effort */
        }
      }
      plan.document = current;
    }
    return true;
  };

  /** Lightweight success feedback in the status bar, never a notification. */

  const rescanRemoteIfNeeded = () => {
    const remote = instance.remote;
    const want = instance.settings.crossFileCallSites !== false && canScanWorkspace(document);
    if (want) {
      if (!remote.enabled || remote.status === 'error') {
        remote.enabled = true;
        startRemoteScan();
      }
      return;
    }
    remote.enabled = false;
    remote.scanToken++;
    remote.confidenceToken++;
    disposeScanStatus();
    remote.files = [];
    remote.moduleMeta = new Map();
    remote.activeModule = null;
    remote.status = instance.settings.crossFileCallSites !== false ? 'unsupported' : 'off';
    postRemoteState();
  };

  /** Panel disposal: cancel in-flight work and remove the status bar item. */
  const dispose = () => {
    const remote = instance.remote;
    if (!remote) return;
    remote.scanToken++;
    remote.confidenceToken++;
    disposeScanStatus();
  };

  return {
    computeRemoteView,
    normalizeExcludedRemote,
    postRemoteState,
    startRemoteScan,
    waitForRemoteScan,
    verifyRemoteFiles,
    rescanRemoteIfNeeded,
    dispose,
  };
}
