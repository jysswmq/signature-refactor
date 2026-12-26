/**
 * Python-specific argument classification, call-site mapping and f-string
 * interpolation guards.
 *
 * Python calls can mix positional arguments, keyword arguments (`name=value`)
 * and `*args` / `**kwargs` unpacking. Only the leading consecutive positional
 * segment is rewritten by the planner; keyword chunks keep their relative
 * order and `*`/`**` unpacking calls are left untouched whenever the argument
 * list would have to change. These helpers are pure text/mask functions so the
 * parser, planner, remote call-site plan and tests share one contract.
 */

import { KIND } from './lex.js';
import { trimRange } from './text.js';
import { t as m } from '../i18n.js';

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const PY_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

function identityOrder(order) {
  return order.every((value, index) => value === index);
}

function isMonotonic(order) {
  for (let index = 1; index < order.length; index++) {
    if (order[index] <= order[index - 1]) return false;
  }
  return true;
}

/** Top-level single `=` (never `==`, `:=`, `<=`, `>=`, `!=`) in [start, end). */
export function findPyTopLevelAssign(text, mask, start, end) {
  let depth = 0;
  for (let i = start; i < end; i++) {
    if (mask[i] !== KIND.CODE) {
      const kind = mask[i];
      let j = i;
      while (j < end && mask[j] === kind) j++;
      i = j - 1;
      continue;
    }
    const ch = text[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (depth > 0) depth--;
    } else if (ch === '=' && depth === 0) {
      const prev = text[i - 1] || '';
      const next = text[i + 1] || '';
      if (next === '=') {
        i++;
        continue;
      }
      if (prev === '=' || prev === '!' || prev === '<' || prev === '>' || prev === ':') continue;
      return i;
    }
  }
  return -1;
}

/**
 * Is the identifier starting at `index` a keyword-argument label?
 *
 * True when the identifier is followed (after whitespace) by a single `=`
 * (not `==`) and the previous non-whitespace CODE character is `(` or `,`.
 * `x = 1`, `f(x)`, `(x := 1)` and `{x: 1}` are therefore not labels while
 * `other(a=1)` and `def f(a=1)` are. Used to keep rename scans from touching
 * keyword labels unless the parameter is explicitly renamed.
 */
export function keywordLabelAt(text, mask, index) {
  if (!text || !mask || !Number.isInteger(index) || index < 0 || index >= text.length) return false;
  if (mask[index] !== KIND.CODE || !/[A-Za-z_]/.test(text[index])) return false;
  if (index > 0 && mask[index - 1] === KIND.CODE && /[A-Za-z0-9_]/.test(text[index - 1])) return false;
  let end = index;
  while (end < text.length && mask[end] === KIND.CODE && /[A-Za-z0-9_]/.test(text[end])) end++;
  let j = end;
  while (j < text.length && /\s/.test(text[j])) j++;
  if (text[j] !== '=' || text[j + 1] === '=') return false;
  let previous = index - 1;
  while (previous >= 0 && (mask[previous] !== KIND.CODE || /\s/.test(text[previous]))) previous--;
  if (previous < 0) return false;
  return text[previous] === '(' || text[previous] === ',';
}

/** Pure whitespace chunk (used to drop a trailing comma / empty tail block). */
function chunkIsEmpty(text, chunk) {
  if (!chunk) return true;
  for (let i = chunk.start; i < chunk.end; i++) {
    if (!/\s/.test(text[i])) return false;
  }
  return true;
}

/**
 * Effective Python argument chunks: drops trailing empty blocks (a trailing
 * comma) while keeping middle chunks so the mapper can reject them safely.
 * @returns {{start:number,end:number}[]}
 */
export function pyEffectiveChunks(text, chunks) {
  if (!Array.isArray(chunks)) return [];
  let last = chunks.length;
  while (last > 0 && chunkIsEmpty(text, chunks[last - 1])) last--;
  return chunks.slice(0, last);
}

/**
 * Classify Python call argument chunks:
 *   positional | keyword | starred | ambiguous | empty
 *
 * Trailing empty blocks (trailing comma) are dropped. Any comment inside a
 * chunk marks it `ambiguous` (no argument-list rebuild will be attempted).
 * Returned `index` values index the effective chunk list used by
 * `mapPyCallArguments` / `makeListRegion`.
 *
 * @param {string} text
 * @param {Uint8Array} mask
 * @param {{start:number,end:number}[]} chunks
 */
