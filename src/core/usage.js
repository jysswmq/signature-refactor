/**
 * Parameter usage scanner.
 *
 * Deletion is only silent when the parameter is truly unused. This module does
 * a deliberately conservative token scan: comments and string literals are
 * skipped through the lexer mask, member accesses such as `obj.name` do not
 * count, and destructuring parameters are reported as uncertain because their
 * individual bindings cannot be traced reliably from plain text.
 */

import { KIND } from './lex.js';
import { lineAt, lineStarts } from './text.js';

const PATTERN_NOISE = new Set([
  'const',
  'let',
  'var',
  'true',
  'false',
  'null',
  'undefined',
  'this',
  'function',
  'return',
  'typeof',
  'instanceof',
  'new',
  'in',
  'of',
]);

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isMemberAccess(text, offset) {
  let i = offset - 1;
  while (i >= 0 && /\s/.test(text[i])) i -= 1;
  if (i < 0) return false;
  if (text[i] === '.' || text[i] === ':' || text[i] === '#') return true;
  return text[i] === '>' && text[i - 1] === '-';
}

/** Binding names of a destructuring/pattern parameter, best effort. */
function patternNames(fragment) {
  const names = [];
  const pattern = /[A-Za-z_$][\w$]*/g;
  let match;
  while ((match = pattern.exec(fragment)) !== null) {
    const name = match[0];
    if (PATTERN_NOISE.has(name)) continue;
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

/**
 * Find references to one parameter outside its own declaration.
 *
 * The scan covers the parameter list (so default-value dependencies are found)
 * and the body. A function declaration without a body only has the list.
 *
 * @param {string} text
 * @param {Uint8Array} mask
 * @param {import('./signature.js').FunctionModel} model
 * @param {number} paramIndex
 * @returns {{count:number, lines:number[], uncertain:boolean, names:string[]}}
 */
export function findParameterUsages(text, mask, model, paramIndex) {
  const empty = { count: 0, lines: [], uncertain: false, names: [] };
  if (!text || !mask || !model || !Array.isArray(model.params)) return empty;
  const index = Number(paramIndex);
  if (!Number.isInteger(index) || index < 0 || index >= model.params.length) return empty;
  const param = model.params[index];
  if (!param || !Number.isInteger(param.start) || !Number.isInteger(param.end)) return empty;

  const trimmedText = String(param.text || '').trim();
  const destructured =
    param.mode === 'pattern' ||
    (param.name === '' && (trimmedText.startsWith('[') || trimmedText.startsWith('{')));
  let names = [];
  if (destructured) {
    names = patternNames(text.slice(param.start, param.end));
  } else if (param.name) {
    names = [param.name];
  }
  names = names.filter((name) => /^[A-Za-z_$][\w$]*$/.test(name));
  if (names.length === 0) {
    return { count: 0, lines: [], uncertain: destructured, names: [] };
  }

  const ranges = [];
  const { paramListOpen, paramListClose, bodyStart, bodyEnd } = model;
  if (
    Number.isInteger(paramListOpen) &&
    Number.isInteger(paramListClose) &&
    paramListOpen >= 0 &&
    paramListClose > paramListOpen
  ) {
    ranges.push({ start: paramListOpen + 1, end: paramListClose });
  }
  if (Number.isInteger(bodyStart) && Number.isInteger(bodyEnd) && bodyStart >= 0 && bodyEnd > bodyStart) {
    ranges.push({ start: bodyStart, end: Math.min(bodyEnd + 1, text.length) });
  }

  const starts = lineStarts(text);
  const seenLines = new Set();
  let count = 0;
  for (const range of ranges) {
    for (const name of names) {
      const pattern = new RegExp(`(?<![\\w$])${escapeRegExp(name)}(?![\\w$])`, 'g');
      pattern.lastIndex = range.start;
      let match;
      while ((match = pattern.exec(text)) !== null) {
        if (match.index >= range.end) break;
        const offset = match.index;
        if (mask[offset] !== KIND.CODE) continue;
        // The parameter's own declarator and default value never count as a use.
        if (offset >= param.start && offset < param.end) continue;
        if (isMemberAccess(text, offset)) continue;
        count += 1;
        seenLines.add(lineAt(starts, offset) + 1);
      }
    }
  }

  return {
    count,
    lines: [...seenLines].sort((a, b) => a - b),
    uncertain: destructured,
    names,
  };
}
