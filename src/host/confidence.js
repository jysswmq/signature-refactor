/**
 * Best-effort call-site confidence.
 *
 * A call site matched only by name + argument count is a heuristic: another
 * function with the same name (an overload, a member on a different type, a
 * macro) can look identical. When a language server is available we ask it for
 * the definition at each call and compare the result with the declaration the
 * panel is editing:
 *
 *   semantic    the language server resolved the site to this declaration
 *   mismatch    it resolved to a *different* declaration in this file
 *   unverified  no usable definition was returned (or no provider exists)
 *
 * The result is advisory only. It never changes selection by itself; excluding
 * false positives stays an explicit user decision.
 */

import * as vscode from 'vscode';
import { DEFAULT_CONCURRENCY, mapLimit } from './task-pool.js';

function normalizeLocation(item) {
  if (!item || typeof item !== 'object') return null;
  if (item.targetUri && item.targetRange) {
    return {
      uri: item.targetUri,
      range: item.targetSelectionRange || item.targetRange,
    };
  }
  if (item.uri && item.range) return { uri: item.uri, range: item.range };
  return null;
}

function normalizeLocations(result) {
  const items = Array.isArray(result) ? result : result ? [result] : [];
  const out = [];
  for (const item of items) {
    const location = normalizeLocation(item);
    if (location) out.push(location);
  }
  return out;
}

function uriPath(uri) {
  if (!uri) return '';
  if (typeof uri.fsPath === 'string' && uri.fsPath) return uri.fsPath;
  if (typeof uri.path === 'string' && uri.path) return uri.path;
  try {
    return typeof uri.toString === 'function' ? uri.toString() : '';
  } catch {
    return '';
  }
}

function sameDocumentUri(uri, document) {
  if (!uri || !document || !document.uri) return false;
  if (uri.scheme && document.uri.scheme && uri.scheme !== document.uri.scheme) return false;
  const left = uriPath(uri).replace(/\\/g, '/').toLowerCase();
  const right = uriPath(document.uri).replace(/\\/g, '/').toLowerCase();
  return left !== '' && left === right;
}

function rangeOverlapsName(range, document, analysis) {
  if (!range || !range.start || !range.end) return false;
  if (typeof document.offsetAt !== 'function') return false;
  const model = analysis.model;
  if (!Number.isInteger(model.nameStart) || !Number.isInteger(model.nameEnd)) return false;
  const start = document.offsetAt(range.start);
  const end = document.offsetAt(range.end);
  return start < model.nameEnd && end > model.nameStart;
}

/**
 * Resolve call-site confidence with a small bounded pool, so a slow language
 * server never sees hundreds of simultaneous definition requests.
 *
 * @param {import('vscode').TextDocument} document
 * @param {ReturnType<typeof import('./session.js').analyzeText>} analysis
 * @param {{limit?:number, concurrency?:number, isCancelled?:() => boolean}} [options]
 *   only inspect the first `limit` sites; optional worker cap and cancellation
 * @returns {Promise<{id:number, level:'semantic'|'mismatch'|'unverified'}[]>}
 */
export async function resolveCallSiteConfidence(document, analysis, options = {}) {
  const sites = Array.isArray(analysis?.sites) ? analysis.sites : [];
  if (sites.length === 0) return [];

  // `limit` of 0 / Infinity / non-numeric means "all sites" (limitOf semantics).
  const requestedLimit = Number(options.limit);
  const limit =
    Number.isFinite(requestedLimit) && requestedLimit > 0
      ? Math.min(Math.floor(requestedLimit), sites.length)
      : sites.length;
  const targets = sites.slice(0, limit);
  if (targets.length === 0) return [];

  const execute = vscode.commands && vscode.commands.executeCommand;
  if (typeof execute !== 'function') {
    return targets.map((site) => ({ id: site.index, level: 'unverified' }));
  }

  const { results } = await mapLimit(
    targets,
    options.concurrency === undefined ? DEFAULT_CONCURRENCY : options.concurrency,
    async (site) => {
      try {
        const found = await execute(
          'vscode.executeDefinitionProvider',
          document.uri,
          document.positionAt(site.nameStart),
        );
        const locations = normalizeLocations(found);
        if (locations.length === 0) return { id: site.index, level: 'unverified' };

        const inDocument = locations.filter((location) => sameDocumentUri(location.uri, document));
        if (inDocument.length === 0) {
          // A definition in another file may well be the same function (for
          // example a header declaration), but it cannot confirm *this* file's
          // declaration, so it stays heuristic.
          return { id: site.index, level: 'unverified' };
        }
        const matches = inDocument.some((location) =>
          rangeOverlapsName(location.range, document, analysis),
        );
        return { id: site.index, level: matches ? 'semantic' : 'mismatch' };
      } catch {
        return { id: site.index, level: 'unverified' };
      }
    },
    options.isCancelled,
  );
  return /** @type {any} */ (targets.map((site, index) => results[index] || { id: site.index, level: 'unverified' }));
}