export function classifyPyChunks(text, mask, chunks) {
  if (!Array.isArray(chunks)) return [];
  const effective = pyEffectiveChunks(text, chunks);
  const entries = [];
  for (let index = 0; index < effective.length; index++) {
    const chunk = effective[index];
    const trimmed = trimRange(text, chunk.start, chunk.end);
    const entry = {
      index,
      chunkStart: chunk.start,
      chunkEnd: chunk.end,
      start: trimmed.start,
      end: trimmed.end,
      text: trimmed.text,
      kind: /** @type {'positional'|'keyword'|'starred'|'ambiguous'|'empty'} */ ('positional'),
      label: '',
      labelStart: -1,
      labelEnd: -1,
      eq: -1,
    };
    if (trimmed.start >= trimmed.end) {
      entry.kind = 'empty';
      entries.push(entry);
      continue;
    }
    let hasComment = false;
    for (let i = trimmed.start; i < trimmed.end; i++) {
      if (mask[i] === KIND.COMMENT) {
        hasComment = true;
        break;
      }
    }
    if (hasComment) {
      entry.kind = 'ambiguous';
      entries.push(entry);
      continue;
    }
    if (trimmed.text.startsWith('*')) {
      entry.kind = 'starred';
      entries.push(entry);
      continue;
    }
    const eq = findPyTopLevelAssign(text, mask, trimmed.start, trimmed.end);
    if (eq > 0) {
      const labelRange = trimRange(text, trimmed.start, eq);
      if (PY_IDENTIFIER.test(labelRange.text)) {
        entry.kind = 'keyword';
        entry.label = labelRange.text;
        entry.labelStart = labelRange.start;
        entry.labelEnd = labelRange.end;
        entry.eq = eq;
      } else {
        entry.kind = 'ambiguous';
      }
      entries.push(entry);
      continue;
    }
    entries.push(entry);
  }
  return entries;
}

function isVariadicParam(param) {
  return Boolean(
    param &&
      (param.variadic ||
        param.star === '*' ||
        param.star === '**' ||
        param.type === '...' ||
        /\.\.\.\s*$/.test(String(param.type || ''))),
  );
}

/**
 * Map Python call arguments onto a requested parameter order.
 *
 * Signature mirrors the shared planner contract but needs the source text and
 * mask to classify chunks:
 *   mapPyCallArguments(text, mask, model, site, permutation, removed, addedArgs)
 *
 * Order indices address the effective chunk list (trailing empty dropped)
 * followed by the appended literal arguments, which is exactly what
 * `makeListRegion` receives.
 *
 * @returns {{kind:'none'}|{kind:'skip',reason:string,detail:string}|{kind:'reorder',order:number[]}}
 */
