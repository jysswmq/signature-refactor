/**
 * Signature editability probing and shared small helpers.
 * Split out of plan.js; the public surface is re-exported by ../plan.js.
 */

import { supportsParameterAddition } from '../lang.js';
import { KIND } from '../lex.js';
import { splitParamListChunks, trimRange } from '../text.js';

export const IDENTITY = (order) => order.every((value, index) => value === index);

/** Survivor ids are still in declaration order (deletion alone does not reorder). */
export function isMonotonicOrder(order) {
  for (let index = 1; index < order.length; index++) {
    if (order[index] <= order[index - 1]) return false;
  }
  return true;
}

export function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function collapse(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/\s+/g, ' ')
    .trim();
}

/** Is the last parameter a variadic pack? */
export function isVariadic(model) {
  const last = model.params[model.params.length - 1];
  if (!last) return false;
  return Boolean(
    last.variadic ||
      last.star === '*' ||
      last.star === '**' ||
      last.type === '...' ||
      /\.\.\.\s*$/.test(last.type),
  );
}

/**
 * Python parameters pinned by syntax: the leading `self`/`cls` receiver and
 * every trailing `*args` / `**kwargs` parameter. They can be renamed/typed
 * but never reordered away from their slot or deleted.
 */
export function isPinnedParam(model, index) {
  if (!model || model.style !== 'py' || !Array.isArray(model.params)) return false;
  if (!Number.isInteger(index) || index < 0 || index >= model.params.length) return false;
  const param = model.params[index];
  if (!param) return false;
  if (param.variadic || param.star === '*' || param.star === '**') return true;
  return index === 0 && (param.name === 'self' || param.name === 'cls');
}

/** Effective parameter chunk policy; Python ignores `<>` and trailing commas. */
export function paramChunkOptions(model) {
  return model && model.style === 'py'
    ? { angles: false, dropTrailingEmpty: true }
    : {};
}

/**
 * Report which signature fields can be mapped back to exact source tokens.
 *
 * This is deliberately based on the original declarator spans, never on the
 * expanded typedef view. An unlocatable function name is the only condition
 * that makes the whole panel read-only; everything else is decided per field.
 *
 * @param {import('../signature.js').FunctionModel} model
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
          ((model.style === 'ts' || model.style === 'py') &&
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

  /** @type {any} */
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
      const chunks = splitParamListChunks(
        text,
        mask,
        open,
        close,
        paramChunkOptions(model),
      ).filter((chunk) => {
        const trimmed = trimRange(text, chunk.start, chunk.end);
        return trimmed.start < trimmed.end;
      });
      result.reorder = chunks.length === model.params.length;
      if (result.reorder) {
        result.deletable = model.params.map((param, index) => {
          const chunk = chunks[index];
          return Boolean(
            chunk &&
              !isPinnedParam(model, index) &&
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
  if (isPinnedParam(model, index)) return false;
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
  const chunks = splitParamListChunks(text, mask, open, close, paramChunkOptions(model));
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
  const chunks = splitParamListChunks(text, mask, open, close, paramChunkOptions(model));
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
