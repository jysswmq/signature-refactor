/**
 * Edit planner.
 *
 * Turns a *desired* signature (name / return type / ordered parameter list) into
 * a set of non-overlapping text edits on the original document. The hard part is
 * that the same document region can be affected several times at once:
 *
 *   - the parameter list is rebuilt when parameters are reordered,
 *   - a nested call like `f(f(1, 2), 3)` must be rewritten inside-out,
 *   - parameter renames and type changes live *inside* both of the above.
 *
 * To stay correct, edits are expressed as a tree: `atom` nodes (small
 * replacements) and `list` nodes (a rebuilt comma separated list with a
 * permutation). Rendering the tree yields one flat edit per top-level node, so
 * the result is guaranteed to be disjoint and can be applied in a single
 * `WorkspaceEdit` / single undo step.
 */

import {
  supportsParameterAddition,
  supportsParameterDefaults,
  validateExpressionText,
  validateTypeText,
  isValidIdentifier,
} from './lang.js';
import { KIND } from './lex.js';
import { spellType } from './ctype.js';
import { analyzeAt } from './signature.js';
import { t as m } from '../i18n.js';
import {
  assertDisjoint,
  lineStarts,
  lineTextAt,
  splitParamListChunks,
  trimRange,
} from './text.js';

const IDENTITY = (order) => order.every((value, index) => value === index);

/** Survivor ids are still in declaration order (deletion alone does not reorder). */
function isMonotonicOrder(order) {
  for (let index = 1; index < order.length; index++) {
    if (order[index] <= order[index - 1]) return false;
  }
  return true;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collapse(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/\s+/g, ' ')
    .trim();
}

/** Is the last parameter a variadic pack? */
export function isVariadic(model) {
  const last = model.params[model.params.length - 1];
  if (!last) return false;
  return last.variadic || last.type === '...' || /\.\.\.\s*$/.test(last.type);
}

/**
 * Report which signature fields can be mapped back to exact source tokens.
 *
 * This is deliberately based on the original declarator spans, never on the
 * expanded typedef view. An unlocatable function name is the only condition
 * that makes the whole panel read-only; everything else is decided per field.
 *
 * @param {import('./signature.js').FunctionModel} model
 * @param {string} text
 * @param {Uint8Array} [mask]
 */
export function describeEditable(model, text, mask) {
  const result = {
    name: false,
    paramNames: [],
    paramTypes: [],
    deletable: [],
    reorder: false,
    returnType: false,
    structureOnly: true,
  };
  if (!model || typeof text !== 'string' || !Array.isArray(model.params)) return result;

  result.name =
    Number.isInteger(model.nameStart) &&
    Number.isInteger(model.nameEnd) &&
    model.nameStart >= 0 &&
    model.nameEnd > model.nameStart &&
    model.nameEnd <= text.length &&
    text.slice(model.nameStart, model.nameEnd) === model.name;

  for (const param of model.params) {
    const id = param.index;
    let nameOk = false;
    if (param.mode !== 'pattern') {
      if (param.name) {
        nameOk =
          Number.isInteger(param.nameStart) &&
          Number.isInteger(param.nameEnd) &&
          param.nameStart >= 0 &&
          param.nameEnd > param.nameStart &&
          param.nameEnd <= text.length &&
          text.slice(param.nameStart, param.nameEnd) === param.name;
      } else {
        nameOk =
          Number.isInteger(param.nameInsertPos) &&
          param.nameInsertPos >= 0 &&
          param.nameInsertPos <= text.length;
      }
    }
    result.paramNames[id] = nameOk;

    let typeOk = false;
    if (!param.typeSynthetic) {
      if (!param.type) {
        typeOk =
          (Number.isInteger(param.nameInsertPos) && param.nameInsertPos >= 0) ||
          (model.style === 'ts' &&
            Number.isInteger(param.nameStart) &&
            param.nameStart >= 0);
      } else {
        typeOk =
          Number.isInteger(param.typeStart) &&
          Number.isInteger(param.typeEnd) &&
          param.typeStart >= 0 &&
          param.typeEnd >= param.typeStart &&
          param.typeEnd <= text.length &&
          collapse(text.slice(param.typeStart, param.typeEnd)) === collapse(param.type);
      }
    }
    result.paramTypes[id] = typeOk;
  }

  const returnType = model.returnType || {};
  if (returnType.synthetic) {
    result.returnType = false;
  } else if (!collapse(returnType.text)) {
    result.returnType = model.syntax !== 'constructor';
  } else {
    result.returnType =
      Number.isInteger(returnType.start) &&
      Number.isInteger(returnType.end) &&
      returnType.start >= 0 &&
      returnType.end >= returnType.start &&
      returnType.end <= text.length &&
      collapse(text.slice(returnType.start, returnType.end)) === collapse(returnType.text);
  }

  const open = model.paramListOpen;
  const close = model.paramListClose;
  if (
    Number.isInteger(open) &&
    Number.isInteger(close) &&
    open >= 0 &&
    close > open &&
    close <= text.length
  ) {
    if (model.params.length === 0) {
      result.reorder = true;
    } else if (mask) {
      const chunks = splitParamListChunks(text, mask, open, close).filter((chunk) => {
        const trimmed = trimRange(text, chunk.start, chunk.end);
        return trimmed.start < trimmed.end;
      });
      result.reorder = chunks.length === model.params.length;
      if (result.reorder) {
        result.deletable = model.params.map((param, index) => {
          const chunk = chunks[index];
          return Boolean(
            chunk &&
              Number.isInteger(param.start) &&
              Number.isInteger(param.end) &&
              param.start >= chunk.start &&
              param.end <= chunk.end,
          );
        });
      }
    }
  }

  result.structureOnly = !result.name;
  return result;
}

/**
 * Can this parameter be removed safely? Removal rewrites the same parameter
 * list as a reorder, so both the list mapping and the function name must be
 * writable.
 */
export function canDeleteParameter(model, text, mask, editable, paramIndex) {
  if (!model || !Array.isArray(model.params)) return false;
  const index = Number(paramIndex);
  if (!Number.isInteger(index) || index < 0 || index >= model.params.length) return false;
  const info = editable || describeEditable(model, text, mask);
  if (!info || info.structureOnly || !info.reorder) return false;
  if (!info.deletable || info.deletable[index] !== true) return false;
  if (!mask) return false;
  const open = model.paramListOpen;
  const close = model.paramListClose;
  if (
    !Number.isInteger(open) ||
    !Number.isInteger(close) ||
    open < 0 ||
    close <= open + 1 ||
    close > text.length
  ) {
    return false;
  }
  const chunks = splitParamListChunks(text, mask, open, close);
  if (chunks.length !== model.params.length) return false;
  const param = model.params[index];
  const chunk = chunks[index];
  return Boolean(
    chunk &&
      Number.isInteger(param.start) &&
      Number.isInteger(param.end) &&
      param.start >= chunk.start &&
      param.end <= chunk.end,
  );
}

/**
 * Can a new parameter be appended to this list? Additions reuse the list
 * rebuild, so the existing parameter list must map one-to-one to source chunks.
 * Empty `()` and the C/C++ `(void)` sentinel are handled separately.
 */
export function canAddParameter(model, text, mask, editable, info) {
  if (!model || !Array.isArray(model.params) || !mask || !info) return false;
  if (!supportsParameterAddition(info)) return false;
  const edit = editable || describeEditable(model, text, mask);
  if (!edit || edit.structureOnly || !edit.reorder) return false;
  const open = model.paramListOpen;
  const close = model.paramListClose;
  if (
    !Number.isInteger(open) ||
    !Number.isInteger(close) ||
    open < 0 ||
    close <= open ||
    close > text.length
  ) {
    return false;
  }
  if (model.params.length === 0) {
    const trimmed = trimRange(text, open + 1, close);
    if (trimmed.start >= trimmed.end) return true;
    if (trimmed.text === 'void') return true;
    // Comment-only parameter lists can be extended without losing the comment.
    let hasCode = false;
    for (let i = open + 1; i < close; i++) {
      if (mask[i] === KIND.CODE && !/\s/.test(text[i])) {
        hasCode = true;
        break;
      }
    }
    return !hasCode;
  }
  const chunks = splitParamListChunks(text, mask, open, close);
  if (chunks.length !== model.params.length) return false;
  for (let index = 0; index < model.params.length; index++) {
    const param = model.params[index];
    const chunk = chunks[index];
    if (
      !chunk ||
      !Number.isInteger(param.start) ||
      !Number.isInteger(param.end) ||
      param.start < chunk.start ||
      param.end > chunk.end
    ) {
      return false;
    }
  }
  return true;
}

/* ------------------------------------------------------------------ */
/* list nodes                                                          */
/* ------------------------------------------------------------------ */

/** Indentation of the line that follows a line comment, when one exists. */
function followingLineIndent(text, from, limit) {
  let i = from;
  while (i < limit && (text[i] === ' ' || text[i] === '\t' || text[i] === '\r')) i += 1;
  if (text[i] !== '\n') return '';
  i += 1;
  const start = i;
  while (i < limit && (text[i] === ' ' || text[i] === '\t')) i += 1;
  return text.slice(start, i);
}

/** Read one comment token at `start`. Assumes the mask already says COMMENT. */
function readCommentToken(text, start, end) {
  if (text.startsWith('//', start)) {
    let stop = start;
    while (stop < end && text[stop] !== '\n' && text[stop] !== '\r') stop++;
    return { start, end: stop, line: true, text: text.slice(start, stop) };
  }
  if (text.startsWith('/*', start)) {
    const close = text.indexOf('*/', start + 2);
    const stop = close >= 0 && close + 2 <= end ? close + 2 : end;
    return { start, end: stop, line: false, text: text.slice(start, stop) };
  }
  // Defensive: the mask said COMMENT but the token shape is unknown. Keeping it
  // inside the item text is always safer than dropping it.
  return { start, end, line: false, text: text.slice(start, end) };
}

/**
 * Split a list chunk into layout whitespace, boundary comments and the code
 * core. Comments that sit *between* code tokens stay inside the core: moving
 * them together with the token is exactly what a reorder should do.
 */
function splitChunk(text, mask, chunk) {
  let first = chunk.start;
  while (first < chunk.end && mask[first] !== KIND.COMMENT && /\s/.test(text[first])) first++;
  const lead = text.slice(chunk.start, first);

  const leading = [];
  let cursor = first;
  while (cursor < chunk.end) {
    while (cursor < chunk.end && /\s/.test(text[cursor])) cursor++;
    if (cursor >= chunk.end || mask[cursor] !== KIND.COMMENT) break;
    let token = readCommentToken(text, cursor, chunk.end);
    if (token.line) token = { ...token, indent: followingLineIndent(text, token.end, chunk.end) };
    leading.push(token);
    cursor = Math.max(token.end, cursor + 1);
  }
  const coreStart = cursor;

  let endWs = chunk.end;
  while (endWs > coreStart && /\s/.test(text[endWs - 1])) endWs--;
  const trailing = [];
  // Scan backwards over whitespace *and* comment characters so several
  // whitespace-separated trailing comments are all captured, not just the
  // last contiguous comment token.
  let back = endWs;
  while (back > coreStart) {
    if (/\s/.test(text[back - 1]) || mask[back - 1] === KIND.COMMENT) {
      back -= 1;
      continue;
    }
    break;
  }
  if (back < endWs) {
    let scan = back;
    while (scan < endWs) {
      while (scan < endWs && /\s/.test(text[scan])) scan += 1;
      if (scan >= endWs) break;
      if (mask[scan] !== KIND.COMMENT) break;
      let token = readCommentToken(text, scan, endWs);
      if (token.line) token = { ...token, indent: followingLineIndent(text, token.end, chunk.end) };
      trailing.push(token);
      scan = Math.max(token.end, scan + 1);
    }
  }
  let coreEnd = back;
  while (coreEnd > coreStart && /\s/.test(text[coreEnd - 1])) coreEnd--;

  // A line comment owns its line break. Keeping the whitespace that followed
  // it would put a stray newline in the position layout when the parameter
  // moves elsewhere.
  const hasLineComment = trailing.some((comment) => comment.line);
  return {
    lead,
    leading,
    coreStart,
    coreEnd,
    trailing,
    trail: hasLineComment ? '' : text.slice(endWs, chunk.end),
  };
}

