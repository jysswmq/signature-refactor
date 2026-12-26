/**
 * Offset-based text utilities shared by the parser and the edit planner.
 * No VS Code types here on purpose: everything is plain text + offsets so it can
 * be unit-tested with `node --test`.
 */

import { KIND } from './lex.js';

const WORD_RE = /[A-Za-z0-9_$]/;

/** @param {string|undefined} ch */
export function isWordChar(ch) {
  return ch !== undefined && WORD_RE.test(ch);
}

/**
 * Identifier touching `offset` (either starting there or ending there).
 * @param {string} text
 * @param {number} offset
 * @returns {{word: string, start: number, end: number}|null}
 */
export function findWordAt(text, offset) {
  if (offset < 0 || offset > text.length) return null;
  let start;
  let end;
  if (offset < text.length && isWordChar(text[offset])) {
    start = offset;
    end = offset + 1;
    while (start > 0 && isWordChar(text[start - 1])) start--;
    while (end < text.length && isWordChar(text[end])) end++;
  } else if (offset > 0 && isWordChar(text[offset - 1])) {
    start = offset - 1;
    end = offset;
    while (start > 0 && isWordChar(text[start - 1])) start--;
    while (end < text.length && isWordChar(text[end])) end++;
  } else {
    return null;
  }
  const word = text.slice(start, end);
  if (!/^[A-Za-z_$]/.test(word)) return null; // pure digits: not an identifier
  return { word, start, end };
}

/**
 * Trim whitespace (and trailing commas are NOT trimmed) inside [start, end).
 * @returns {{start: number, end: number, text: string}}
 */
export function trimRange(text, start, end) {
  let s = start;
  let e = end;
  while (s < e && /\s/.test(text[s])) s++;
  while (e > s && /\s/.test(text[e - 1])) e--;
  return { start: s, end: e, text: text.slice(s, e) };
}

/** Skip whitespace forward from `i`, not past `limit`. */
export function skipSpaceForward(text, i, limit = text.length) {
  let k = i;
  while (k < limit && /\s/.test(text[k])) k++;
  return k;
}

/** Skip whitespace backward from `i` (inclusive scan start), not past 0. */
export function skipSpaceBackward(text, i, limit = 0) {
  let k = i;
  while (k > limit && /\s/.test(text[k - 1])) k--;
  return k;
}

const PAIRS = { '(': ')', '[': ']', '{': '}', '<': '>' };

/**
 * Index of the bracket that closes the one at `openIndex`, or -1.
 * Skips comments and string literals via `mask`.
 */