export function mapPyCallArguments(
  text,
  mask,
  model,
  site,
  permutation,
  removedParamIds = [],
  addedArgs = [],
) {
  const params = Array.isArray(model && model.params) ? model.params : [];
  const paramCount = params.length;
  const chunks = Array.isArray(site && site.chunks) ? site.chunks : [];
  const entries = classifyPyChunks(text, mask, chunks);
  const chunksLen = entries.length;
  const extras = Array.isArray(addedArgs)
    ? addedArgs
        .map((value) => String(value === undefined || value === null ? '' : value).trim())
        .filter((value) => value !== '')
    : [];
  const extraCount = extras.length;
  const perm = Array.isArray(permutation) ? permutation : [];
  const removed = new Set();
  for (const raw of Array.isArray(removedParamIds) ? removedParamIds : []) {
    const id = Number(raw);
    if (Number.isInteger(id) && id >= 0 && id < paramCount) removed.add(id);
  }
  const skip = (reason, detail) => ({ kind: /** @type {'skip'} */ ('skip'), reason, detail });

  if (perm.length !== paramCount - removed.size) {
    return skip('partial-args', m('core.call.partialArgs', { provided: chunksLen }));
  }
  if (paramCount === 0) {
    if (chunksLen > 0) {
      return skip('no-params', m('core.call.noParams'));
    }
    if (extraCount === 0) return { kind: 'none' };
    return { kind: 'reorder', order: extras.map((_, index) => chunksLen + index) };
  }

  const firstVariadic = params.findIndex((param) => isVariadicParam(param));
  const fixedCount = firstVariadic < 0 ? paramCount : firstVariadic;
  const hasStarArgs = params.some((param) => param && param.star === '*');
  // A bound method call (`obj.m(a, b)`) omits the leading `self`/`cls`
  // receiver; call arguments therefore map onto the parameters after it.
  const headParam = params[0];
  const receiverOffset =
    headParam &&
    !headParam.variadic &&
    !headParam.star &&
    (headParam.name === 'self' || headParam.name === 'cls')
      ? 1
      : 0;
  const callableFixed = Math.max(0, fixedCount - receiverOffset);

  let posCount = 0;
  while (posCount < chunksLen && entries[posCount].kind === 'positional') posCount++;
  const tailEntries = entries.slice(posCount);
  const hasStarred = tailEntries.some((entry) => entry.kind === 'starred');
  const positionalAfter = tailEntries.some((entry) => entry.kind === 'positional');
  const ambiguousChunk = entries.some(
    (entry) => entry.kind === 'ambiguous' || entry.kind === 'empty' || entry.kind === 'starred',
  );
  const removedNames = new Set();
  for (const id of removed) {
    if (params[id] && params[id].name) removedNames.add(params[id].name);
  }
  const seenLabels = new Set();
  let duplicateLabel = false;
  for (const entry of entries) {
    if (entry.kind !== 'keyword') continue;
    if (seenLabels.has(entry.label)) duplicateLabel = true;
    seenLabels.add(entry.label);
  }

  if (!hasStarArgs && posCount > callableFixed) {
    return skip(
      'arg-count',
      m('core.call.tooManyArgs', { argCount: posCount, paramCount: callableFixed }),
    );
  }

  const needsChange =
    removed.size > 0 || extraCount > 0 || !isMonotonic(perm);
  if (!needsChange) return { kind: 'none' };

  if (hasStarred) {
    return skip('starred-args', m('core.call.pyStarredArgs'));
  }
  if (positionalAfter || ambiguousChunk || duplicateLabel) {
    return skip('ambiguous-args', m('core.call.pyAmbiguousArgs'));
  }
  if (extraCount > 0 && posCount < callableFixed) {
    return skip('partial-args', m('core.call.addBlocked', { provided: posCount }));
  }

  const positionalProvided = Math.min(posCount, callableFixed);
  /** @type {number[]} */
  const order = [];
  let missingSeen = false;
  for (const id of perm) {
    if (!Number.isInteger(id) || id < 0 || id >= paramCount || removed.has(id)) {
      return skip('partial-args', m('core.call.partialArgs', { provided: posCount }));
    }
    const original = params[id];
    if (id < receiverOffset) continue;
    if (isVariadicParam(original)) continue;
    const slot = id - receiverOffset;
    if (slot < positionalProvided) {
      if (missingSeen) {
        return skip('partial-args', m('core.call.partialArgs', { provided: posCount }));
      }
      // Leading positional chunks 0..posCount-1 map to callable slots 0.. in order.
      order.push(slot);
    } else {
      missingSeen = true;
    }
  }

  // Literal arguments for appended parameters go at the end of the positional
  // segment, before *args-absorbed arguments and before keyword chunks.
  for (let index = 0; index < extraCount; index++) order.push(chunksLen + index);

  const starRemoved = params.some(
    (param, id) => param && param.star === '*' && removed.has(id),
  );
  if (hasStarArgs && !starRemoved) {
    for (let position = callableFixed; position < posCount; position++) {
      order.push(position);
    }
  }

  for (let index = posCount; index < chunksLen; index++) {
    const entry = entries[index];
    if (entry.kind !== 'keyword') continue;
    if (removedNames.has(entry.label)) continue;
    order.push(index);
  }

  if (extraCount === 0 && order.length === chunksLen && identityOrder(order)) {
    return { kind: 'none' };
  }
  return { kind: 'reorder', order };
}

/* ------------------------------------------------------------------ */
/* f-string interpolation helpers                                      */
/* ------------------------------------------------------------------ */

/** Raw scan of a Python string literal starting at its opening quote. */
function pyQuoteEnd(text, quoteStart, limit) {
  const quote = text[quoteStart];
  const triple = text[quoteStart + 1] === quote && text[quoteStart + 2] === quote;
  let k = quoteStart + (triple ? 3 : 1);
  while (k < limit) {
    const ch = text[k];
    if (ch === '\\') {
      k += 2;
      continue;
    }
    if (triple) {
      if (ch === quote && text[k + 1] === quote && text[k + 2] === quote) return k + 3;
    } else if (ch === quote) {
      return k + 1;
    }
    k++;
  }
  return limit;
}

/**
 * Collect f/fr/rf-prefixed STRING runs from a Python mask.
 * @returns {{start:number,end:number,prefix:string,quote:string,quoteStart:number,triple:boolean,contentStart:number,contentEnd:number,closed:boolean}[]}
 */