function hasComment(mask, start, end) {
  if (!mask) return false;
  for (let i = start; i < end; i++) if (mask[i] === KIND.COMMENT) return true;
  return false;
}

/**
 * Attribute boundary comments of every non-empty chunk to the parameter they
 * logically belong to. Returns `null` when a chunk has no code core.
 *
 * Kept separate from `makeListRegion` so verification can tell which comments
 * belong to the parameters that were just deleted.
 */
function attributeListEntries(text, mask, chunks) {
  const entries = [];
  for (let position = 0; position < chunks.length; position++) {
    const chunk = chunks[position];
    const trimmed = trimRange(text, chunk.start, chunk.end);
    if (trimmed.start >= trimmed.end) continue;
    const split = splitChunk(text, mask, chunk);
    if (split.coreStart >= split.coreEnd) return null;

    const entry = {
      item: { start: split.coreStart, end: split.coreEnd },
      lead: split.lead,
      trail: split.trail,
      before: [],
      after: [],
      afterComma: [],
    };

    if (split.leading.length > 0) {
      if (position === 0) {
        // Comments after `(` always introduce the first parameter.
        entry.before.push(...split.leading);
      } else {
        const first = split.leading[0];
        const last = split.leading[split.leading.length - 1];
        const startsOnCommaLine = !text.slice(chunk.start, first.start).includes('\n');
        const coreOnSameLine = !text.slice(last.end, split.coreStart).includes('\n');
        // A comment on the comma line belongs to the previous parameter only
        // when it is followed by a line break before the code. Any comment
        // group that starts on its own line, or leads directly into code on the
        // same line, travels with the parameter it precedes.
        if (!startsOnCommaLine || coreOnSameLine) {
          entry.before.push(...split.leading);
        } else {
          const previous = entries[entries.length - 1];
          if (!previous) return null;
          previous.afterComma.push(...split.leading);
        }
      }
    }

    // Trailing comments always travel with the parameter they follow. The
    // renderer is responsible for placing the comma before a line comment and
    // putting the closing parenthesis on its own line.
    entry.after.push(...split.trailing);
    entries.push(entry);
  }
  return entries;
}

/** Indentation of the last line of a whitespace run. */
function lastLineIndent(whitespace) {
  const nl = whitespace.lastIndexOf('\n');
  return nl >= 0 ? whitespace.slice(nl + 1) : whitespace;
}

/** Leading whitespace of the line that contains `offset`. */
function lineIndentAt(text, offset) {
  let start = Math.max(0, Math.min(offset, text.length));
  while (start > 0 && text[start - 1] !== '\n') start -= 1;
  let end = start;
  while (end < text.length && (text[end] === ' ' || text[end] === '\t')) end += 1;
  return text.slice(start, end);
}

/**
 * Replacement text when an *empty* list (`()`, `(void)` or a comment-only
 * list) gains literal entries. Comments are kept, never commented out.
 */
function emptyListInsertionText(text, open, close, joined) {
  const trimmed = text.slice(open + 1, close).trim();
  if (trimmed === '' || trimmed === 'void') return joined;
  if (trimmed.includes('//')) {
    return `${trimmed}\n${lineIndentAt(text, close)}${joined}`;
  }
  return `${trimmed} ${joined}`;
}

/**
 * Declarator text for a parameter that does not exist in the original list.
 * Appended parameters always follow the language's own spelling.
 */
function formatAddedParameter(param, model) {
  const name = String(param.name === undefined || param.name === null ? '' : param.name).trim();
  const type = String(param.type === undefined || param.type === null ? '' : param.type).trim();
  const defaultValue = String(
    param.defaultValue === undefined || param.defaultValue === null ? '' : param.defaultValue,
  ).trim();
  const core =
    model.style === 'ts'
      ? `${name}${type ? `: ${type}` : ''}`
      : `${type}${/[&*]$/.test(type) ? '' : ' '}${name}`.trim();
  return defaultValue ? `${core} = ${defaultValue}` : core;
}

/**
 * Build the entries of a comma separated list (parameter list or argument list).
 * `leads`/`trails` keep the whitespace of each *position*, so a reordered
 * multi-line list keeps its indentation exactly.
 *
 * Comments are handled separately: a boundary comment belongs to a parameter,
 * not to a position, so it travels with that parameter through `order`.
 *
 * With `options.partial` the order is a strict subset of the chunks (parameter
 * deletion). The removed slots disappear while surviving parameters keep their
 * comment attribution, which is computed from the full original list first.
 * @returns {{region: any, reason: null}|{region: null, reason: string}}
 */
function makeListRegionPlain(text, mask, open, close, chunks, order, options = {}) {
  const partial = options.partial === true;
  if (!Array.isArray(chunks) || !Array.isArray(order)) {
    return { region: null, reason: 'chunks' };
  }
  if (chunks.length === 0) return { region: null, reason: 'chunks' };
  if (partial) {
    if (order.length === 0 || order.length > chunks.length) {
      return { region: null, reason: 'chunks' };
    }
  } else if (chunks.length !== order.length) {
    return { region: null, reason: 'chunks' };
  }
  if (
    !Number.isInteger(open) ||
    !Number.isInteger(close) ||
    open < 0 ||
    close > text.length ||
    close <= open + 1
  ) {
    return { region: null, reason: 'chunks' };
  }
  const seen = new Set();
  for (const chunk of chunks) {
    if (
      !chunk ||
      !Number.isInteger(chunk.start) ||
      !Number.isInteger(chunk.end) ||
      chunk.start < open + 1 ||
      chunk.end > close ||
      chunk.start > chunk.end
    ) {
      return { region: null, reason: 'chunks' };
    }
  }
  for (const source of order) {
    if (!Number.isInteger(source) || source < 0 || source >= chunks.length || seen.has(source)) {
      return { region: null, reason: 'chunks' };
    }
    seen.add(source);
  }
  if (!partial && IDENTITY(order)) return { region: null, reason: 'identity' };

  const items = [];
  const leads = [];
  const trails = [];
  for (const chunk of chunks) {
    const trimmed = trimRange(text, chunk.start, chunk.end);
    if (trimmed.start >= trimmed.end) continue;
    items.push({ start: trimmed.start, end: trimmed.end });
    leads.push(text.slice(chunk.start, trimmed.start));
    trails.push(text.slice(trimmed.end, chunk.end));
  }
  if (items.length === 0 || items.length !== chunks.length) {
    return { region: null, reason: 'chunks' };
  }

  if (!hasComment(mask, open + 1, close)) {
    if (!partial) {
      return {
        region: { kind: 'list', start: open + 1, end: close, items, leads, trails, order },
        reason: null,
      };
    }
    // Layout slots are positional, comments are not. Deleting a parameter
    // inherits the opening/closing layout of the original endpoints so the
    // rebuilt list never starts with a stray comma separator.
    const openingLead = leads[0];
    const finalTrail = trails[trails.length - 1];
    const remappedItems = order.map((source) => items[source]);
    const remappedLeads = order.map((_, position) => (position === 0 ? openingLead : leads[position]));
    const remappedTrails = order.map((_, position) =>
      position === order.length - 1 ? finalTrail : trails[position],
    );
    return {
      region: {
        kind: 'list',
        start: open + 1,
        end: close,
        items: remappedItems,
        leads: remappedLeads,
        trails: remappedTrails,
        order: remappedItems.map((_, position) => position),
      },
      reason: null,
    };
  }

  // Slow path: attribute boundary comments to parameters.
  const attributed = attributeListEntries(text, mask, chunks);
  if (!attributed) return { region: null, reason: 'comments' };
  let entries = attributed;
  if (entries.length !== chunks.length) return { region: null, reason: 'chunks' };

  let finalOrder = order;
  if (partial) {
    const originalEntries = entries;
    const openingLead = originalEntries[0].lead;
    const finalTrail = originalEntries[originalEntries.length - 1].trail;
    entries = order.map((source, position) => ({
      ...originalEntries[source],
      lead: position === 0 ? openingLead : originalEntries[position].lead,
      trail:
        position === order.length - 1 ? finalTrail : originalEntries[position].trail,
    }));
    finalOrder = entries.map((_, position) => position);
  } else if (entries.length !== order.length) {
    return { region: null, reason: 'chunks' };
  }

  let probe = open + 1;
  while (probe < close && (text[probe] === ' ' || text[probe] === '\t' || text[probe] === '\r')) {
    probe += 1;
  }
  const closeIndent = lineIndentAt(text, close);
  let closeLineStart = close;
  while (closeLineStart > open && text[closeLineStart - 1] !== '\n') closeLineStart -= 1;
  const closeOnOwnLine = text.slice(closeLineStart, close).trim() === '';

  return {
    region: {
      kind: 'list',
      start: open + 1,
      end: close,
      items: entries.map((entry) => entry.item),
      leads: entries.map((entry) => entry.lead),
      trails: entries.map((entry) => entry.trail),
      decorations: entries.map((entry) => ({
        before: entry.before,
        after: entry.after,
        afterComma: entry.afterComma,
      })),
      order: finalOrder,
      closeIndent,
      closeOnOwnLine,
      multiline: text[probe] === '\n',
      itemIndent: lineIndentAt(text, entries[0].item.start) || closeIndent,
    },
    reason: null,
  };
}

/**
 * Dispatch between the unchanged reorder/delete renderer and the list builder
 * that can splice in literal entries (new parameters or new call arguments).
 */
function makeListRegion(text, mask, open, close, chunks, order, options = {}) {
  const extras = Array.isArray(options.extras) ? options.extras : [];
  if (extras.length === 0) return makeListRegionPlain(text, mask, open, close, chunks, order, options);
  return makeListRegionWithExtras(text, mask, open, close, chunks, order, extras, options);
}

/**
 * Rebuild a list that mixes original chunks with literal entries.
 *
 * Literal entries have no source range and no comments. Every original entry
 * keeps its attributed comments; appended entries receive a normal separator
 * and the original closing layout.
 */