export function matchClose(text, openIndex, mask, openChar = '(', closeChar = ')') {
  let depth = 0;
  for (let i = openIndex; i < text.length; i++) {
    if (mask[i] !== KIND.CODE) {
      // Jump over the whole non-code run for speed.
      let j = i;
      while (j < text.length && mask[j] !== KIND.CODE) j++;
      i = j - 1;
      continue;
    }
    const ch = text[i];
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** `matchClose` with inferred close char. */
export function matchPair(text, openIndex, mask) {
  const ch = text[openIndex];
  const close = PAIRS[ch];
  if (!close) return -1;
  return matchClose(text, openIndex, mask, ch, close);
}

/** Heuristic: does the `<` at `i` open a template-argument list? */
function angleOpens(text, i) {
  const prev = text[i - 1];
  const next = text[i + 1];
  const prevOk = prev !== undefined && (isWordChar(prev) || prev === ':' || prev === '>' || prev === ']');
  const nextOk = next !== undefined && (isWordChar(next) || next === ':' || next === '>' || next === '"');
  return prevOk && nextOk;
}

/**
 * Split a parameter list interior into chunks with one shared policy.
 *
 * Nested declarators (`int (*stage)(StageCallback, int)`) stay a single chunk:
 * `splitTopLevel` only breaks on commas outside (), [], {} and balanced <>
 * groups. Keeping this in one helper makes the parser, the editability probe
 * and the planner agree on chunk boundaries.
 *
 * @param {string} text
 * @param {Uint8Array} mask
 * @param {number} open  offset of `(`
 * @param {number} close offset of the matching `)`
 * @param {{angles?: boolean, dropTrailingEmpty?: boolean}} [options]
 *   `dropTrailingEmpty` is only used by Python: a trailing comma produces an
 *   empty final chunk that must not count as a parameter or argument.
 * @returns {{start: number, end: number}[]}
 */
export function splitParamListChunks(text, mask, open, close, { angles = true, dropTrailingEmpty = false } = {}) {
  if (
    !Number.isInteger(open) ||
    !Number.isInteger(close) ||
    open < 0 ||
    close <= open + 1 ||
    close > text.length
  ) {
    return [];
  }
  const chunks = splitTopLevel(text, open + 1, close, mask, { angles });
  if (dropTrailingEmpty) {
    while (chunks.length > 0) {
      const last = chunks[chunks.length - 1];
      let empty = true;
      for (let i = last.start; i < last.end; i++) {
        if (!/\s/.test(text[i])) {
          empty = false;
          break;
        }
      }
      if (!empty) break;
      chunks.pop();
    }
  }
  return chunks;
}

/**
 * Split [start, end) on top-level occurrences of `sep`.
 *
 * Respects (), [], {} always, and <> when `angles` is enabled and the angle
 * nesting turns out to be balanced (fallback to no-angle splitting otherwise,
 * which keeps lambda defaults and comparisons like `a < b ? 1 : 2` working).
 *
 * @returns {{start: number, end: number}[]} untrimmed chunk ranges
 */
export function splitTopLevel(text, start, end, mask, { sep = ',', angles = false } = {}) {
  const chunks = [];
  const walk = (useAngles) => {
    const out = [];
    let depth = 0;
    let angleDepth = 0;
    let chunkStart = start;
    for (let i = start; i < end; i++) {
      if (mask[i] !== KIND.CODE) {
        let j = i;
        while (j < end && mask[j] !== KIND.CODE) j++;
        i = j - 1;
        continue;
      }
      const ch = text[i];
      if (ch === '(' || ch === '[' || ch === '{') depth++;
      else if (ch === ')' || ch === ']' || ch === '}') {
        if (depth > 0) depth--;
      } else if (useAngles && depth === 0) {
        if (ch === '<' && angleOpens(text, i)) angleDepth++;
        else if (ch === '>' && angleDepth > 0) {
          angleDepth -= text[i + 1] === '>' && angleDepth > 1 ? 2 : 1;
          if (text[i + 1] === '>') i += 1;
        }
      }
      if (ch === sep && depth === 0 && angleDepth === 0) {
        out.push({ start: chunkStart, end: i });
        chunkStart = i + 1;
      }
    }
    out.push({ start: chunkStart, end });
    return { out, angleDepth };
  };

  const first = walk(angles);
  if (!angles || first.angleDepth === 0) chunks.push(...first.out);
  else chunks.push(...walk(false).out);
  return chunks;
}

/** Line start offsets for the whole document. */
export function lineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') starts.push(i + 1);
  }
  return starts;
}

/** 0-based line index of `offset`. */
export function lineAt(starts, offset) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** {line, character} both 0-based. */
export function positionAt(starts, offset) {
  const line = lineAt(starts, offset);
  return { line, character: offset - starts[line] };
}

/** Full text of the line containing `offset` plus its trimmed version. */
export function lineTextAt(text, starts, offset) {
  const line = lineAt(starts, offset);
  const start = starts[line];
  const end = line + 1 < starts.length ? starts[line + 1] - 1 : text.length;
  return { line, start, end, text: text.slice(start, end) };
}

/** Smallest enclosing [start,end) that contains both offsets. */
export function clampRange(start, end, limit) {
  return { start: Math.max(0, start), end: Math.min(limit, end) };
}

/** Apply a set of non-overlapping edits to a string (used by tests + previews). */
export function applyEdits(text, edits) {
  const sorted = [...edits].sort((a, b) => b.start - a.start);
  let out = text;
  for (const edit of sorted) {
    out = out.slice(0, edit.start) + edit.newText + out.slice(edit.end);
  }
  return out;
}

/** Throw if any two edits overlap — a hard invariant of the planner. */
export function assertDisjoint(edits) {
  const sorted = [...edits].sort((a, b) => a.start - b.start);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].start < sorted[i - 1].end) {
      throw new Error(
        `overlapping edits: [${sorted[i - 1].start},${sorted[i - 1].end}) vs [${sorted[i].start},${sorted[i].end})`,
      );
    }
  }
  return sorted;
}