export function collectFStringSpans(text, mask) {
  const spans = [];
  if (typeof text !== 'string' || !mask) return spans;
  let i = 0;
  while (i < text.length) {
    if (mask[i] !== KIND.STRING) {
      i++;
      continue;
    }
    // Parse one string literal starting at `i` (optional up-to-2-letter
    // prefix followed by a quote). Jump over unprefixed literals and string
    // content untouched, so adjacent literals (`f"a" f"b"`) are separate spans.
    let prefixEnd = i;
    while (
      prefixEnd - i < 2 &&
      prefixEnd < text.length &&
      mask[prefixEnd] === KIND.STRING &&
      /[A-Za-z]/.test(text[prefixEnd])
    ) {
      prefixEnd++;
    }
    if (
      prefixEnd >= text.length ||
      mask[prefixEnd] !== KIND.STRING ||
      (text[prefixEnd] !== '"' && text[prefixEnd] !== "'")
    ) {
      i++;
      continue;
    }
    const prefix = text.slice(i, prefixEnd);
    const quote = text[prefixEnd];
    const triple = text[prefixEnd + 1] === quote && text[prefixEnd + 2] === quote;
    const contentStart = prefixEnd + (triple ? 3 : 1);
    let k = contentStart;
    let contentEnd = text.length;
    let closed = false;
    let endedAtLineBreak = false;
    while (k < text.length) {
      const ch = text[k];
      if (ch === '\\') {
        if (text[k + 1] === '\r' && text[k + 2] === '\n') {
          k += 3;
          continue;
        }
        k += 2;
        continue;
      }
      if (triple) {
        if (ch === quote && text[k + 1] === quote && text[k + 2] === quote) {
          contentEnd = k;
          closed = true;
          break;
        }
      } else if (ch === quote) {
        contentEnd = k;
        closed = true;
        break;
      } else if (ch === '\n' || ch === '\r') {
        // Single-line strings stop before an unescaped newline (mirrors the
        // Python lexer), so an unclosed f-string cannot span the next line.
        contentEnd = k;
        endedAtLineBreak = true;
        break;
      }
      k++;
    }
    const end = closed
      ? contentEnd + (triple ? 3 : 1)
      : endedAtLineBreak
        ? contentEnd
        : text.length;
    if (prefix.toLowerCase().includes('f')) {
      spans.push({
        start: i,
        end,
        prefix,
        quote,
        quoteStart: prefixEnd,
        triple,
        contentStart,
        contentEnd,
        closed,
      });
    }
    i = Math.max(end, i + 1);
  }
  return spans;
}

/**
 * Interpolation ranges `{...}` inside one f-string span. `{{`/`}}` are literal
 * escapes; nested braces and quoted strings inside the expression are skipped.
 * If parsing reaches the end unterminated, the rest of the content is treated
 * as interpolation (fail closed). `unclosedAt` records the `{` offset of the
 * first unclosed interpolation, or -1 when every interpolation closed.
 */
function fstringInterpolationScan(text, span) {
  const ranges = [];
  const start = span.contentStart;
  const end = Math.min(span.contentEnd, text.length);
  let unclosedAt = -1;
  let pos = start;
  while (pos < end) {
    const ch = text[pos];
    if (ch === '{') {
      if (text[pos + 1] === '{') {
        pos += 2;
        continue;
      }
      const exprStart = pos + 1;
      let i = exprStart;
      let depth = 1;
      let closed = false;
      while (i < end) {
        const c = text[i];
        if (c === '"' || c === "'") {
          const qEnd = pyQuoteEnd(text, i, end);
          if (qEnd >= end && !(text.slice(i, qEnd).endsWith(c))) {
            // Unterminated nested string literal: treat the rest as expression.
            break;
          }
          i = qEnd;
          continue;
        }
        if (c === '{') {
          depth++;
          i++;
          continue;
        }
        if (c === '}') {
          depth--;
          if (depth === 0) {
            ranges.push({ start: exprStart, end: i });
            pos = i + 1;
            closed = true;
            break;
          }
          i++;
          continue;
        }
        i++;
      }
      if (!closed) {
        // Includes the unterminated case; conservatively expose the remainder.
        ranges.push({ start: exprStart, end });
        if (unclosedAt < 0) unclosedAt = pos;
        break;
      }
      continue;
    }
    if (ch === '}' && text[pos + 1] === '}') {
      pos += 2;
      continue;
    }
    pos++;
  }
  return { ranges, unclosedAt };
}

function fstringInterpolationRanges(text, span) {
  return fstringInterpolationScan(text, span).ranges;
}