function makeListRegionWithExtras(text, mask, open, close, chunks, order, extras, options = {}) {
  const partial = options.partial === true;
  if (!Array.isArray(chunks) || !Array.isArray(order) || chunks.length === 0) {
    return { region: null, reason: 'chunks' };
  }
  if (
    !Number.isInteger(open) ||
    !Number.isInteger(close) ||
    open < 0 ||
    close > text.length ||
    close <= open + 1
  ) {
    return { region: null, reason: 'chunks' };
  }
  for (const chunk of chunks) {
    if (
      !chunk ||
      !Number.isInteger(chunk.start) ||
      !Number.isInteger(chunk.end) ||
      chunk.start < open + 1 ||
      chunk.end > close ||
      chunk.start > chunk.end
    ) {
      return { region: null, reason: 'chunks' };
    }
  }
  for (const extra of extras) {
    if (!extra || typeof extra.text !== 'string' || extra.text.trim() === '') {
      return { region: null, reason: 'chunks' };
    }
    if (/[\r\n]/.test(extra.text)) return { region: null, reason: 'chunks' };
  }

  const totalSources = chunks.length + extras.length;
  const seen = new Set();
  for (const source of order) {
    if (
      !Number.isInteger(source) ||
      source < 0 ||
      source >= totalSources ||
      seen.has(source)
    ) {
      return { region: null, reason: 'chunks' };
    }
    seen.add(source);
  }
  if (partial) {
    if (order.length === 0 || order.length > totalSources) {
      return { region: null, reason: 'chunks' };
    }
  } else if (order.length !== totalSources) {
    return { region: null, reason: 'chunks' };
  }
  // New entries are never omitted: only original chunks may be deleted.
  for (let source = chunks.length; source < totalSources; source++) {
    if (!seen.has(source)) return { region: null, reason: 'chunks' };
  }

  const attributed = attributeListEntries(text, mask, chunks);
  if (!attributed) return { region: null, reason: 'comments' };
  if (attributed.length !== chunks.length) return { region: null, reason: 'chunks' };

  let probe = open + 1;
  while (probe < close && (text[probe] === ' ' || text[probe] === '\t' || text[probe] === '\r')) {
    probe += 1;
  }
  const closeIndent = lineIndentAt(text, close);
  let closeLineStart = close;
  while (closeLineStart > open && text[closeLineStart - 1] !== '\n') closeLineStart -= 1;
  const closeOnOwnLine = text.slice(closeLineStart, close).trim() === '';
  const multiline = text.slice(open + 1, close).includes('\n');
  const itemIndent = lineIndentAt(text, attributed[0].item.start) || closeIndent;

  const combined = attributed.slice();
  for (const extra of extras) {
    combined.push({
      item: { literal: true, text: extra.text.trim() },
      lead: '',
      trail: '',
      before: [],
      after: [],
      afterComma: [],
    });
  }

  const openingLead = attributed[0].lead;
  const finalTrail = attributed[attributed.length - 1].trail;
  const ordered = order.map((source, position) => {
    const entry = combined[source];
    const lead =
      position === 0
        ? openingLead
        : position < attributed.length
          ? attributed[position].lead
          : multiline
            ? `\n${itemIndent}`
            : ' ';
    const trail =
      position === order.length - 1
        ? finalTrail
        : position < attributed.length
          ? attributed[position].trail
          : '';
    return { ...entry, lead, trail };
  });

  return {
    region: {
      kind: 'list',
      start: open + 1,
      end: close,
      items: ordered.map((entry) => entry.item),
      leads: ordered.map((entry) => entry.lead),
      trails: ordered.map((entry) => entry.trail),
      decorations: ordered.map((entry) => ({
        before: entry.before,
        after: entry.after,
        afterComma: entry.afterComma,
      })),
      order: ordered.map((_, position) => position),
      closeIndent,
      closeOnOwnLine,
      multiline,
      itemIndent,
    },
    reason: null,
  };
}

/* ------------------------------------------------------------------ */
/* rendering                                                           */
/* ------------------------------------------------------------------ */

/**
 * @param {string} text
 * @param {{kind:string,start:number,end:number,newText?:string,items?:any[],order?:number[]}[]} nodes
 */
function renderTree(text, nodes) {
  const sorted = [...nodes].sort((a, b) => a.start - b.start || b.end - a.end);
  /** @type {any} */
  const root = { kind: 'root', start: 0, end: text.length, children: [] };
  const stack = [root];
  for (const node of sorted) {
    node.children = node.children || [];
    while (stack.length > 1) {
      const top = stack[stack.length - 1];
      if (node.start >= top.start && node.end <= top.end) break;
      stack.pop();
    }
    const parent = stack[stack.length - 1];
    parent.children.push(node);
    stack.push(node);
  }

  const renderSpan = (start, end, children) => {
    let out = '';
    let cursor = start;
    for (const child of children) {
      if (child.start > cursor) out += text.slice(cursor, child.start);
      out += renderNode(child);
      cursor = Math.max(cursor, child.end);
    }
    if (cursor < end) out += text.slice(cursor, end);
    return out;
  };

  /**
   * One parameter per line, used when the original list opened on a new line.
   * Positional whitespace is meaningless there; item-level indentation and
   * comment ownership give a stable, readable result.
   */
  const renderMultilineList = (node) => {
    const indent = node.itemIndent || '';
    const decorations = node.decorations || [];
    const total = node.items.length;
    let out = '';
    let lineStart = true;
    const write = (text) => {
      if (!text) return;
      if (lineStart) {
        out += indent;
        lineStart = false;
      }
      out += text;
    };
    const newline = () => {
      out += '\n';
      lineStart = true;
    };

    newline();
    for (let position = 0; position < total; position++) {
      const sourceId = node.order[position];
      const item = node.items[sourceId];
      const decoration = decorations[sourceId] || { before: [], after: [], afterComma: [] };

      for (const comment of decoration.before) {
        if (comment.line) {
          write(comment.text);
          newline();
        } else {
          write(`${comment.text} `);
        }
      }

      const inner = (node.children || []).filter(
        (child) => child.start >= item.start && child.end <= item.end,
      );
      write(item.literal ? item.text : renderSpan(item.start, item.end, inner));

      let commaPlaced = false;
      const placeComma = () => {
        if (!commaPlaced && position < total - 1) {
          write(',');
          commaPlaced = true;
        }
      };

      for (const comment of decoration.after) {
        if (comment.line) {
          placeComma();
          write(` ${comment.text}`);
          newline();
        } else {
          write(` ${comment.text}`);
        }
      }

      if (decoration.afterComma.length > 0) {
        if (position < total - 1) placeComma();
        for (const comment of decoration.afterComma) {
          if (comment.line) {
            write(` ${comment.text}`);
            newline();
          } else {
            write(` ${comment.text}`);
          }
        }
      }

      if (position < total - 1) {
        placeComma();
        if (!lineStart) newline();
      }
    }

    if (node.closeOnOwnLine || lineStart) {
      if (!lineStart) out += '\n';
      out += node.closeIndent || '';
    }
    return out;
  };

  const renderNode = (node) => {
    if (node.kind === 'atom') return node.newText;
    if (node.multiline && node.decorations) return renderMultilineList(node);
    const parts = [];
    const decorations = node.decorations;
    const total = node.items.length;
    const closeIndent = node.closeIndent || '';
    let commaEmitted = false;
    let suppressLead = false;
    let fallbackIndent = '';

    for (let position = 0; position < total; position++) {
      const sourceId = node.order[position];
      const item = node.items[sourceId];
      const decoration = decorations ? decorations[sourceId] : null;
      const previousDecoration =
        position > 0 && decorations ? decorations[node.order[position - 1]] : null;

      let lead = node.leads[position] || '';
      if (suppressLead) {
        lead = '';
        suppressLead = false;
      }
      if (position === 0 && decoration && decoration.before.length && !lead.includes('\n')) {
        // Moving a parameter to the front must not inherit the space that
        // separated it from the previous comma.
        lead = '';
      }
      const indent = lastLineIndent(lead) || fallbackIndent;

      if (position > 0 && !commaEmitted) parts.push(',');
      commaEmitted = false;

      if (previousDecoration && previousDecoration.afterComma.length > 0) {
        for (const comment of previousDecoration.afterComma) {
          if (comment.line) {
            const lineIndent = comment.indent !== undefined ? comment.indent : indent;
            parts.push(` ${comment.text}\n${lineIndent}`);
            lead = '';
          } else {
            parts.push(` ${comment.text}`);
          }
        }
      }

      let beforeText = lead;
      if (decoration && decoration.before.length > 0) {
        let text = lead;
        let beforeIndent = lastLineIndent(text) || fallbackIndent;
        for (const comment of decoration.before) {
          if (comment.line) {
            const lineStart = text.lastIndexOf('\n');
            const currentLine = text.slice(lineStart + 1);
            const lineIndent = comment.indent !== undefined ? comment.indent : beforeIndent;
            if (currentLine.trim() !== '') {
              text = `${text.replace(/[ \t]+$/, '')}\n${lineIndent}`;
            } else if (lineStart < 0) {
              text = `\n${lineIndent}`;
            }
            text += `${comment.text}\n${lineIndent}`;
          } else {
            text += `${comment.text} `;
          }
        }
        beforeText = text;
        lead = '';
      }
      parts.push(beforeText);
      fallbackIndent = '';

      const inner = (node.children || []).filter(
        (child) => child.start >= item.start && child.end <= item.end,
      );
      parts.push(item.literal ? item.text : renderSpan(item.start, item.end, inner));

      let skipTrail = false;
      if (decoration && decoration.after.length > 0) {
        const after = decoration.after;
        let firstLine = -1;
        for (let i = 0; i < after.length; i++) {
          if (after[i].line) {
            firstLine = i;
            break;
          }
        }
        const blocks = firstLine < 0 ? after : after.slice(0, firstLine);
        for (const comment of blocks) parts.push(` ${comment.text}`);

        if (firstLine >= 0) {
          const lineComments = after.slice(firstLine);
          // A line comment must come after the comma, and the next token must
          // start on a fresh line so the comment cannot swallow it.
          if (position < total - 1) {
            parts.push(',');
            commaEmitted = true;
            const nextLead = node.leads[position + 1] || '';
            const nextIndent = lastLineIndent(nextLead);
            let lineOpen = false;
            for (const comment of lineComments) {
              if (comment.line) {
                parts.push(` ${comment.text}\n${nextIndent}`);
                lineOpen = true;
              } else {
                parts.push(`${comment.text} `);
                lineOpen = false;
              }
            }
            if (!lineOpen) parts.push(`\n${nextIndent}`);
            suppressLead = true;
            fallbackIndent = nextIndent;
            skipTrail = true;
          } else {
            let lineOpen = false;
            for (const comment of lineComments) {
              if (comment.line) {
                parts.push(` ${comment.text}\n${closeIndent}`);
                lineOpen = true;
              } else {
                parts.push(`${comment.text} `);
                lineOpen = false;
              }
            }
            if (!lineOpen) parts.push(`\n${closeIndent}`);
            skipTrail = true;
          }
        }
      }
      if (!skipTrail) parts.push(node.trails[position]);
    }

    if (decorations && total > 0) {
      const last = decorations[node.order[total - 1]];
      if (last && last.afterComma.length > 0) {
        for (const comment of last.afterComma) {
          parts.push(` ${comment.text}`);
          if (comment.line) {
            const lineIndent = comment.indent !== undefined ? comment.indent : closeIndent;
            parts.push(`\n${lineIndent}`);
          }
        }
      }
    }

    return parts.join('');
  };

  const edits = [];
  for (const child of root.children) {
    edits.push({
      start: child.start,
      end: child.end,
      newText: child.kind === 'atom' ? child.newText : renderNode(child),
    });
  }
  return { edits, rendered: renderSpan(0, text.length, root.children) };
}

/* ------------------------------------------------------------------ */
/* call-site argument mapping                                          */
/* ------------------------------------------------------------------ */

/**
 * How would this call's arguments have to move? Removed parameters lose their
 * supplied argument; appended parameters receive explicit literal expressions
 * from `addedArgs` (never generated here) inserted before variadic extras;
 * extra variadic arguments survive unless `...` itself is removed.
 *
 * @param {string[]} [addedArgs] literal call arguments for appended parameters
 * @returns {{kind:'none'}|{kind:'skip',reason:string,detail:string}|{kind:'reorder',order:number[]}}
 */
