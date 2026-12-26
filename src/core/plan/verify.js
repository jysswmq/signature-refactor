/**
 * Post-render verification (re-parse, comments, typedef extraction) and the
 * one-line signature preview.
 * Split out of plan.js.
 */

import { KIND } from '../lex.js';
import { spellType } from '../ctype.js';
import { analyzeAt } from '../signature.js';
import { splitParamListChunks } from '../text.js';
import { collapse, paramChunkOptions } from './editable.js';
import { attributeListEntries, readCommentToken } from './render.js';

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
 * @param {import('../signature.js').FunctionModel} input.model
 * @param {{name:string, returnType:string, params:{id:number,name:string,type:string}[], removed?:number[]}} input.edited
 * @param {any} input.info language info from `langInfo()`
 * @param {string} input.langId
 * @param {Uint8Array|null} [input.mask] original analysis mask; required for the
 *   comment-preservation check
 * @param {boolean} [input.paramReordered] the caller reordered parameters, so
 *   declarator structure and comments must be compared as well
 * @param {number[]} [input.removedParamIds] parameters the caller deleted, so
 *   their own comments are allowed to disappear
 * @param {any} [input.extraction] typedef extraction details forwarded to verifyExtraction
 * @returns {{ok:boolean, skipped?:boolean, reason?:string}}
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
  if (!((info.family === 'cpp' && model.style === 'cpp') || model.style === 'py')) {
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
      if (collapse(actual[i].defaultValue) !== collapse(/** @type {any} */ (target).defaultValue || '')) {
        return { ok: false, reason: 'defaults' };
      }
      continue;
    }
    const original = model.params[target.id];
    if (!original) return { ok: false, reason: 'params' };
    if (Boolean(actual[i].variadic) !== Boolean(original.variadic)) {
      return { ok: false, reason: 'params' };
    }
    if (String(actual[i].star || '') !== String(original.star || '')) {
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
        paramChunkOptions(model),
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

  /** @type {any} */
  const originalReturn = model.returnType || {};
  /** @type {any} */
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
export function verifyExtraction({ originalText, newText, mask, model, after, extraction }) {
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
  return `${shape}${param.star ? ` star(${param.star})` : ''}${param.variadic ? ' variadic' : ''}`;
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

export function emptyStats() {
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
    syncedDeclarations: 0,
    editCount: 0,
    changed: false,
  };
}

/** Human readable one-line signature, used in the panel subtitle and toasts. */
export function previewSignature(model, edited) {
  if (model.style === 'py') {
    const params = edited.params.map((param) => {
      const original = param.id >= 0 ? model.params[param.id] : null;
      const star = original && original.star ? original.star : '';
      const name = param.name.trim();
      const type = param.type.trim();
      const defaultValue = String(param.defaultValue ?? original?.defaultValue ?? '').trim();
      let core = `${star}${name}`;
      if (type) core += `: ${type}`;
      if (defaultValue) core += ` = ${defaultValue}`;
      return core;
    });
    const returnType = edited.returnType.trim();
    return `${edited.name}(${params.join(', ')})${returnType ? ` -> ${returnType}` : ''}`;
  }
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