function fstringMatchesInRange(text, mask, name, start, end) {
  const matches = [];
  if (typeof name !== 'string' || name.length === 0) return matches;
  const from = Math.max(0, Number.isInteger(start) ? start : 0);
  const to = Math.min(text.length, Number.isInteger(end) ? end : text.length);
  if (from >= to) return matches;
  const pattern = new RegExp(`\\b${escapeRegExp(name)}\\b`, 'g');
  for (const span of collectFStringSpans(text, mask)) {
    if (span.end <= from || span.start >= to) continue;
    if (span.contentEnd <= span.contentStart) continue;
    for (const range of fstringInterpolationRanges(text, span)) {
      const lo = Math.max(from, range.start);
      const hi = Math.min(to, range.end);
      if (lo >= hi) continue;
      const slice = text.slice(lo, hi);
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(slice)) !== null) {
        matches.push(lo + match.index);
      }
    }
  }
  return matches;
}

/**
 * All offsets of `name` inside `{...}` f-string interpolations intersecting
 * [start, end). Used by the planner to fail closed on renames and by usage
 * analysis to count f-string references.
 */
export function findFStringInterpolationMatches(text, mask, name, start, end) {
  return fstringMatchesInRange(text, mask, name, start, end);
}

/** Boolean wrapper used by callers that only need existence. */
export function fstringInterpolationHasIdentifier(text, mask, name, start, end) {
  return fstringMatchesInRange(text, mask, name, start, end).length > 0;
}

function fstringClipRange(start, end, textLength) {
  const from = Math.max(0, Number.isInteger(start) ? start : 0);
  const to = Math.min(textLength, Number.isInteger(end) ? end : textLength);
  return { from, to };
}

/**
 * First offset of a call-shaped `\bname\s*\(` occurrence inside an f-string
 * interpolation intersecting [start, end), or -1. Escaped braces `{{...}}`
 * are literal text and never match.
 */
export function findFStringCallMatch(text, mask, name, start = 0, end = text.length) {
  if (typeof text !== 'string' || !mask || typeof name !== 'string' || !name) return -1;
  const { from, to } = fstringClipRange(start, end, text.length);
  if (from >= to) return -1;
  const callPattern = new RegExp(`\\b${escapeRegExp(name)}\\s*\\(`);
  for (const span of collectFStringSpans(text, mask)) {
    if (span.end <= from || span.start >= to) continue;
    if (span.contentEnd <= span.contentStart) continue;
    for (const range of fstringInterpolationRanges(text, span)) {
      const lo = Math.max(from, range.start);
      const hi = Math.min(to, range.end);
      if (lo >= hi) continue;
      const slice = text.slice(lo, hi);
      const match = callPattern.exec(slice);
      if (match) return lo + match.index;
    }
  }
  return -1;
}

/**
 * First offset of a call-shaped `\bname\s*\(` inside an f-string interpolation
 * that also mentions `identifier` (`\bidentifier\b`), or -1. Used when a
 * parameter rename or deletion would leave keyword arguments inside `{...}`
 * stale (e.g. `f"{f(a=1)}"`).
 */
export function findFStringCallWithIdentifier(
  text,
  mask,
  name,
  identifier,
  start = 0,
  end = text.length,
) {
  if (
    typeof text !== 'string' ||
    !mask ||
    typeof name !== 'string' ||
    !name ||
    typeof identifier !== 'string' ||
    !identifier
  ) {
    return -1;
  }
  const { from, to } = fstringClipRange(start, end, text.length);
  if (from >= to) return -1;
  const callPattern = new RegExp(`\\b${escapeRegExp(name)}\\s*\\(`);
  const idPattern = new RegExp(`\\b${escapeRegExp(identifier)}\\b`);
  for (const span of collectFStringSpans(text, mask)) {
    if (span.end <= from || span.start >= to) continue;
    if (span.contentEnd <= span.contentStart) continue;
    for (const range of fstringInterpolationRanges(text, span)) {
      const lo = Math.max(from, range.start);
      const hi = Math.min(to, range.end);
      if (lo >= hi) continue;
      const slice = text.slice(lo, hi);
      const callMatch = callPattern.exec(slice);
      if (callMatch && idPattern.test(slice)) return lo + callMatch.index;
    }
  }
  return -1;
}

/**
 * Offset of the first `{` belonging to an unclosed f-string interpolation, or
 * -1. This catches unsupported syntax such as same-quote nested f-strings
 * (`f"{d["k"]}"`) where the lexer's string boundaries expose interior text as
 * CODE; renames fail closed instead of rewriting string content.
 */
export function findUnclosedFStringInterpolation(text, mask) {
  if (typeof text !== 'string' || !mask) return -1;
  for (const span of collectFStringSpans(text, mask)) {
    const scan = fstringInterpolationScan(text, span);
    if (scan.unclosedAt >= 0) return scan.unclosedAt;
  }
  return -1;
}