export function mapCallArguments(model, site, permutation, removedParamIds = [], addedArgs = []) {
  const extras = Array.isArray(addedArgs)
    ? addedArgs
        .map((value) => String(value === undefined || value === null ? '' : value).trim())
        .filter((value) => value !== '')
    : [];
  const extraCount = extras.length;
  const paramCount = model.params.length;
  const argCount = site.args.length;
  const removed = new Set();
  if (Array.isArray(removedParamIds)) {
    for (const raw of removedParamIds) {
      const id = Number(raw);
      if (Number.isInteger(id) && id >= 0 && id < paramCount) removed.add(id);
    }
  }
  const variadicIndex = model.params.findIndex(
    (param) => param.variadic || param.type === '...' || /\.\.\.\s*$/.test(param.type),
  );
  const variadicRemoved = variadicIndex >= 0 && removed.has(variadicIndex);
  const variadic = variadicIndex >= 0 && !variadicRemoved;
  const fixedCount = variadic ? paramCount - 1 : paramCount;
  const newCount = Array.isArray(permutation) ? permutation.length : -1;

  if (paramCount === 0) {
    if (argCount > 0) {
      return { kind: 'skip', reason: 'no-params', detail: m('core.call.noParams') };
    }
    if (extraCount === 0) return { kind: 'none' };
    return { kind: 'reorder', order: extras.map((_, index) => index) };
  }
  if (!variadic && !variadicRemoved && argCount > paramCount) {
    return {
      kind: 'skip',
      reason: 'arg-count',
      detail: m('core.call.tooManyArgs', { argCount, paramCount }),
    };
  }
  if (variadic && argCount < fixedCount) {
    return {
      kind: 'skip',
      reason: 'arg-count',
      detail: m('core.call.tooFewArgs', { argCount, fixedCount }),
    };
  }
  if (newCount !== paramCount - removed.size) {
    return {
      kind: 'skip',
      reason: 'partial-args',
      detail: m('core.call.partialArgs', { provided: Math.min(argCount, paramCount) }),
    };
  }
  if (extraCount > 0) {
    // A call that still relies on default arguments cannot receive appended
    // arguments: the literal would bind to the first missing parameter.
    const required = variadic ? fixedCount : paramCount;
    if (argCount < required) {
      return {
        kind: 'skip',
        reason: 'partial-args',
        detail: m('core.call.addBlocked', { provided: argCount }),
      };
    }
  }
  if (newCount === 0) {
    // Every fixed survivor is gone. Literals replace the old list entirely.
    if (extraCount > 0) {
      return { kind: 'reorder', order: extras.map((_, index) => argCount + index) };
    }
    if (argCount === 0) return { kind: 'none' };
    return { kind: 'reorder', order: [] };
  }

  const provided = Math.min(argCount, paramCount);
  /** @type {number[]} */
  const order = [];
  if (variadic) {
    // Fixed survivors keep their positional arguments, the appended literals
    // go right after them, then the variadic's own argument (if supplied) and
    // finally the extra pack arguments.
    for (const source of permutation) {
      if (!Number.isInteger(source) || source < 0 || source >= paramCount) {
        return {
          kind: 'skip',
          reason: 'partial-args',
          detail: m('core.call.partialArgs', { provided }),
        };
      }
      if (source === variadicIndex) continue;
      order.push(source);
    }
    for (let index = 0; index < extraCount; index++) order.push(argCount + index);
    if (argCount > fixedCount) {
      order.push(fixedCount);
      for (let position = paramCount; position < argCount; position++) order.push(position);
    }
    return IDENTITY(order) && order.length === argCount && extraCount === 0
      ? { kind: 'none' }
      : { kind: 'reorder', order };
  }

  for (let position = 0; position < newCount; position++) {
    const source = permutation[position];
    if (!Number.isInteger(source) || source < 0 || source >= paramCount) {
      return {
        kind: 'skip',
        reason: 'partial-args',
        detail: m('core.call.partialArgs', { provided }),
      };
    }
    if (source < provided) {
      order.push(source);
      continue;
    }
    // A parameter without a supplied argument may only trail the call. If a
    // later survivor still has an argument, the call cannot be mapped.
    for (let rest = position + 1; rest < newCount; rest++) {
      if (permutation[rest] < provided) {
        return {
          kind: 'skip',
          reason: 'partial-args',
          detail: m('core.call.partialArgs', { provided }),
        };
      }
    }
    break;
  }
  for (let index = 0; index < extraCount; index++) order.push(argCount + index);
  if (!variadicRemoved) {
    for (let position = paramCount; position < argCount; position++) order.push(position);
  }

  return order.length === argCount && IDENTITY(order)
    ? { kind: 'none' }
    : { kind: 'reorder', order };
}

/* ------------------------------------------------------------------ */
/* call-site-only planner (project layer)                              */
/* ------------------------------------------------------------------ */

/**
 * Build the edits for a file that only *calls* the edited function.
 *
 * `buildPlan` owns the declaration and therefore rebuilds + verifies it. A
 * remote file has no declaration to touch: this helper reuses the same
 * `mapCallArguments` / `makeListRegion` / `renderTree` machinery and rewrites
 * only the call sites. It deliberately never renames arbitrary occurrences of
 * the function name in the remote file (no `&name`, no other declarations);
 * only the `name(...)` sites listed in `sites` are renamed.
 *
 * The caller is expected to have run `buildPlan` for the declaration first.
 * This function only guards the shape of `edited`, not parameter names/types.
 *
 * @param {Object} input
 * @param {string} input.text
 * @param {Uint8Array} input.mask
 * @param {any} input.info
 * @param {import('./signature.js').FunctionModel} input.model
 * @param {{name:string, returnType:string, params:{id:number,name:string,type:string,defaultValue?:string,callArg?:string}[], removed?:number[]}} input.edited
 * @param {import('./callsites.js').CallSite[]} input.sites
 * @param {{applyRecursivelyToCalls?:boolean, excludedCallSites?:number[]}} [input.options]
 * @returns {{ok:boolean, errors:{message:string}[], edits:{start:number,end:number,newText:string}[], previews:any[], renderedText:string, stats:any}}
 */
export function buildCallSitePlan(input) {
  const { text, mask, info, model, edited, sites } = input;
  const options = input.options || {};
  const originalParams = model.params;
  const paramCount = originalParams.length;

  /** @type {{message:string}[]} */
  const errors = [];
  const failure = () => ({
    ok: false,
    errors,
    edits: [],
    previews: [],
    renderedText: text,
    stats: {
      nameChanged: false,
      paramOrderChanged: false,
      totalCalls: sites.length,
      reorderedCalls: 0,
      renamedCalls: 0,
      skippedCalls: 0,
      excludedCalls: 0,
      editCount: 0,
      changed: false,
    },
  });
  const inconsistent = () => {
    errors.push({ message: m('core.plan.inconsistentParams') });
    return failure();
  };

  const removedParams = new Set();
  if (Array.isArray(edited.removed)) {
    for (const raw of edited.removed) {
      const id = Number(raw);
      if (!Number.isInteger(id) || id < 0 || id >= paramCount) return inconsistent();
      removedParams.add(id);
    }
  }

  const permutation = [];
  /** @type {any[]} */
  const addedParams = [];
  const seenIds = new Set();
  for (const param of Array.isArray(edited.params) ? edited.params : []) {
    const id = param ? param.id : undefined;
    if (!Number.isInteger(id)) return inconsistent();
    if (id < 0) {
      addedParams.push(param);
      continue;
    }
    if (id >= paramCount || seenIds.has(id) || removedParams.has(id)) return inconsistent();
    seenIds.add(id);
    permutation.push(id);
  }
  if (permutation.length + removedParams.size !== paramCount) return inconsistent();

  const nameChanged = edited.name !== model.name;
  const applyToCalls = options.applyRecursivelyToCalls !== false;
  const excludedSites = new Set();
  if (Array.isArray(options.excludedCallSites)) {
    for (const raw of options.excludedCallSites) {
      const id = Number(raw);
      if (Number.isInteger(id) && id >= 0 && id < sites.length) excludedSites.add(id);
    }
  }

  const previews = [];
  /** @type {any[]} */
  const nodes = [];
  const atomKeys = new Set();
  const addAtom = (start, end, newText) => {
    const key = `${start}:${end}`;
    if (atomKeys.has(key)) return;
    atomKeys.add(key);
    nodes.push({ kind: 'atom', start, end, newText });
  };

  let callArgsForAdditions = [];
  {
    let lastProvided = -1;
    const values = addedParams.map((param, position) => {
      const callArg = String(param.callArg || '').trim();
      const defaultValue = String(param.defaultValue || '').trim();
      if (callArg !== '') {
        lastProvided = position;
        return callArg;
      }
      return defaultValue;
    });
    if (lastProvided >= 0 && values.slice(0, lastProvided + 1).every((value) => value !== '')) {
      callArgsForAdditions = values.slice(0, lastProvided + 1);
    }
  }

  const stats = {
    nameChanged,
    paramOrderChanged: !isMonotonicOrder(permutation),
    totalCalls: sites.length,
    reorderedCalls: 0,
    renamedCalls: 0,
    skippedCalls: 0,
    excludedCalls: 0,
    editCount: 0,
    changed: false,
  };

  const starts = lineStarts(text);
  for (const site of sites) {
    const id = site.index;
    const mapped = mapCallArguments(model, site, permutation, [...removedParams], callArgsForAdditions);
    const line = lineTextAt(text, starts, site.nameStart);
    const before = collapse(text.slice(site.nameStart, site.closeParen + 1));
    const renamedText = nameChanged
      ? collapse(`${edited.name}${before.slice(model.name.length)}`)
      : before;

    let region = null;
    let regionReason = null;
    if (mapped.kind === 'reorder' && applyToCalls) {
      if (site.args.length === 0 && callArgsForAdditions.length > 0) {
        region = {
          kind: 'atom',
          start: site.openParen + 1,
          end: site.closeParen,
          newText: emptyListInsertionText(
            text,
            site.openParen,
            site.closeParen,
            callArgsForAdditions.join(', '),
          ),
        };
      } else if (mapped.order.length === 0) {
        region = { kind: 'atom', start: site.openParen + 1, end: site.closeParen, newText: '' };
      } else if (site.chunks.length !== site.args.length) {
        regionReason = 'chunks';
      } else {
        const totalSources = site.chunks.length + callArgsForAdditions.length;
        const listResult = makeListRegion(
          text,
          mask,
          site.openParen,
          site.closeParen,
          site.chunks,
          mapped.order,
          {
            partial: mapped.order.length < totalSources,
            extras: callArgsForAdditions.map((value) => ({ text: value })),
          },
        );
        region = listResult ? listResult.region : null;
        regionReason = listResult ? listResult.reason : 'chunks';
      }
    }

    const selectable = nameChanged || Boolean(region);
    const row = { id, line: line.line + 1, selected: true, selectable };

    if (selectable && excludedSites.has(id)) {
      stats.excludedCalls++;
      previews.push({
        ...row,
        status: 'excluded',
        selected: false,
        before,
        after: before,
        detail: m('core.plan.excludedCall'),
        code: 'excluded',
      });
      continue;
    }

    if (nameChanged) addAtom(site.nameStart, site.nameEnd, edited.name);

    if (mapped.kind === 'skip') {
      if (nameChanged) {
        stats.renamedCalls++;
        previews.push({
          ...row,
          status: 'renamed',
          before,
          after: renamedText,
          detail: mapped.detail,
          code: 'renamed',
        });
      } else {
        stats.skippedCalls++;
        previews.push({
          ...row,
          status: 'skipped',
          before,
          after: before,
          detail: mapped.detail,
          code: mapped.reason,
        });
      }
      continue;
    }
    if (mapped.kind === 'none') {
      if (nameChanged) {
        stats.renamedCalls++;
        previews.push({
          ...row,
          status: 'renamed',
          before,
          after: renamedText,
          detail: '',
          code: 'renamed',
        });
      } else {
        previews.push({
          ...row,
          status: 'unchanged',
          before,
          after: before,
          detail: '',
          code: 'none',
        });
      }
      continue;
    }

    if (!applyToCalls) {
      if (nameChanged) {
        stats.renamedCalls++;
        previews.push({
          ...row,
          status: 'renamed',
          before,
          after: renamedText,
          detail: m('core.plan.callsDisabled'),
          code: 'renamed',
        });
      } else {
        stats.skippedCalls++;
        previews.push({
          ...row,
          status: 'skipped',
          before,
          after: before,
          detail: m('core.plan.callsDisabled'),
          code: 'disabled',
        });
      }
      continue;
    }

    if (!region) {
      const commentUnsafe = regionReason === 'comments' || regionReason === 'comment-ambiguous';
      const detail = commentUnsafe ? m('core.plan.reorderCommentUnsafe') : m('core.plan.reorderUnsafe');
      if (nameChanged) {
        stats.renamedCalls++;
        previews.push({
          ...row,
          status: 'renamed',
          before,
          after: renamedText,
          detail,
          code: 'renamed',
        });
      } else {
        stats.skippedCalls++;
        previews.push({
          ...row,
          status: 'unchanged',
          before,
          after: before,
          detail,
          code: regionReason,
        });
      }
      continue;
    }

    nodes.push(region);
    stats.reorderedCalls++;
    previews.push({
      ...row,
      status: 'reordered',
      before,
      after: collapse(`${edited.name}(${renderTree(text, [region]).edits[0].newText})`),
      detail: '',
      code: 'reorder',
    });
  }

  const rendered = renderTree(text, nodes);
  assertDisjoint(rendered.edits);
  stats.editCount = rendered.edits.length;
  stats.changed = rendered.edits.length > 0;
  return {
    ok: true,
    errors: [],
    edits: rendered.edits,
    previews,
    renderedText: rendered.rendered,
    stats,
  };
}

