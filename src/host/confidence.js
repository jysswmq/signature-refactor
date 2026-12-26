/**
 * Best-effort call-site confidence.
 *
 * A call site matched only by name + argument count is a heuristic: another
 * function with the same name (an overload, a member on a different type, a
 * macro) can look identical. When a language server is available we ask it for
 * the definition at each call and compare the result with the declaration the
 * panel is editing:
 *
 *   semantic    the language server resolved the site to this declaration (or
 *               to a same-signature declaration that is synchronized with it)
 *   mismatch    it resolved to a *different* declaration in the same file
 *   unverified  no usable definition was returned (or no provider exists)
 *
 * Requests are bounded by a small worker pool, a module-wide four-slot gate
 * (at most four definition requests hold or wait for a slot at a time across
 * overlapping resolvers/generations), a per-request timeout and a
 * consecutive-timeout circuit breaker so a stalled language server can never
 * block the panel or an apply for long. A timed-out underlying
 * `executeDefinitionProvider` call cannot be cancelled and may linger briefly
 * after its slot is released; the circuit breaker stops further work after
 * consecutive timeouts. Waiting for a gate slot counts toward the request
 * timeout and respects cancellation. The result stays advisory unless the
 * user selects the `filter` semantic-check mode; the host then enforces the
 * same rule again at apply time.
 */

import * as vscode from 'vscode';
import { DEFAULT_CONCURRENCY, mapLimit } from './task-pool.js';

export const DEFAULT_SEMANTIC_TIMEOUT_MS = 1500;
/** Consecutive provider timeouts after which no more requests are sent. */
export const SEMANTIC_TIMEOUT_ABORT_THRESHOLD = 8;
/**
 * Global cap on definition requests that hold or wait for a slot across all
 * pools. Timed-out underlying provider calls cannot be cancelled and may
 * linger briefly after releasing their slot.
 */
export const GLOBAL_DEFINITION_CONCURRENCY = DEFAULT_CONCURRENCY;

const TIMED_OUT = Symbol('semantic-timeout');

/* ----- shared definition-request gate (module level, max 4 slots) ----- */

let activeDefinitionSlots = 0;
/** @type {{grant: () => void}[]} */
const definitionSlotWaiters = [];

function safeCancelled(isCancelled) {
  if (typeof isCancelled !== 'function') return false;
  try {
    return Boolean(isCancelled());
  } catch {
    return false;
  }
}

function releaseDefinitionSlot() {
  const next = definitionSlotWaiters.shift();
  if (next) {
    next.grant();
    return;
  }
  if (activeDefinitionSlots > 0) activeDefinitionSlots -= 1;
}

function makeSlotRelease() {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseDefinitionSlot();
  };
}

/**
 * Acquire one of the global definition slots, or queue for it. A granted slot
 * always comes with an idempotent release callback.
 */
function acquireDefinitionSlot() {
  if (activeDefinitionSlots < GLOBAL_DEFINITION_CONCURRENCY) {
    activeDefinitionSlots += 1;
    return {
      immediate: true,
      release: makeSlotRelease(),
      promise: null,
      cancel() {},
    };
  }
  let resolvePromise;
  let state = 'waiting';
  const promise = new Promise((resolve) => {
    resolvePromise = resolve;
  });
  /** @type {{grant: () => void}} */
  const waiter = {
    grant() {
      if (state === 'cancelled') {
        // The waiter gave up between enqueue and hand-off; pass the slot on.
        releaseDefinitionSlot();
        return;
      }
      state = 'granted';
      resolvePromise(makeSlotRelease());
    },
  };
  definitionSlotWaiters.push(waiter);
  return {
    immediate: false,
    release: null,
    promise,
    cancel() {
      if (state !== 'waiting') return;
      state = 'cancelled';
      const index = definitionSlotWaiters.indexOf(waiter);
      if (index >= 0) definitionSlotWaiters.splice(index, 1);
      resolvePromise(null);
    },
  };
}

/**
 * Wait for a queued slot, bounded by the request's remaining deadline and by
 * cancellation polling. Always clears its timers before resolving.
 */
