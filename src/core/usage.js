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
import { findFStringInterpolationMatches } from './pyargs.js';
import { findDeclarations } from './signature.js';
import { findLinkedDeclarations } from './plan/planner.js';
import { langInfo } from './lang.js';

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

function isMemberAccess(text, offset, style) {
  let i = offset - 1;
  while (i >= 0 && /\s/.test(text[i])) i -= 1;
  if (i < 0) return false;
  if (text[i] === '.') return true;
  if (style === 'py') return false;
  if (text[i] === ':' || text[i] === '#') return true;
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

  const primaryNames = names;
  /**
   * Python same-scope linked declarations (e.g. repeated `def` in if/else
   * branches) share the renamed/deleted parameter slot; scan their bodies too
   * so deletion confirmation and usage counts cover them.
   * @type {{sourceModel:any, names:string[], param:any}[]}
   */
  const sources = [{ sourceModel: model, names: primaryNames, param }];
  let uncertain = destructured;
  if (model.style === 'py') {
    try {
      const all = findDeclarations(text, mask, langInfo('python'), model.name);
      const { linked } = findLinkedDeclarations(model, all);
      for (const decl of linked) {
        const linkedParam = Array.isArray(decl.params) ? decl.params[index] : null;
        if (!linkedParam || !linkedParam.name) continue;
        if (!/^[A-Za-z_$][\w$]*$/.test(linkedParam.name)) continue;
        if (linkedParam.mode === 'pattern') uncertain = true;
        sources.push({
          sourceModel: decl,
          names: [linkedParam.name],
          param: linkedParam,
        });
      }
    } catch {
      /* linked discovery is best-effort; the primary declaration always counts */
    }
  }

  const rangesFor = (sourceModel) => {
    const ranges = [];
    const { paramListOpen, paramListClose, bodyStart, bodyEnd } = sourceModel;
    if (sourceModel.style === 'py') {
      // Python annotations and default values evaluate in the enclosing scope,
      // so only the function body counts as parameter usage.
      if (
        Number.isInteger(bodyStart) &&
        Number.isInteger(bodyEnd) &&
        bodyStart >= 0 &&
        bodyEnd > bodyStart
      ) {
        ranges.push({ start: bodyStart, end: Math.min(bodyEnd, text.length) });
      }
    } else {
      if (
        Number.isInteger(paramListOpen) &&
        Number.isInteger(paramListClose) &&
        paramListOpen >= 0 &&
        paramListClose > paramListOpen
      ) {
        ranges.push({ start: paramListOpen + 1, end: paramListClose });
      }
      if (
        Number.isInteger(bodyStart) &&
        Number.isInteger(bodyEnd) &&
        bodyStart >= 0 &&
        bodyEnd > bodyStart
      ) {
        ranges.push({ start: bodyStart, end: Math.min(bodyEnd + 1, text.length) });
      }
    }
    return ranges;
  };

  const starts = lineStarts(text);
  const seenLines = new Set();
  let count = 0;
  for (const source of sources) {
    const ranges = rangesFor(source.sourceModel);
    for (const range of ranges) {
      for (const name of source.names) {
        const pattern = new RegExp(`(?<![\\w$])${escapeRegExp(name)}(?![\\w$])`, 'g');
        pattern.lastIndex = range.start;
        let match;
        while ((match = pattern.exec(text)) !== null) {
          if (match.index >= range.end) break;
          const offset = match.index;
          if (mask[offset] !== KIND.CODE) continue;
          // The parameter's own declarator and default value never count as a use.
          if (
            Number.isInteger(source.param.start) &&
            Number.isInteger(source.param.end) &&
            offset >= source.param.start &&
            offset < source.param.end
          ) {
            continue;
          }
          if (isMemberAccess(text, offset, source.sourceModel.style)) continue;
          count += 1;
          seenLines.add(lineAt(starts, offset) + 1);
        }
      }
    }

    // f-string expressions are masked STRING as a whole; scan their `{...}`
    // interpolations explicitly so a parameter used only there still counts as
    // used (deletion then asks for confirmation instead of silently breaking it).
    if (source.sourceModel.style === 'py') {
      for (const range of ranges) {
        for (const name of source.names) {
          for (const offset of findFStringInterpolationMatches(
            text,
            mask,
            name,
            range.start,
            range.end,
          )) {
            if (
              Number.isInteger(source.param.start) &&
              Number.isInteger(source.param.end) &&
              offset >= source.param.start &&
              offset < source.param.end
            ) {
              continue;
            }
            if (isMemberAccess(text, offset, source.sourceModel.style)) continue;
            count += 1;
            seenLines.add(lineAt(starts, offset) + 1);
          }
        }
      }
    }
  }

  return {
    count,
    lines: [...seenLines].sort((a, b) => a - b),
    uncertain,
    names: primaryNames,
  };
}