/* ------------------------------------------------------------------ */
/* main planner                                                        */
/* ------------------------------------------------------------------ */

/**
 * @param {Object} input
 * @param {string} input.text
 * @param {Uint8Array} input.mask
 * @param {import('./lang.js').langInfo extends never ? never : any} input.info
 * @param {import('./signature.js').FunctionModel} input.model
 * @param {{name:string, returnType:string, params:{id:number,name:string,type:string,defaultValue?:string,callArg?:string}[], removed?:number[]}} input.edited
 *   Negative `id`s mark parameters appended to the fixed list; they may carry
 *   `defaultValue` (languages with default arguments) and `callArg` (the exact
 *   expression inserted at every call site; required without a default).
 * @param {import('./callsites.js').CallSite[]} input.sites
 * @param {string} [input.langId] language id used to re-parse the rendered text
 * @param {ReturnType<typeof describeEditable>} [input.editable]
 * @param {{applyRecursivelyToCalls?:boolean, maxImpactItems?:number, excludedCallSites?:number[]}} [input.options]
 */
export function buildPlan(input) {
  const { text, mask, info, model, edited, sites } = input;
  const options = input.options || {};
  const editable = input.editable || describeEditable(model, text, mask);

  /** @type {{message:string, field?:string}[]} */
  const errors = [];
  /** @type {{message:string}[]} */
  const warnings = [];

  const originalParams = model.params;
  const paramCount = originalParams.length;

  /* ----- validate the requested shape ---------------------------- */

  if (model.syntax === 'constructor' && edited.name !== model.name) {
    errors.push({ message: m('core.plan.constructorRename'), field: 'name' });
  }

  if (!isValidIdentifier(edited.name, info)) {
    errors.push({
      message: m('core.plan.invalidName', {
        name: edited.name,
        lang: info.label,
        reserved: info.reserved.has(edited.name) ? m('core.plan.reservedSuffix') : '',
      }),
      field: 'name',
    });
  }

  if (model.syntax !== 'constructor' && edited.returnType.trim() === '' && model.returnType.text.trim() !== '') {
    errors.push({ message: m('core.plan.returnTypeEmpty'), field: 'returnType' });
  }
  if (edited.returnType.trim() !== '' && edited.returnType.trim() !== model.returnType.text.trim()) {
    const typeError = validateTypeText(edited.returnType);
    if (typeError) errors.push({ message: m('core.plan.returnTypePrefix', { message: typeError }), field: 'returnType' });
  }

  const removedParams = new Set();
  if (Array.isArray(edited.removed)) {
    for (const raw of edited.removed) {
      const id = Number(raw);
      if (!Number.isInteger(id) || id < 0 || id >= paramCount || removedParams.has(id)) {
        errors.push({ message: m('core.plan.inconsistentParams') });
        return { ok: false, errors, warnings, edits: [], previews: [], stats: emptyStats() };
      }
      removedParams.add(id);
    }
  }

  const seenIds = new Set();
  const permutation = [];
  /** @type {any[]} */
  const addedParams = [];
  const addedIds = new Set();
  let additionsOpen = false;
  let variadicSeen = false;
  for (const param of edited.params) {
    const id = param.id;
    if (!Number.isInteger(id)) {
      errors.push({ message: m('core.plan.inconsistentParams') });
      return { ok: false, errors, warnings, edits: [], previews: [], stats: emptyStats() };
    }
    if (id < 0) {
      additionsOpen = true;
      if (variadicSeen) {
        // A variadic parameter is always last; nothing may be appended after it.
        errors.push({ message: m('core.plan.addOrder'), field: 'params' });
      }
      if (addedIds.has(id)) {
        errors.push({ message: m('core.plan.inconsistentParams') });
        return { ok: false, errors, warnings, edits: [], previews: [], stats: emptyStats() };
      }
      addedIds.add(id);
      addedParams.push(param);
      continue;
    }
    if (id >= paramCount || seenIds.has(id) || removedParams.has(id)) {
      errors.push({ message: m('core.plan.inconsistentParams') });
      return { ok: false, errors, warnings, edits: [], previews: [], stats: emptyStats() };
    }
    const original = originalParams[id];
    const variadicTail =
      original.variadic || original.type === '...' || /\.\.\.\s*$/.test(original.type);
    if (additionsOpen) {
      // A new parameter is appended to the fixed list, i.e. before a trailing
      // variadic. That variadic is the only survivor allowed after one.
      if (!variadicTail || param !== edited.params[edited.params.length - 1]) {
        errors.push({ message: m('core.plan.addOrder'), field: 'params' });
      }
    }
    if (variadicTail) variadicSeen = true;
    seenIds.add(id);
    permutation.push(id);
  }
  if (permutation.length + removedParams.size !== paramCount) {
    errors.push({ message: m('core.plan.paramCountMismatch') });
    return { ok: false, errors, warnings, edits: [], previews: [], stats: emptyStats() };
  }

  // Only declarations whose *name token* cannot be located stay fully
  // read-only. A function-pointer return type is handled per field instead.
  const requestedChange =
    edited.name !== model.name ||
    edited.returnType.trim() !== model.returnType.text.trim() ||
    removedParams.size > 0 ||
    addedParams.length > 0 ||
    !isMonotonicOrder(permutation) ||
    edited.params.some((param) => {
      if (param.id < 0) return true;
      const original = originalParams[param.id];
      return (
        param.name.trim() !== original.name.trim() ||
        param.type.trim() !== original.type.trim()
      );
    });
  if (editable.structureOnly && requestedChange) {
    errors.push({ message: m('core.plan.structuredReadOnly') });
    return { ok: false, errors, warnings, edits: [], previews: [], stats: emptyStats() };
  }

  /** final names, used for duplicate detection */
  const finalNames = new Map();
  for (const param of edited.params) {
    if (param.id < 0) continue;
    const original = originalParams[param.id];
    const name = param.name.trim();
    const type = param.type.trim();
    if (name !== '' && !isValidIdentifier(name, info)) {
      errors.push({
        message: m('core.plan.invalidParamName', {
          name,
          lang: info.label,
          reserved: info.reserved.has(name) ? m('core.plan.reservedSuffix') : '',
        }),
      });
    }
    if (name !== '' && name === edited.name) {
      errors.push({ message: m('core.plan.paramSameAsFunction', { name }) });
    }
    if (name !== '' && finalNames.has(name)) {
      errors.push({ message: m('core.plan.duplicateParam', { name }) });
    }
    finalNames.set(name, true);

    if (type !== original.type.trim() && original.typeSynthetic) {
      errors.push({
        message: m('core.plan.nestedTypeEdit', { param: original.name || original.index + 1 }),
      });
    } else if (type !== original.type.trim()) {
      if (type === '' && original.type.trim() !== '') {
        errors.push({
          message: m('core.plan.paramTypeEmpty', { param: original.name || original.index + 1 }),
        });
      } else if (type !== '') {
        const typeError = validateTypeText(type);
        if (typeError) {
          errors.push({
            message: m('core.plan.paramTypeError', {
              param: name || original.name || original.index + 1,
              message: typeError,
            }),
          });
        }
      }
    }
  }

  // Reordering must not move a required parameter behind a defaulted one:
  // C++ and TypeScript reject such a signature. The check only runs when the
  // order actually changed, so an already-unusual source file can still be
  // renamed or extended without unrelated errors. A trailing variadic pack is
  // exempt (defaults may precede `...` / `...rest`).
  if (!isMonotonicOrder(permutation) && supportsParameterDefaults(info)) {
    let defaulted = false;
    for (const id of permutation) {
      const original = originalParams[id];
      if (!original) continue;
      if (original.variadic || original.type === '...' || /\.\.\.\s*$/.test(original.type)) {
        continue;
      }
      const hasDefault =
        String(original.defaultValue || '').trim() !== '' || original.optional === true;
      if (hasDefault) {
        defaulted = true;
      } else if (defaulted) {
        errors.push({
          message: m('core.plan.defaultOrder', { name: original.name || original.index + 1 }),
          field: 'params',
        });
        break;
      }
    }
  }

  // Appended parameters never generate placeholder values: a parameter without
  // a default must bring its explicit call-site expression, and defaults must
  // stay trailing (they cannot be followed by a required parameter).
  let sawDefault = permutation.some((id) => {
    const original = originalParams[id];
    return String(original.defaultValue || '').trim() !== '' || original.optional === true;
  });
  for (const added of addedParams) {
    const name = String(added.name === undefined || added.name === null ? '' : added.name).trim();
    const type = String(added.type === undefined || added.type === null ? '' : added.type).trim();
    const defaultValue = String(
      added.defaultValue === undefined || added.defaultValue === null ? '' : added.defaultValue,
    ).trim();
    const callArg = String(
      added.callArg === undefined || added.callArg === null ? '' : added.callArg,
    ).trim();

    if (name === '') {
      errors.push({ message: m('core.plan.addNameEmpty'), field: 'params' });
    } else {
      if (!isValidIdentifier(name, info)) {
        errors.push({
          message: m('core.plan.invalidParamName', {
            name,
            lang: info.label,
            reserved: info.reserved.has(name) ? m('core.plan.reservedSuffix') : '',
          }),
          field: 'params',
        });
      }
      if (name === edited.name) {
        errors.push({ message: m('core.plan.paramSameAsFunction', { name }), field: 'params' });
      }
      if (finalNames.has(name)) {
        errors.push({ message: m('core.plan.duplicateParam', { name }), field: 'params' });
      }
    }
    finalNames.set(name, true);

    if (info.style === 'cpp' && type === '') {
      errors.push({ message: m('core.plan.addTypeEmpty', { param: name || '?' }), field: 'params' });
    }
    if (type !== '') {
      const typeError = validateTypeText(type);
      if (typeError) {
        errors.push({
          message: m('core.plan.paramTypeError', { param: name || '?', message: typeError }),
          field: 'params',
        });
      }
    }

    if (defaultValue !== '') {
      if (!supportsParameterDefaults(info)) {
        errors.push({
          message: m('core.plan.addDefaultUnsupported', { lang: info.label }),
          field: 'params',
        });
      } else {
        const exprError = validateExpressionText(defaultValue);
        if (exprError) {
          errors.push({ message: m('core.plan.addDefaultError', { message: exprError }), field: 'params' });
        }
      }
      sawDefault = true;
    } else if (sawDefault) {
      errors.push({ message: m('core.plan.addDefaultOrder', { name: name || '?' }), field: 'params' });
    }

    if (callArg !== '') {
      const exprError = validateExpressionText(callArg);
      if (exprError) {
        errors.push({
          message: m('core.plan.addCallArgError', { param: name || '?', message: exprError }),
          field: 'params',
        });
      }
    } else if (defaultValue === '') {
      errors.push({ message: m('core.plan.addCallArgRequired', { name: name || '?' }), field: 'params' });
    }
  }

  const variadicParam = originalParams.findIndex((param) => param.variadic || param.type === '...');
  if (
    variadicParam >= 0 &&
    !removedParams.has(variadicParam) &&
    permutation[permutation.length - 1] !== variadicParam
  ) {
    errors.push({ message: m('core.plan.variadicLast') });
  }

  const stats = emptyStats();
  const orderChanged = !isMonotonicOrder(permutation);
  const listRebuilt = orderChanged || removedParams.size > 0 || addedParams.length > 0;
  stats.paramOrderChanged = orderChanged;
  stats.paramsRemoved = removedParams.size;
  stats.paramsAdded = addedParams.length;
  stats.nameChanged = edited.name !== model.name;
  stats.returnTypeChanged = edited.returnType.trim() !== model.returnType.text.trim();

  // Call sites the user explicitly unchecked. Ids are the stable `site.index`
  // values from `findCallSites`. An excluded site is left completely untouched:
  // both its argument order and its function-name token stay as written.
  const excludedCallSites = new Set();
  if (Array.isArray(options.excludedCallSites)) {
    for (const raw of options.excludedCallSites) {
      const id = Number(raw);
      if (Number.isInteger(id) && id >= 0 && id < sites.length) excludedCallSites.add(id);
    }
  }
  const excludedCallNameStarts = new Set();
  for (const site of sites) {
    if (excludedCallSites.has(site.index)) excludedCallNameStarts.add(site.nameStart);
  }

  /* ----- per-field safety ---------------------------------------- */

  if (stats.nameChanged && !editable.name) {
    errors.push({ message: m('core.plan.nameUnsafe'), field: 'name' });
  }
  if (stats.returnTypeChanged && !editable.returnType) {
    errors.push({ message: m('core.plan.returnTypeUnsafe'), field: 'returnType' });
  }
  for (const param of edited.params) {
    if (param.id < 0) continue;
    const original = originalParams[param.id];
    const nameUnsafe =
      param.name.trim() !== original.name.trim() && !editable.paramNames[param.id];
    const typeUnsafe =
      param.type.trim() !== original.type.trim() &&
      !original.typeSynthetic &&
      !editable.paramTypes[param.id];
    if (nameUnsafe || typeUnsafe) {
      errors.push({
        message: m('core.plan.paramUnsafe', {
          param: original.name || original.index + 1,
        }),
        field: 'params',
      });
    }
  }
  if (addedParams.length > 0 && !canAddParameter(model, text, mask, editable, info)) {
    errors.push({ message: m('core.plan.addUnsafe'), field: 'params' });
  }
  if (listRebuilt && !editable.reorder) {
    errors.push({
      message:
        removedParams.size > 0
          ? m('core.plan.deleteUnsafe')
          : addedParams.length > 0
            ? m('core.plan.addUnsafe')
            : m('core.plan.reorderUnsafe'),
      field: 'params',
    });
  }

  /** @type {any[]} */
  const nodes = [];
  const atomKeys = new Set();
  const addAtom = (start, end, newText) => {
    const key = `${start}:${end}`;
    if (atomKeys.has(key)) return;
    atomKeys.add(key);
    nodes.push({ kind: 'atom', start, end, newText });
  };

  /* ----- function name ------------------------------------------- */

  if (stats.nameChanged) {
    if (editable.name) {
      addAtom(model.nameStart, model.nameEnd, edited.name.trim());
    }
    const pattern = new RegExp(`\\b${escapeRegExp(model.name)}\\b`, 'g');
    let match;
    while ((match = pattern.exec(text)) !== null) {
      if (mask[match.index] !== KIND.CODE) continue;
      if (excludedCallNameStarts.has(match.index)) continue;
      addAtom(match.index, match.index + model.name.length, edited.name);
    }
  }

  /* ----- parameter renames --------------------------------------- */

  const scanStart = Math.min(model.headStart, model.nameStart);
  const scanEnd = model.bodyEnd > 0 ? model.bodyEnd : model.headEnd;

  for (const param of edited.params) {
    if (param.id < 0) continue; // additions have no original spans to update
    const original = originalParams[param.id];
    const oldName = original.name;
    const newName = param.name.trim();
    if (oldName === newName || oldName === '') {
      if (newName !== '' && oldName === '') {
        // give a previously unnamed parameter a name
        const needsSpace = original.nameInsertPos > 0 && !/\s/.test(text[original.nameInsertPos - 1]);
        addAtom(original.nameInsertPos, original.nameInsertPos, `${needsSpace ? ' ' : ''}${newName}`);
        stats.renamedParams++;
      }
      continue;
    }
    if (newName === '') continue; // clearing a name is ignored on purpose

    if (editable.paramNames[param.id]) {
      addAtom(original.nameStart, original.nameEnd, newName);
    }

    const pattern = new RegExp(`\\b${escapeRegExp(oldName)}\\b`, 'g');
    pattern.lastIndex = scanStart;
    let match;
    let did = 0;
    while ((match = pattern.exec(text)) !== null && match.index < scanEnd) {
      if (mask[match.index] !== KIND.CODE) continue;
      if (match.index >= model.nameStart && match.index < model.nameEnd) continue;
      const before = text[match.index - 1];
      const before2 = text[match.index - 2];
      if (before === '.' || before === ':') continue; // member access / qualification
      if (before === '>' && before2 === '-') continue; // ->
      addAtom(match.index, match.index + oldName.length, newName);
      did++;
    }
    if (did > 0) stats.renamedParams++;
  }

  /* ----- parameter types ----------------------------------------- */

  for (const param of edited.params) {
    if (param.id < 0) continue; // additions are written by the list rebuild
    const original = originalParams[param.id];
    const newType = param.type.trim();
    if (newType === original.type.trim()) continue;
    if (newType === '') continue; // removing a type is not supported
    if (!editable.paramTypes[param.id]) continue; // reported above; never guess spans
    if (original.type !== '') {
      addAtom(original.typeStart, original.typeEnd, newType);
    } else if (model.style === 'ts' && original.nameStart >= 0) {
      // JS parameter without an annotation: add `: T` after the name
      addAtom(original.nameEnd, original.nameEnd, `: ${newType}`);
    } else {
      addAtom(original.nameInsertPos, original.nameInsertPos, `${newType} `);
    }
    stats.retypedParams++;
  }

  /* ----- return type --------------------------------------------- */

  if (stats.returnTypeChanged && editable.returnType) {
    const newReturnType = edited.returnType.trim();
    if (model.returnType.text !== '') {
      addAtom(model.returnType.start, model.returnType.end, newReturnType);
    } else if (model.syntax !== 'constructor' && model.style === 'ts') {
      addAtom(model.returnType.start, model.returnType.start, `: ${newReturnType}`);
    } else if (model.syntax !== 'constructor') {
      addAtom(model.nameStart, model.nameStart, `${newReturnType} `);
    }
  }

  /* ----- parameter list rebuild (reorder / deletion) -------------- */

  const listUnsafeMessage = (commentUnsafe) => {
    if (removedParams.size > 0) {
      return commentUnsafe ? m('core.plan.deleteCommentUnsafe') : m('core.plan.deleteUnsafe');
    }
    if (addedParams.length > 0) {
      return commentUnsafe ? m('core.plan.addCommentUnsafe') : m('core.plan.addUnsafe');
    }
    return commentUnsafe ? m('core.plan.reorderCommentUnsafe') : m('core.plan.reorderUnsafe');
  };

  let listBlocked = false;
  if (listRebuilt) {
    listBlocked = true;
    if (editable.reorder && model.paramListOpen >= 0) {
      const addedText = addedParams.map((param) => formatAddedParameter(param, model));
      if (paramCount === 0) {
        // `()` and the C/C++ `(void)` sentinel have no chunks to reconcile.
        if (addedText.length > 0) {
          addAtom(
            model.paramListOpen + 1,
            model.paramListClose,
            emptyListInsertionText(text, model.paramListOpen, model.paramListClose, addedText.join(', ')),
          );
          listBlocked = false;
        }
      } else {
        const paramChunks = splitParamListChunks(
          text,
          mask,
          model.paramListOpen,
          model.paramListClose,
        );
        if (paramChunks.length !== paramCount) {
          errors.push({ message: listUnsafeMessage(false), field: 'params' });
        } else {
          // Combined source indices: original chunks keep their parameter id,
          // literal entries follow them in the order the user added them.
          const combinedOrder = [];
          let addedOffset = 0;
          for (const param of edited.params) {
            combinedOrder.push(param.id >= 0 ? param.id : paramCount + addedOffset++);
          }
          if (permutation.length === 0 && addedText.length === 0) {
            addAtom(model.paramListOpen + 1, model.paramListClose, '');
            listBlocked = false;
          } else {
            const result = makeListRegion(
              text,
              mask,
              model.paramListOpen,
              model.paramListClose,
              paramChunks,
              combinedOrder,
              {
                partial: removedParams.size > 0,
                extras: addedText.map((value) => ({ text: value })),
              },
            );
            if (result && result.region) {
              nodes.push(result.region);
              listBlocked = false;
            } else {
              const reason = result ? result.reason : 'chunks';
              const commentUnsafe = reason === 'comments' || reason === 'comment-ambiguous';
              errors.push({ message: listUnsafeMessage(commentUnsafe), field: 'params' });
            }
          }
        }
      }
    }
  }

  /* ----- call sites ---------------------------------------------- */

  const applyToCalls = options.applyRecursivelyToCalls !== false;
  const starts = lineStarts(text);
  const previews = [];
  stats.totalCalls = sites.length;
  const listUnsafeDetail = listUnsafeMessage(false);
  const listCommentUnsafeDetail = listUnsafeMessage(true);

  // Literal call arguments for the appended parameters: everything up to the
  // last parameter that has an explicit call-site expression. A defaulted gap
  // is filled with its own default expression (passing it is equivalent).
  let callArgsForAdditions = [];
  {
    let lastProvided = -1;
    const values = addedParams.map((param, position) => {
      const callArg = String(param.callArg || '').trim();
      const defaultValue = String(param.defaultValue || '').trim();
      if (callArg !== '') {
        lastProvided = position;
        return callArg;
      }
      return defaultValue;
    });
    if (lastProvided >= 0 && values.slice(0, lastProvided + 1).every((value) => value !== '')) {
      callArgsForAdditions = values.slice(0, lastProvided + 1);
    }
  }

  for (const site of sites) {
    const id = site.index;
    const mapped = mapCallArguments(model, site, permutation, [...removedParams], callArgsForAdditions);
    const line = lineTextAt(text, starts, site.nameStart);
    const before = collapse(text.slice(site.nameStart, site.closeParen + 1));
    const renamedText = stats.nameChanged
      ? collapse(`${edited.name}${before.slice(model.name.length)}`)
      : before;

    // Build the rebuilt argument region up-front: whether it can be built
    // also determines if this row is worth showing a checkbox for.
    let region = null;
    let regionReason = null;
    if (mapped.kind === 'reorder' && !listBlocked && applyToCalls) {
      if (site.args.length === 0 && callArgsForAdditions.length > 0) {
        // `f()` gains its first arguments; comments inside the parentheses win.
        region = {
          kind: 'atom',
          start: site.openParen + 1,
          end: site.closeParen,
          newText: emptyListInsertionText(
            text,
            site.openParen,
            site.closeParen,
            callArgsForAdditions.join(', '),
          ),
        };
      } else if (mapped.order.length === 0) {
        region = {
          kind: 'atom',
          start: site.openParen + 1,
          end: site.closeParen,
          newText: '',
        };
      } else if (site.chunks.length !== site.args.length) {
        // Empty/trailing chunks cannot be addressed by argument index.
        regionReason = 'chunks';
      } else {
        const totalSources = site.chunks.length + callArgsForAdditions.length;
        const listResult = makeListRegion(
          text,
          mask,
          site.openParen,
          site.closeParen,
          site.chunks,
          mapped.order,
          {
            partial: mapped.order.length < totalSources,
            extras: callArgsForAdditions.map((value) => ({ text: value })),
          },
        );
        region = listResult ? listResult.region : null;
        regionReason = listResult ? listResult.reason : 'chunks';
      }
    }

    const selectable = stats.nameChanged || Boolean(region);
    const row = {
      id,
      line: line.line + 1,
      selected: true,
      selectable,
    };

    if (selectable && excludedCallSites.has(id)) {
      stats.excludedCalls++;
      previews.push({
        ...row,
        status: 'excluded',
        selected: false,
        before,
        after: before,
        detail: m('core.plan.excludedCall'),
        code: 'excluded',
      });
      continue;
    }

    if (mapped.kind === 'skip') {
      if (stats.nameChanged) {
        stats.renamedCalls++;
        previews.push({
          ...row,
          status: 'renamed',
          before,
          after: renamedText,
          detail: mapped.detail,
          code: 'renamed',
        });
      } else {
        stats.skippedCalls++;
        previews.push({
          ...row,
          status: 'skipped',
          before,
          after: before,
          detail: mapped.detail,
          code: mapped.reason,
        });
      }
      continue;
    }
    if (mapped.kind === 'none') {
      if (stats.nameChanged) {
        stats.renamedCalls++;
        previews.push({
          ...row,
          status: 'renamed',
          before,
          after: renamedText,
          detail: '',
          code: 'renamed',
        });
      } else {
        previews.push({
          ...row,
          status: 'unchanged',
          before,
          after: before,
          detail: '',
          code: 'none',
        });
      }
      continue;
    }

    if (listBlocked) {
      if (stats.nameChanged) {
        stats.renamedCalls++;
        previews.push({
          ...row,
          status: 'renamed',
          before,
          after: renamedText,
          detail: listUnsafeDetail,
          code: 'renamed',
        });
      } else {
        stats.skippedCalls++;
        previews.push({
          ...row,
          status: 'skipped',
          before,
          after: before,
          detail: listUnsafeDetail,
          code: 'declaration-unsafe',
        });
      }
      continue;
    }

    if (!applyToCalls) {
      if (stats.nameChanged) {
        stats.renamedCalls++;
        previews.push({
          ...row,
          status: 'renamed',
          before,
          after: renamedText,
          detail: m('core.plan.callsDisabled'),
          code: 'renamed',
        });
      } else {
        stats.skippedCalls++;
        previews.push({
          ...row,
          status: 'skipped',
          before,
          after: before,
          detail: m('core.plan.callsDisabled'),
          code: 'disabled',
        });
      }
      continue;
    }

    if (!region) {
      const commentUnsafe = regionReason === 'comments' || regionReason === 'comment-ambiguous';
      const detail = commentUnsafe ? listCommentUnsafeDetail : listUnsafeDetail;
      if (stats.nameChanged) {
        stats.renamedCalls++;
        previews.push({
          ...row,
          status: 'renamed',
          before,
          after: renamedText,
          detail,
          code: 'renamed',
        });
      } else {
        stats.skippedCalls++;
        previews.push({
          ...row,
          status: 'unchanged',
          before,
          after: before,
          detail,
          code: regionReason,
        });
      }
      continue;
    }

    nodes.push(region);
    stats.reorderedCalls++;
    previews.push({
      ...row,
      status: 'reordered',
      before,
      after: collapse(`${edited.name}(${renderTree(text, [region]).edits[0].newText})`),
      detail: '',
      code: 'reorder',
    });
  }

  if (stats.skippedCalls > 0) {
    warnings.push({
      message: m('core.plan.skippedCalls', { count: stats.skippedCalls }),
    });
  }
  if (stats.excludedCalls > 0) {
    warnings.push({
      message: m('core.plan.excludedCalls', { count: stats.excludedCalls }),
    });
  }

  if (errors.length > 0) {
    return { ok: false, errors, warnings, edits: [], previews, stats };
  }

  /* ----- render --------------------------------------------------- */

  let edits;
  let newText;
  try {
    const rendered = renderTree(text, nodes);
    edits = rendered.edits;
    newText = rendered.rendered;
    assertDisjoint(edits);
  } catch (error) {
    return {
      ok: false,
      errors: [{ message: m('core.plan.internalError', { message: error.message }) }],
      warnings,
      edits: [],
      previews,
      stats,
    };
  }

  const verification = verifyRendered({
    originalText: text,
    newText,
    edits,
    model,
    edited,
    info,
    langId: input.langId || (info && info.id),
    mask,
    paramReordered: stats.paramOrderChanged,
    removedParamIds: [...removedParams],
  });
  if (!verification.ok) {
    errors.push({
      message: m('core.plan.verifyFailed', {
        reason: m(`core.plan.verify.${verification.reason}`),
      }),
    });
    stats.editCount = 0;
    stats.changed = false;
    return {
      ok: false,
      errors,
      warnings,
      edits: [],
      previews,
      stats,
      signatureBefore: previewSignature(model, identityEdited(model)),
      signaturePreview: previewSignature(model, edited),
    };
  }

  stats.editCount = edits.length;
  stats.changed = edits.length > 0;

  return {
    ok: true,
    errors,
    warnings,
    edits,
    newText,
    previews,
    stats,
    signatureBefore: previewSignature(model, identityEdited(model)),
    signaturePreview: previewSignature(model, edited),
  };
}

