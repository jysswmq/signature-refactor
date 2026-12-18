/**
 * Project-layer controller: scans other workspace files for calls to the edited
 * function, computes remote call-site previews and validates them at apply time.
 * Split out of panel.js; the panel wires it with createRemoteController().
 */

import * as vscode from 'vscode';
import { buildCallSitePlan } from '../core/plan.js';
import { resolveRemoteCallSiteConfidence } from './confidence.js';
import { canScanWorkspace, scanWorkspaceCallSites } from './workspace-calls.js';

/**
 * @param {Object} deps
 * @param {any} deps.panel
 * @param {any} deps.document
 * @param {any} deps.instance
 * @param {any} deps.session
 * @param {(model:any)=>any} deps.identityEditFor
 * @param {() => boolean} deps.isActive
 */
export function createRemoteController({ panel, document, instance, session, identityEditFor, isActive }) {
  const emptyRemoteStats = () => ({
    files: 0,
    filesWithEdits: 0,
    sites: 0,
    reorderedCalls: 0,
    renamedCalls: 0,
    skippedCalls: 0,
    excludedCalls: 0,
    failedFiles: 0,
    changed: false,
  });

  /**
   * Compute the per-file remote previews and the exact call-site-only edits for
   * the current `edited` payload. Pure: no document/property changes happen
   * here, so preview, diff and apply all share the same result.
   */
  const computeRemoteView = (edited, excludedMap) => {
    const remote = instance.remote;
    const model = session.analysis.model;
    const stats = emptyRemoteStats();
    if (
      !remote ||
      !remote.enabled ||
      remote.status !== 'ready' ||
      remote.files.length === 0 ||
      remote.modelName !== model.name ||
      remote.paramCount !== model.params.length
    ) {
      return { files: [], stats, plans: [] };
    }

    const groups = [];
    const plans = [];
    for (const file of remote.files) {
      const excludedIds =
        excludedMap && excludedMap.get(file.uid)
          ? Array.from(excludedMap.get(file.uid))
          : [];
      let plan;
      try {
        plan = buildCallSitePlan({
          text: file.text,
          mask: file.mask,
          info: session.analysis.info,
          model,
          edited,
          sites: file.sites,
          options: {
            applyRecursivelyToCalls: instance.settings.applyRecursivelyToCalls,
            excludedCallSites: excludedIds,
          },
        });
      } catch {
        stats.failedFiles++;
        continue;
      }
      if (!plan.ok) {
        stats.failedFiles++;
        continue;
      }

      groups.push({ uid: file.uid, file: file.file, rows: plan.previews });
      stats.sites += plan.stats.totalCalls;
      stats.reorderedCalls += plan.stats.reorderedCalls;
      stats.renamedCalls += plan.stats.renamedCalls;
      stats.skippedCalls += plan.stats.skippedCalls;
      stats.excludedCalls += plan.stats.excludedCalls;
      if (plan.edits.length > 0) {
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
          edits: plan.edits,
          renderedText: plan.renderedText,
        });
      }
    }
    stats.files = groups.length;
    return { files: groups, stats, plans };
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

  const postRemoteConfidence = () => {
    if (!isActive()) return;
    const remote = instance.remote;
    if (!remote.enabled || remote.status !== 'ready' || remote.files.length === 0) return;
    const token = ++remote.confidenceToken;
    resolveRemoteCallSiteConfidence(remote.files, document, session.analysis, {
      limit: 120,
      isCancelled: () => !isActive() || token !== remote.confidenceToken,
    })
      .then((items) => {
        if (!isActive() || token !== remote.confidenceToken) return;
        void panel.webview.postMessage({ type: 'remoteConfidence', payload: { items } });
      })
      .catch(() => {
        /* confidence is optional */
      });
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
    remote.confidenceToken++;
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
        });
      } catch {
        result = { error: 'scan' };
      }
      if (!isActive() || token !== remote.scanToken) return;
      if (result.cancelled) return;

      if (result.error) {
        remote.status = 'error';
        remote.error = result.error;
        remote.files = [];
      } else {
        remote.status = 'ready';
        remote.files = result.files;
        remote.scannedFiles = result.scannedFiles;
        remote.candidateFiles = result.candidateFiles;
        remote.totalSites = result.totalSites;
        remote.truncated = result.truncated;
        remote.modelName = session.analysis.model.name;
        remote.paramCount = session.analysis.model.params.length;
      }
      postRemoteState();
      if (remote.status === 'ready') postRemoteConfidence();
    })();
  };

  /** Wait for an in-flight scan, but never leave the panel busy forever. */
  const waitForRemoteScan = async (
    timeoutMs = instance.settings.scanTimeoutMs || 5000,
  ) => {
    const remote = instance.remote;
    if (!remote.enabled || remote.status !== 'scanning') return;
    await Promise.race([
      remote.ready,
      new Promise((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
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
    remote.files = [];
    remote.status = instance.settings.crossFileCallSites !== false ? 'unsupported' : 'off';
    postRemoteState();
  };

  return {
    computeRemoteView,
    normalizeExcludedRemote,
    postRemoteState,
    postRemoteConfidence,
    startRemoteScan,
    waitForRemoteScan,
    verifyRemoteFiles,
    rescanRemoteIfNeeded,
  };
}
