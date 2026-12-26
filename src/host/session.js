/**
 * Session layer: turns a document + cursor offset into an analysis, and a
 * *desired* signature coming from the webview into a plan. Deliberately free of
 * VS Code imports so it can be exercised from plain Node tests.
 */

import { analyzeAt, findDeclarations } from '../core/signature.js';
import { findCallSites } from '../core/callsites.js';
import { buildPlan, describeEditable, mapCallArguments } from '../core/plan.js';
import { classifyCode } from '../core/lex.js';
import { MaskCache, langInfo } from '../core/lang.js';
import { lineAt, lineStarts } from '../core/text.js';
import { mapPyCallArguments } from '../core/pyargs.js';

/**
 * Interpret preview/confidence limits. `maxImpactItems = 0` (and any
 * non-positive or non-finite value) means "no limit"; positive values are
 * capped to whole rows.
 * @param {unknown} value
 * @returns {number}
 */
export function limitOf(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return Infinity;
  return Math.floor(number);
}

/** Shared token-mask cache; keyed by `${uri}@${version}`. */
const maskCache = new MaskCache(16);

/**
 * Return a cached lexer mask for this document version, or `undefined` when
 * the document has no stable uri/version (the caller then lexes normally).
 * Documents are immutable per version in VS Code and in the test double, so a
 * hit can never describe different text.
 *
 * @param {{uri?: any, version?: number, languageId?: string}} document
 * @param {string} text
 * @returns {Uint8Array|undefined}
 */
export function maskForDocument(document, text) {
  if (!document || !document.uri || typeof document.uri.toString !== 'function') return undefined;
  if (!Number.isFinite(document.version) || typeof document.languageId !== 'string') {
    return undefined;
  }
  let key;
  try {
    key = `${document.uri.toString()}@${document.version}`;
  } catch {
    return undefined;
  }
  if (!key) return undefined;
  try {
    return maskCache.get(key, text, langInfo(document.languageId).family);
  } catch {
    return undefined;
  }
}

/**
 * @param {string} text
 * @param {number} offset
 * @param {string} langId
 * @param {Uint8Array} [cachedMask]
 */
export function analyzeText(text, offset, langId, cachedMask) {
  const analysis = analyzeAt(text, offset, langId, cachedMask);
  if (!analysis.ok) return analysis;
  const sites = findCallSites(
    text,
    analysis.mask,
    analysis.info,
    analysis.model,
    analysis.declarations,
  );
  const starts = lineStarts(text);
  const editable = describeEditable(analysis.model, text, analysis.mask);
  return {
    ...analysis,
    text,
    sites,
    editable,
    lineOf: (target) => lineAt(starts, target) + 1,
    lineCount: starts.length,
  };
}

/**
 * Re-find the declaration we were editing after the document changed.
 *
 * Offsets are useless once text was inserted above the function, so this looks
 * the name up again and picks the candidate that looks most like the original
 * declaration (same arity, same parameter text, same return type).
 *
 * @param {string} text
 * @param {string} langId
 * @param {import('../core/signature.js').FunctionModel} previous
 * @param {Uint8Array} [cachedMask]
 * @returns {import('../core/signature.js').FunctionModel|null}
 */
export function relocateDeclaration(text, langId, previous, cachedMask) {
  const info = langInfo(langId);
  const mask = cachedMask || classifyCode(text, info.family);
  const candidates = findDeclarations(text, mask, info, previous.name).filter(
    (model) => model.params.length === previous.params.length || model.kind !== 'definition',
  );
  if (candidates.length === 0) return null;

  const score = (model) => {
    let value = 0;
    if (model.params.length === previous.params.length) value += 4;
    const shared = Math.min(model.params.length, previous.params.length);
    for (let i = 0; i < shared; i++) {
      if (model.params[i].text === previous.params[i].text) value += 2;
      else if (model.params[i].name === previous.params[i].name) value += 1;
    }
    if (model.returnType.text === previous.returnType.text) value += 1;
    if (model.qualifier === previous.qualifier) value += 1;
    if (
      model.style === 'py' &&
      String(model.scopeKey || '') === String(previous.scopeKey || '')
    ) {
      value += 1;
    }
    if (model.kind === previous.kind) value += 1;
    return value;
  };

  return candidates.sort((a, b) => score(b) - score(a))[0];
}

/**
 * Convert the webview payload into the planner's `edited` shape, dropping
 * anything malformed so a stale panel can never corrupt the document.
 *
 * Parameters listed in `payload.removed` are explicit deletions; they are not
 * re-added by the defensive survivor loop. Parameters with a negative id are
 * pending additions: they keep their `defaultValue` / `callArg` and stay at the
 * position the panel put them in (before a trailing variadic parameter).
 *
 * @param {import('../core/signature.js').FunctionModel} model
 * @param {{name?:string, returnType?:string, params?:{id:number,name:string,type:string,defaultValue?:string,callArg?:string}[], removed?:number[]}} payload
 */