function identityEdited(model) {
  return {
    name: model.name,
    returnType: model.returnType.text,
    params: model.params.map((param) => ({
      id: param.index,
      name: param.name,
      type: param.type,
    })),
  };
}

/**
 * Re-parse the rendered text and check that the requested signature actually
 * landed at the expected offset.
 *
 * The mask for `newText` is ALWAYS regenerated inside `analyzeAt`; the original
 * analysis mask is deliberately not accepted here because its indices are stale
 * after any insertion or deletion.
 *
 * @param {Object} input
 * @param {string} input.originalText
 * @param {string} input.newText
 * @param {{start:number,end:number,newText:string}[]} input.edits
 * @param {import('./signature.js').FunctionModel} input.model
 * @param {{name:string, returnType:string, params:{id:number,name:string,type:string}[], removed?:number[]}} input.edited
 * @param {any} input.info language info from `langInfo()`
 * @param {string} input.langId
 * @param {Uint8Array|null} [input.mask] original analysis mask; required for the
 *   comment-preservation check
 * @param {boolean} [input.paramReordered] the caller reordered parameters, so
 *   declarator structure and comments must be compared as well
 * @param {number[]} [input.removedParamIds] parameters the caller deleted, so
 *   their own comments are allowed to disappear
 * @returns {{ok:true, skipped?:boolean}|{ok:false, reason:string}}
 */