function waitForDefinitionSlot(gate, deadline, isCancelled) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let poll = null;
    const cleanup = () => {
      if (timer !== null) clearTimeout(timer);
      if (poll !== null) clearInterval(poll);
      timer = null;
      poll = null;
    };
    const finish = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    if (safeCancelled(isCancelled)) {
      finish({ cancelled: true });
      return;
    }
    timer = setTimeout(() => finish({ timedOut: true }), Math.max(1, deadline - Date.now()));
    if (typeof isCancelled === 'function') {
      poll = setInterval(() => {
        if (safeCancelled(isCancelled)) finish({ cancelled: true });
      }, 10);
    }
    gate.promise.then((release) => {
      if (settled) {
        // Timeout/cancel won the race; never leak a slot granted afterwards.
        if (release) release();
        return;
      }
      if (release) finish({ release });
      else finish({ cancelled: true });
    });
  });
}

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

/** Validate offset ranges `{start, end}` used to accept synchronized declarations. */
function normalizeRanges(raw) {
  const out = [];
  if (!Array.isArray(raw)) return out;
  for (const range of raw) {
    if (!range || typeof range !== 'object') continue;
    const start = Number(range.start);
    const end = Number(range.end);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) continue;
    out.push({ start, end });
  }
  return out;
}

function rangeOverlapsOffsets(range, document, offsets) {
  if (!range || !range.start || !range.end) return false;
  if (!document || typeof document.offsetAt !== 'function') return false;
  const start = document.offsetAt(range.start);
  const end = document.offsetAt(range.end);
  return offsets.some((entry) => start < entry.end && end > entry.start);
}

function emptyStats() {
  return { total: 0, semantic: 0, mismatch: 0, unverified: 0, timeouts: 0, aborted: false };
}

function timeoutThreshold(options) {
  const value = Number(options && options.abortAfterTimeouts);
  if (Number.isFinite(value) && value >= 1) return Math.floor(value);
  return SEMANTIC_TIMEOUT_ABORT_THRESHOLD;
}

function timeoutBudget(options) {
  const value = Number(options && options.timeoutMs);
  if (Number.isFinite(value) && value > 0) return Math.max(1, Math.floor(value));
  return DEFAULT_SEMANTIC_TIMEOUT_MS;
}

function createGuard(threshold) {
  let consecutive = 0;
  let timeouts = 0;
  let aborted = false;
  return {
    get aborted() {
      return aborted;
    },
    get timeouts() {
      return timeouts;
    },
    timeout() {
      timeouts++;
      consecutive++;
      if (consecutive >= threshold) aborted = true;
    },
    settled() {
      consecutive = 0;
    },
  };
}

function summarize(items, guard) {
  const stats = emptyStats();
  stats.total = items.length;
  for (const item of items) {
    if (item.level === 'semantic') stats.semantic++;
    else if (item.level === 'mismatch') stats.mismatch++;
    else stats.unverified++;
  }
  stats.timeouts = guard.timeouts;
  stats.aborted = guard.aborted;
  return stats;
}

/**
 * Race one definition request against a timer, including the wait for a
 * shared concurrency slot. The timer is always cleared in `finally`, including
 * when the provider settles first or throws; the gate slot is released in the
 * outer `finally` regardless of timeout, cancellation or failure.
 * @returns {Promise<{timedOut: boolean, failed: boolean, cancelled: boolean, value?: any}>}
 */