/**
 * Confidence for call sites in *other* files of the project.
 *
 * The same three levels apply, with the active declaration as the reference:
 *
 *   semantic    a location returned for this call lands on the edited
 *               declaration in the active document
 *   mismatch    it resolves inside the remote file itself (a same-named local
 *               function), which means the call probably is not ours
 *   unverified  no usable definition, or only a header/forward declaration
 *
 * The result only decorates rows; it never excludes a site automatically.
 *
 * @param {{uid:string, uri:any, document:any, sites:any[]}[]} files
 * @param {any} activeDocument
 * @param {any} activeAnalysis
 * @param {{limit?:number, concurrency?:number, isCancelled?:() => boolean}} [options]
 * @returns {Promise<{file:string, id:number, level:'semantic'|'mismatch'|'unverified'}[]>}
 */
export async function resolveRemoteCallSiteConfidence(
  files,
  activeDocument,
  activeAnalysis,
  options = {},
) {
  const remoteFiles = Array.isArray(files) ? files : [];
  if (remoteFiles.length === 0) return [];

  const total = remoteFiles.reduce(
    (count, file) => count + (Array.isArray(file.sites) ? file.sites.length : 0),
    0,
  );
  const requestedLimit = Number(options.limit);
  const limit =
    Number.isFinite(requestedLimit) && requestedLimit > 0
      ? Math.min(Math.floor(requestedLimit), total)
      : total;
  if (limit === 0) return [];

  const targets = [];
  for (const file of remoteFiles) {
    for (const site of Array.isArray(file.sites) ? file.sites : []) {
      if (targets.length >= limit) break;
      targets.push({ file, site });
    }
    if (targets.length >= limit) break;
  }
  if (targets.length === 0) return [];

  const execute = vscode.commands && vscode.commands.executeCommand;
  if (typeof execute !== 'function') {
    return targets.map(({ file, site }) => ({
      file: file.uid,
      id: site.index,
      level: /** @type {'unverified'} */ ('unverified'),
    }));
  }

  const { results } = await mapLimit(
    targets,
    options.concurrency === undefined ? DEFAULT_CONCURRENCY : options.concurrency,
    async ({ file, site }) => {
      const base = { file: file.uid, id: site.index };
      try {
        const document = file.document;
        if (!document || typeof document.positionAt !== 'function') {
          return { ...base, level: 'unverified' };
        }
        const found = await execute(
          'vscode.executeDefinitionProvider',
          file.uri,
          document.positionAt(site.nameStart),
        );
        const locations = normalizeLocations(found);
        if (locations.length === 0) return { ...base, level: 'unverified' };

        const isActive = locations.some(
          (location) =>
            sameDocumentUri(location.uri, activeDocument) &&
            rangeOverlapsName(location.range, activeDocument, activeAnalysis),
        );
        if (isActive) return { ...base, level: 'semantic' };

        const inRemote = locations.some((location) => sameDocumentUri(location.uri, document));
        return { ...base, level: inRemote ? 'mismatch' : 'unverified' };
      } catch {
        return { ...base, level: 'unverified' };
      }
    },
    options.isCancelled,
  );
  return /** @type {any} */ (targets.map(
    ({ file, site }, index) =>
      results[index] || {
        file: file.uid,
        id: site.index,
        level: /** @type {'unverified'} */ ('unverified'),
      },
  ));
}