export function verifyRendered({
  originalText,
  newText,
  edits,
  model,
  edited,
  info,
  langId,
  mask = null,
  paramReordered = false,
  removedParamIds = [],
  extraction = null,
}) {
  if (
    typeof originalText !== 'string' ||
    typeof newText !== 'string' ||
    !Array.isArray(edits) ||
    !model ||
    !edited ||
    !info ||
    !langId ||
    info.id !== langId
  ) {
    return { ok: false, reason: 'context' };
  }
  if (info.family !== 'cpp' || model.style !== 'cpp') {
    return { ok: true, skipped: true };
  }
  if (edits.length === 0) return { ok: true, skipped: true };
  const removedList = Array.isArray(removedParamIds)
    ? removedParamIds.map((raw) => Number(raw)).filter((id) => Number.isInteger(id))
    : [];
  const addedList = Array.isArray(edited.params)
    ? edited.params.filter((param) => Number.isInteger(param.id) && param.id < 0)
    : [];
  const listRebuilt = paramReordered || removedList.length > 0 || addedList.length > 0;
  if (
    !Number.isInteger(model.nameStart) ||
    !Number.isInteger(model.nameEnd) ||
    originalText.slice(model.nameStart, model.nameEnd) !== model.name
  ) {
    return { ok: false, reason: 'context' };
  }

  let offset = model.nameStart;
  for (const edit of edits) {
    if (!Number.isInteger(edit.start) || !Number.isInteger(edit.end)) {
      return { ok: false, reason: 'context' };
    }
    if (edit.start === model.nameStart && edit.end === model.nameEnd) continue;
    if (edit.end <= model.nameStart) {
      offset += edit.newText.length - (edit.end - edit.start);
    } else if (edit.start < model.nameEnd && edit.end > model.nameStart) {
      return { ok: false, reason: 'overlap' };
    }
  }
  if (offset < 0 || offset > newText.length) return { ok: false, reason: 'offset' };

  let after;
  try {
    after = analyzeAt(newText, offset, langId);
  } catch {
    return { ok: false, reason: 'parse' };
  }
  if (!after || after.ok !== true || after.fromCallSite === true || !after.model) {
    return { ok: false, reason: 'parse' };
  }
  if (after.model.nameStart !== offset || after.model.name !== edited.name.trim()) {
    return { ok: false, reason: 'name' };
  }
  if (after.model.syntax !== model.syntax) return { ok: false, reason: 'structure' };

  const expected = edited.params;
  const actual = after.model.params;
  if (actual.length !== expected.length) return { ok: false, reason: 'params' };
  for (let i = 0; i < expected.length; i++) {
    const target = expected[i];
    if (collapse(actual[i].name) !== collapse(target.name)) {
      return { ok: false, reason: 'params' };
    }
    if (target.id < 0) {
      // Appended parameters have no original declarator to compare against,
      // so their type, default value and non-variadic shape are checked
      // directly.
      if (actual[i].variadic) return { ok: false, reason: 'params' };
      if (collapse(actual[i].type) !== collapse(target.type || '')) {
        return { ok: false, reason: 'params' };
      }
      if (collapse(actual[i].defaultValue) !== collapse(target.defaultValue || '')) {
        return { ok: false, reason: 'defaults' };
      }
      continue;
    }
    const original = model.params[target.id];
    if (!original) return { ok: false, reason: 'params' };
    if (Boolean(actual[i].variadic) !== Boolean(original.variadic)) {
      return { ok: false, reason: 'params' };
    }

    const typeChanged = collapse(target.type) !== collapse(original.type);
    if (typeChanged) {
      if (collapse(actual[i].type) !== collapse(target.type)) {
        return { ok: false, reason: 'params' };
      }
      continue;
    }

    // A rebuild moves whole declarators. Names and offsets are deliberately
    // ignored; a type can only be "unchanged" if its full shape survived.
    if (listRebuilt && paramTypeShape(actual[i]) !== paramTypeShape(original)) {
      return { ok: false, reason: 'structure' };
    }
  }

  // Rebuilding must not silently drop comments. Compare the comment multiset
  // of the original and rebuilt parameter lists (fresh mask from `after`).
  // Comments that lived inside a deleted parameter chunk are allowed to go.
  if (listRebuilt && mask) {
    const beforeComments = collectCommentTokens(
      originalText,
      mask,
      model.paramListOpen,
      model.paramListClose,
    );
    const afterComments = collectCommentTokens(
      newText,
      after.mask,
      after.model.paramListOpen,
      after.model.paramListClose,
    );
    let allowed = afterComments;
    if (removedList.length > 0) {
      const chunks = splitParamListChunks(
        originalText,
        mask,
        model.paramListOpen,
        model.paramListClose,
      );
      if (chunks.length !== model.params.length) return { ok: false, reason: 'params' };
      const entries = attributeListEntries(originalText, mask, chunks);
      if (!entries || entries.length !== chunks.length) return { ok: false, reason: 'comments' };
      const removedComments = [];
      for (const id of removedList) {
        if (id < 0 || id >= entries.length) return { ok: false, reason: 'params' };
        removedComments.push(...entryComments(originalText, mask, entries[id]));
      }
      allowed = afterComments.concat(removedComments);
    }
    if (findLostComment(beforeComments, allowed)) {
      return { ok: false, reason: 'comments' };
    }
  }

  const originalReturn = model.returnType || {};
  const actualReturn = after.model.returnType || {};
  if (edited.returnType.trim() !== String(originalReturn.text || '').trim()) {
    if (collapse(actualReturn.text) !== collapse(edited.returnType)) {
      return { ok: false, reason: 'return' };
    }
  }
  if (Boolean(actualReturn.synthetic) !== Boolean(originalReturn.synthetic)) {
    return { ok: false, reason: 'structure' };
  }

  if (extraction) {
    const reason = verifyExtraction({
      originalText,
      newText,
      mask,
      model,
      after,
      extraction,
    });
    if (reason) return { ok: false, reason };
  }

  return { ok: true };
}