async function requestDefinition(execute, uri, position, timeoutMs, isCancelled) {
  const deadline = Date.now() + timeoutMs;
  const gate = acquireDefinitionSlot();
  let release = null;
  try {
    if (gate.immediate) {
      release = gate.release;
    } else {
      const granted = await waitForDefinitionSlot(gate, deadline, isCancelled);
      if (granted.release) {
        release = granted.release;
      } else {
        gate.cancel();
        if (granted.timedOut) return { timedOut: true, failed: false, cancelled: false };
        return { timedOut: false, failed: false, cancelled: true };
      }
    }
    if (safeCancelled(isCancelled)) {
      return { timedOut: false, failed: false, cancelled: true };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { timedOut: true, failed: false, cancelled: false };
    let providerTimer = null;
    try {
      const timeout = new Promise((resolve) => {
        providerTimer = setTimeout(() => resolve(TIMED_OUT), remaining);
      });
      const request = Promise.resolve().then(() =>
        execute('vscode.executeDefinitionProvider', uri, position),
      );
      const value = await Promise.race([request, timeout]);
      if (value === TIMED_OUT) return { timedOut: true, failed: false, cancelled: false };
      return { timedOut: false, failed: false, cancelled: false, value };
    } catch {
      return { timedOut: false, failed: true, cancelled: false };
    } finally {
      if (providerTimer !== null) clearTimeout(providerTimer);
    }
  } finally {
    if (release) release();
  }
}

function acceptedOffsets(activeAnalysis, options) {
  const list = [];
  const model = activeAnalysis && activeAnalysis.model;
  if (model && Number.isInteger(model.nameStart) && Number.isInteger(model.nameEnd)) {
    list.push({ start: model.nameStart, end: model.nameEnd });
  }
  for (const range of normalizeRanges(options && options.acceptedRanges)) list.push(range);
  return list;
}

/**
 * Resolve call-site confidence with a small bounded pool, so a slow language
 * server never sees hundreds of simultaneous definition requests.
 *
 * @param {import('vscode').TextDocument} document
 * @param {ReturnType<typeof import('./session.js').analyzeText>} analysis
 * @param {{
 *   limit?: number,
 *   concurrency?: number,
 *   timeoutMs?: number,
 *   abortAfterTimeouts?: number,
 *   acceptedRanges?: {start:number, end:number}[],
 *   isCancelled?: () => boolean,
 * }} [options]
 * @returns {Promise<{
 *   items: {id:number, level:'semantic'|'mismatch'|'unverified'}[],
 *   stats: {total:number, semantic:number, mismatch:number, unverified:number, timeouts:number, aborted:boolean},
 * }>}
 */
export async function resolveCallSiteConfidence(document, analysis, options = {}) {
  const sites = Array.isArray(analysis?.sites) ? analysis.sites : [];
  if (sites.length === 0) return { items: [], stats: emptyStats() };

  // `limit` of 0 / Infinity / non-numeric means "all sites" (limitOf semantics).
  const requestedLimit = Number(options.limit);
  const limit =
    Number.isFinite(requestedLimit) && requestedLimit > 0
      ? Math.min(Math.floor(requestedLimit), sites.length)
      : sites.length;
  const targets = sites.slice(0, limit);
  if (targets.length === 0) return { items: [], stats: emptyStats() };

  const fallback = (item) => ({ id: item.index, level: /** @type {'unverified'} */ ('unverified') });
  const execute = vscode.commands && vscode.commands.executeCommand;
  if (typeof execute !== 'function') {
    const items = targets.map(fallback);
    return { items, stats: summarize(items, createGuard(1)) };
  }

  const timeoutMs = timeoutBudget(options);
  const guard = createGuard(timeoutThreshold(options));
  const accepted = acceptedOffsets(analysis, options);
  const stop = () => guard.aborted || safeCancelled(options.isCancelled);

  const { results } = await mapLimit(
    targets,
    options.concurrency === undefined ? DEFAULT_CONCURRENCY : options.concurrency,
    async (site) => {
      const base = { id: site.index, level: /** @type {'unverified'} */ ('unverified') };
      if (guard.aborted) return base;
      let outcome;
      try {
        outcome = await requestDefinition(
          execute,
          document.uri,
          document.positionAt(site.nameStart),
          timeoutMs,
          stop,
        );
      } catch {
        outcome = { timedOut: false, failed: true, cancelled: false };
      }
      if (outcome.cancelled) return base;
      if (outcome.timedOut) {
        guard.timeout();
        return base;
      }
      guard.settled();
      if (outcome.failed) return base;
      const locations = normalizeLocations(outcome.value);
      if (locations.length === 0) return base;

      const inDocument = locations.filter((location) => sameDocumentUri(location.uri, document));
      if (inDocument.length === 0) {
        // A definition in another file may well be the same function (for
        // example a header declaration), but it cannot confirm *this* file's
        // declaration, so it stays heuristic.
        return base;
      }
      const matches = inDocument.some((location) =>
        rangeOverlapsOffsets(location.range, document, accepted),
      );
      return { id: site.index, level: matches ? 'semantic' : 'mismatch' };
    },
    options.isCancelled,
  );
  const items = /** @type {any} */ (
    targets.map((site, index) => results[index] || fallback(site))
  );
  return { items, stats: summarize(items, guard) };
}

function remoteAccepted(activeDocument, activeAnalysis, options) {
  if (Array.isArray(options && options.accepted)) {
    const list = [];
    for (const entry of options.accepted) {
      if (!entry || !entry.document) continue;
      const ranges = normalizeRanges(entry.ranges);
      if (ranges.length > 0) list.push({ document: entry.document, ranges });
    }
    return list;
  }
  const model = activeAnalysis && activeAnalysis.model;
  if (
    activeDocument &&
    model &&
    Number.isInteger(model.nameStart) &&
    Number.isInteger(model.nameEnd) &&
    model.nameEnd > model.nameStart
  ) {
    return [{ document: activeDocument, ranges: [{ start: model.nameStart, end: model.nameEnd }] }];
  }
  return [];
}

/**
 * Confidence for call sites in *other* files of the project.
 *
 * The same three levels apply, with the edited declaration as the reference:
 *
 *   semantic    a location returned for this call lands on an accepted range:
 *               the active declaration, a synchronized declaration in the active
 *               file, or a same-signature declaration in a paired remote file
 *   mismatch    it resolves inside the remote file itself (a same-named local
 *               function), which means the call probably is not ours
 *   unverified  no usable definition, or only a declaration elsewhere
 *
 * @param {{uid:string, uri:any, document:any, sites:any[]}[]} files
 * @param {any} activeDocument
 * @param {any} activeAnalysis
 * @param {{
 *   limit?: number,
 *   concurrency?: number,
 *   timeoutMs?: number,
 *   abortAfterTimeouts?: number,
 *   accepted?: {document:any, ranges:{start:number, end:number}[]}[],
 *   isCancelled?: () => boolean,
 * }} [options]
 * @returns {Promise<{
 *   items: {file:string, id:number, level:'semantic'|'mismatch'|'unverified'}[],
 *   stats: {total:number, semantic:number, mismatch:number, unverified:number, timeouts:number, aborted:boolean},
 * }>}
 */
export async function resolveRemoteCallSiteConfidence(
  files,
  activeDocument,
  activeAnalysis,
  options = {},
) {
  const remoteFiles = Array.isArray(files) ? files : [];
  if (remoteFiles.length === 0) return { items: [], stats: emptyStats() };

  const total = remoteFiles.reduce(
    (count, file) => count + (Array.isArray(file.sites) ? file.sites.length : 0),
    0,
  );
  const requestedLimit = Number(options.limit);
  const limit =
    Number.isFinite(requestedLimit) && requestedLimit > 0
      ? Math.min(Math.floor(requestedLimit), total)
      : total;
  if (limit === 0) return { items: [], stats: emptyStats() };

  const targets = [];
  for (const file of remoteFiles) {
    for (const site of Array.isArray(file.sites) ? file.sites : []) {
      if (targets.length >= limit) break;
      targets.push({ file, site });
    }
    if (targets.length >= limit) break;
  }
  if (targets.length === 0) return { items: [], stats: emptyStats() };

  const fallback = (target) => ({
    file: target.file.uid,
    id: target.site.index,
    level: /** @type {'unverified'} */ ('unverified'),
  });
  const execute = vscode.commands && vscode.commands.executeCommand;
  if (typeof execute !== 'function') {
    const items = targets.map(fallback);
    return { items, stats: summarize(items, createGuard(1)) };
  }

  const timeoutMs = timeoutBudget(options);
  const guard = createGuard(timeoutThreshold(options));
  const accepted = remoteAccepted(activeDocument, activeAnalysis, options);
  const stop = () => guard.aborted || safeCancelled(options.isCancelled);

  const { results } = await mapLimit(
    targets,
    options.concurrency === undefined ? DEFAULT_CONCURRENCY : options.concurrency,
    async ({ file, site }) => {
      const base = { file: file.uid, id: site.index, level: /** @type {'unverified'} */ ('unverified') };
      if (guard.aborted) return base;
      try {
        const document = file.document;
        if (!document || typeof document.positionAt !== 'function') {
          guard.settled();
          return base;
        }
        const outcome = await requestDefinition(
          execute,
          file.uri,
          document.positionAt(site.nameStart),
          timeoutMs,
          stop,
        );
        if (outcome.cancelled) return base;
        if (outcome.timedOut) {
          guard.timeout();
          return base;
        }
        guard.settled();
        if (outcome.failed) return base;
        const locations = normalizeLocations(outcome.value);
        if (locations.length === 0) return base;

        const isAccepted = locations.some((location) =>
          accepted.some(
            (entry) =>
              sameDocumentUri(location.uri, entry.document) &&
              rangeOverlapsOffsets(location.range, entry.document, entry.ranges),
          ),
        );
        if (isAccepted) return { file: file.uid, id: site.index, level: 'semantic' };

        const inRemote = locations.some((location) => sameDocumentUri(location.uri, document));
        return { file: file.uid, id: site.index, level: inRemote ? 'mismatch' : 'unverified' };
      } catch {
        guard.settled();
        return base;
      }
    },
    options.isCancelled,
  );
  const items = /** @type {any} */ (
    targets.map((target, index) => results[index] || fallback(target))
  );
  return { items, stats: summarize(items, guard) };
}