export function toEdited(model, payload) {
  const seen = new Map();
  const seenAdds = new Set();
  const removed = new Set();
  if (payload && Array.isArray(payload.removed)) {
    for (const raw of payload.removed) {
      const id = Number(raw);
      if (Number.isInteger(id) && id >= 0 && id < model.params.length) removed.add(id);
    }
  }
  const entries = [];
  const rawParams = payload && Array.isArray(payload.params) ? payload.params : [];
  for (const raw of rawParams) {
    const id = Number(raw && raw.id);
    if (!Number.isInteger(id)) continue;
    if (id < 0) {
      if (seenAdds.has(id)) continue;
      seenAdds.add(id);
      entries.push({
        kind: 'add',
        id,
        name: typeof raw.name === 'string' ? raw.name : '',
        type: typeof raw.type === 'string' ? raw.type : '',
        defaultValue: typeof raw.defaultValue === 'string' ? raw.defaultValue : '',
        callArg: typeof raw.callArg === 'string' ? raw.callArg : '',
      });
      continue;
    }
    if (id >= model.params.length) continue;
    if (seen.has(id) || removed.has(id)) continue;
    seen.set(id, {
      name: typeof raw.name === 'string' ? raw.name : model.params[id].name,
      type: typeof raw.type === 'string' ? raw.type : model.params[id].type,
    });
    entries.push({ kind: 'orig', id });
  }
  const params = [];
  let survivorsAdded = false;
  const addSurvivors = () => {
    if (survivorsAdded) return;
    survivorsAdded = true;
    // Defensive: a payload that lost a parameter keeps it instead of silently
    // deleting it from the signature. Missing survivors land after the entries
    // the panel did send, but before pending additions.
    for (let id = 0; id < model.params.length; id++) {
      if (!seen.has(id) && !removed.has(id)) {
        params.push({ id, name: model.params[id].name, type: model.params[id].type });
      }
    }
  };
  for (const entry of entries) {
    if (entry.kind === 'add') {
      addSurvivors();
      params.push({
        id: entry.id,
        name: entry.name,
        type: entry.type,
        defaultValue: entry.defaultValue,
        callArg: entry.callArg,
      });
    } else {
      params.push({ id: entry.id, name: seen.get(entry.id).name, type: seen.get(entry.id).type });
    }
  }
  addSurvivors();
  return {
    name: typeof payload?.name === 'string' ? payload.name : model.name,
    returnType: typeof payload?.returnType === 'string' ? payload.returnType : model.returnType.text,
    params,
    removed: [...removed].sort((a, b) => a - b),
  };
}

/**
 * @param {ReturnType<typeof analyzeText>} analysis
 * @param {{name:string,returnType:string,params:{id:number,name:string,type:string}[]}} edited
 * @param {{applyRecursivelyToCalls?:boolean, excludedCallSites?:number[]}} [options]
 */
export function computePlan(analysis, edited, options = {}) {
  return buildPlan({
    text: analysis.text,
    mask: analysis.mask,
    info: analysis.info,
    model: analysis.model,
    edited,
    sites: analysis.sites,
    declarations: analysis.declarations,
    langId: analysis.langId,
    editable: analysis.editable,
    options,
  });
}

/**
 * Baseline rows shown before the user has changed anything.
 * `maxItems` is an already-resolved limit (may be Infinity for "all").
 */
export function initialPreviews(analysis, maxItems = Infinity) {
  const identity = analysis.model.params.map((param) => param.index);
  const rows = [];
  for (const site of analysis.sites) {
    if (rows.length >= maxItems) break;
    const mapped =
      analysis.model.style === 'py'
        ? mapPyCallArguments(
            analysis.text,
            analysis.mask,
            analysis.model,
            site,
            identity,
          )
        : mapCallArguments(analysis.model, site, identity);
    const before = site.callText.replace(/\s+/g, ' ').trim();
    rows.push({
      id: site.index,
      line: analysis.lineOf(site.nameStart),
      status: mapped.kind === 'skip' ? 'skipped' : 'unchanged',
      before,
      after: before,
      detail: mapped.kind === 'skip' ? mapped.detail : '',
      code: mapped.kind === 'skip' ? mapped.reason : 'none',
      // The baseline signature is unchanged, so every row is informational;
      // the plan flips `selectable` on as soon as reordering/renaming applies.
      selected: true,
      selectable: false,
    });
  }
  return rows;
}