/**
 * Extra checks that only apply when a parameter type was extracted into a new
 * top-level typedef. The composite `newText` must already contain both edits.
 *
 * @returns {string|null} failure reason
 */
function verifyExtraction({ originalText, newText, mask, model, after, extraction }) {
  if (
    !extraction ||
    typeof extraction.name !== 'string' ||
    !Number.isInteger(extraction.paramIndex) ||
    !Number.isInteger(extraction.typedefStart)
  ) {
    return 'context';
  }
  if (!after || !after.typedefs || typeof after.typedefs.get !== 'function') {
    return 'typedef';
  }

  const entry = after.typedefs.get(extraction.name);
  if (!entry) return 'typedef';
  if (entry.start !== extraction.typedefStart) return 'typedefStart';
  if (!Number.isInteger(after.model.nameStart) || entry.start >= after.model.nameStart) {
    return 'typedefStart';
  }

  const originalParam = model.params[extraction.paramIndex];
  const actualParam = after.model.params[extraction.paramIndex];
  if (!originalParam || !actualParam) return 'typedefParam';
  if (actualParam.name !== originalParam.name) return 'typedefParam';
  if (collapse(actualParam.type) !== extraction.name) return 'typedefParam';

  // Compare the complete declarator tree, not just the rendered spelling.
  if (!originalParam.typeNode || !entry.type) return 'typedefType';
  if (typeNodeShape(entry.type) !== typeNodeShape(originalParam.typeNode)) {
    return 'typedefType';
  }

  // A local alias used by the new typedef must be declared before it.
  for (const name of localTypeNames(entry.type)) {
    if (name === extraction.name) continue;
    const dependency = after.typedefs.get(name);
    if (dependency && dependency.start > entry.start) return 'typedefDependency';
  }

  if (!mask) return 'typedefComments';
  const beforeComments = collectDocumentComments(originalText, mask);
  const afterComments = collectDocumentComments(newText, after.mask);
  if (
    findLostComment(beforeComments, afterComments) ||
    findLostComment(afterComments, beforeComments)
  ) {
    return 'typedefComments';
  }

  return null;
}

/** Base/named identifiers referenced by a type tree, in source order. */
function localTypeNames(node, out = [], seen = new Set()) {
  if (!node || seen.has(node)) return out;
  seen.add(node);
  switch (node.kind) {
    case 'base':
    case 'named': {
      const text = collapse(node.text || '');
      if (text && !out.includes(text)) out.push(text);
      return out;
    }
    case 'alias':
      if (node.text && !out.includes(node.text)) out.push(node.text);
      return localTypeNames(node.to, out, seen);
    case 'pointer':
      return localTypeNames(node.to, out, seen);
    case 'array':
      return localTypeNames(node.of, out, seen);
    case 'function':
      localTypeNames(node.returns, out, seen);
      for (const param of node.params || []) {
        localTypeNames(param.typeNode || param.type, out, seen);
      }
      return out;
    default:
      return out;
  }
}

/** Comment tokens of the whole document, in source order. */
function collectDocumentComments(text, mask) {
  const tokens = [];
  if (!mask) return tokens;
  let i = 0;
  while (i < text.length) {
    if (mask[i] !== KIND.COMMENT) {
      i += 1;
      continue;
    }
    let runEnd = i;
    while (runEnd < text.length && mask[runEnd] === KIND.COMMENT) runEnd += 1;
    let cursor = i;
    while (cursor < runEnd) {
      while (cursor < runEnd && /\s/.test(text[cursor])) cursor += 1;
      if (cursor >= runEnd) break;
      const token = readCommentToken(text, cursor, text.length);
      tokens.push(collapse(token.text));
      cursor = Math.max(token.end, cursor + 1);
    }
    i = runEnd;
  }
  return tokens;
}

/** Structural fingerprint of a type tree; offsets and names are ignored. */
function typeNodeShape(node) {
  if (!node) return 'none';
  switch (node.kind) {
    case 'base':
      return `base(${collapse(node.text || '')})`;
    case 'pointer':
      return `ptr(${node.ptr || '*'} ${collapse(node.quals || '')} ${typeNodeShape(node.to)})`;
    case 'array':
      return `array(${collapse(node.size || '')} ${typeNodeShape(node.of)})`;
    case 'function': {
      const params = (node.params || []).map((param) => {
        const inner =
          param.typeNode ||
          (param.type && typeof param.type === 'object' ? param.type : null);
        const shape = inner ? typeNodeShape(inner) : `text(${collapse(param.type)})`;
        return `${shape}${param.variadic ? '...' : ''}`;
      });
      return `fn(${params.join(',')})->${typeNodeShape(node.returns)}`;
    }
    case 'alias':
      return `alias(${collapse(node.text || '')}->${typeNodeShape(node.to)})`;
    case 'name':
    case 'abstract':
      return 'name';
    default:
      return `kind(${node.kind})`;
  }
}

/**
 * Compare complete declarator structure for one parameter. Falls back to the
 * canonical type spelling only when the parser produced no tree at all.
 */
function paramTypeShape(param) {
  if (!param) return 'none';
  const node =
    param.typeNode || (param.type && typeof param.type === 'object' ? param.type : null);
  const shape = node
    ? typeNodeShape(node)
    : `text(${collapse(typeof param.type === 'string' ? param.type : '')})`;
  return `${shape}${param.variadic ? ' variadic' : ''}`;
}

/** Comment texts of one parameter list, in source order. */
function collectCommentTokens(text, mask, open, close) {
  const tokens = [];
  if (
    !mask ||
    !Number.isInteger(open) ||
    !Number.isInteger(close) ||
    open < 0 ||
    close <= open ||
    close > text.length
  ) {
    return tokens;
  }
  const limit = close;
  let i = open + 1;
  while (i < limit) {
    if (mask[i] !== KIND.COMMENT) {
      i += 1;
      continue;
    }
    let runEnd = i;
    while (runEnd < limit && mask[runEnd] === KIND.COMMENT) runEnd += 1;
    let cursor = i;
    while (cursor < runEnd) {
      while (cursor < runEnd && /\s/.test(text[cursor])) cursor += 1;
      if (cursor >= runEnd) break;
      const token = readCommentToken(text, cursor, limit);
      tokens.push(collapse(token.text));
      cursor = Math.max(token.end, cursor + 1);
    }
    i = runEnd;
  }
  return tokens;
}

/** Comment texts inside one source range, in source order. */
function collectCommentsInRange(text, mask, start, end) {
  const tokens = [];
  if (!mask) return tokens;
  const limit = Math.min(end, text.length);
  let i = Math.max(0, start);
  while (i < limit) {
    if (mask[i] !== KIND.COMMENT) {
      i += 1;
      continue;
    }
    let runEnd = i;
    while (runEnd < limit && mask[runEnd] === KIND.COMMENT) runEnd += 1;
    let cursor = i;
    while (cursor < runEnd) {
      while (cursor < runEnd && /\s/.test(text[cursor])) cursor += 1;
      if (cursor >= runEnd) break;
      const token = readCommentToken(text, cursor, limit);
      tokens.push(collapse(token.text));
      cursor = Math.max(token.end, cursor + 1);
    }
    i = runEnd;
  }
  return tokens;
}

/** Comments owned by one attributed list entry, including its declarator core. */
function entryComments(text, mask, entry) {
  const tokens = [];
  for (const list of [entry.before, entry.after, entry.afterComma]) {
    for (const comment of list) tokens.push(collapse(comment.text));
  }
  tokens.push(...collectCommentsInRange(text, mask, entry.item.start, entry.item.end));
  return tokens;
}

/** Return the first original comment whose occurrence count was not kept. */
function findLostComment(before, after) {
  const counts = new Map();
  for (const token of after) counts.set(token, (counts.get(token) || 0) + 1);
  for (const token of before) {
    const count = counts.get(token) || 0;
    if (count === 0) return token;
    counts.set(token, count - 1);
  }
  return null;
}

function emptyStats() {
  return {
    totalCalls: 0,
    reorderedCalls: 0,
    renamedCalls: 0,
    skippedCalls: 0,
    excludedCalls: 0,
    renamedParams: 0,
    retypedParams: 0,
    paramsRemoved: 0,
    paramsAdded: 0,
    paramOrderChanged: false,
    nameChanged: false,
    returnTypeChanged: false,
    editCount: 0,
    changed: false,
  };
}

/** Human readable one-line signature, used in the panel subtitle and toasts. */
export function previewSignature(model, edited) {
  if (model.style === 'ts') {
    const params = edited.params.map((param) => {
      const name = param.name.trim();
      const type = param.type.trim();
      const defaultValue = String(param.defaultValue || '').trim();
      const core = type ? `${name}: ${type}` : name;
      return defaultValue ? `${core} = ${defaultValue}` : core;
    });
    const returnType = edited.returnType.trim();
    return `${edited.name}(${params.join(', ')})${returnType ? `: ${returnType}` : ''}`;
  }

  if (model.structured) {
    // Spell the whole declaration from types so nested declarators such as
    // `int (*f(int (*cb)(int)))(int)` stay grammatical.
    const returnsNode =
      model.structured.returns && model.structured.returns.kind !== 'base'
        ? model.structured.returns
        : { kind: 'base', text: edited.returnType.trim() };
    const params = edited.params.map((param) => {
      const original = param.id >= 0 ? model.params[param.id] : null;
      const name = param.name.trim();
      const type = param.type.trim();
      const defaultValue = String(param.defaultValue ?? original?.defaultValue ?? '').trim();
      if (original && original.typeSynthetic && original.typeNode) {
        return {
          name,
          typeNode: original.typeNode,
          variadic: original.variadic,
          defaultValue,
        };
      }
      return {
        name,
        typeNode: { kind: 'base', text: type },
        variadic: original?.variadic,
        defaultValue,
      };
    });
    return spellType({ kind: 'function', returns: returnsNode, params }, edited.name.trim());
  }

  const params = edited.params.map((param) => {
    const original = param.id >= 0 ? model.params[param.id] : null;
    const name = param.name.trim();
    const type = param.type.trim();
    if (!original) {
      const defaultValue = String(param.defaultValue || '').trim();
      return `${type} ${name}`.trim() + (defaultValue ? ` = ${defaultValue}` : '');
    }
    if (!name && !type) return original.text;
    if (!name) return type;
    return `${type} ${name}`.trim();
  });
  const returnType = edited.returnType.trim();
  return `${returnType ? `${returnType} ` : ''}${edited.name}(${params.join(', ')})`;
}
