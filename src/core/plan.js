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

import { validateTypeText, isValidIdentifier } from './lang.js';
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
    }
  }

  result.structureOnly = !result.name;
  return result;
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
 * Build the entries of a comma separated list (parameter list or argument list).
 * `leads`/`trails` keep the whitespace of each *position*, so a reordered
 * multi-line list keeps its indentation exactly.
 *
 * Comments are handled separately: a boundary comment belongs to a parameter,
 * not to a position, so it travels with that parameter through `order`.
 * @returns {{region: any, reason: null}|{region: null, reason: string}}
 */
function makeListRegion(text, mask, open, close, chunks, order) {
  if (!Array.isArray(chunks) || !Array.isArray(order)) {
    return { region: null, reason: 'chunks' };
  }
  if (chunks.length === 0 || chunks.length !== order.length) {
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
  if (IDENTITY(order)) return { region: null, reason: 'identity' };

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
  if (items.length === 0 || items.length !== order.length) {
    return { region: null, reason: 'chunks' };
  }

  if (!hasComment(mask, open + 1, close)) {
    return {
      region: { kind: 'list', start: open + 1, end: close, items, leads, trails, order },
      reason: null,
    };
  }

  // Slow path: attribute boundary comments to parameters.
  const entries = [];
  for (let position = 0; position < chunks.length; position++) {
    const chunk = chunks[position];
    const trimmed = trimRange(text, chunk.start, chunk.end);
    if (trimmed.start >= trimmed.end) continue;
    const split = splitChunk(text, mask, chunk);
    if (split.coreStart >= split.coreEnd) return { region: null, reason: 'comments' };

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
          if (!previous) return { region: null, reason: 'comments' };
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

  if (entries.length !== order.length) return { region: null, reason: 'chunks' };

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
      order,
      closeIndent,
      closeOnOwnLine,
      multiline: text[probe] === '\n',
      itemIndent: lineIndentAt(text, entries[0].item.start) || closeIndent,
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
      write(renderSpan(item.start, item.end, inner));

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
      parts.push(renderSpan(item.start, item.end, inner));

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
 * How would this call's arguments have to move?
 * @returns {{kind:'none'}|{kind:'skip',reason:string,detail:string}|{kind:'reorder',order:number[]}}
 */
export function mapCallArguments(model, site, permutation) {
  const paramCount = model.params.length;
  const argCount = site.args.length;
  const variadic = isVariadic(model);
  const fixedCount = variadic ? paramCount - 1 : paramCount;

  if (paramCount === 0) {
    return argCount === 0
      ? { kind: 'none' }
      : { kind: 'skip', reason: 'no-params', detail: m('core.call.noParams') };
  }
  if (!variadic && argCount > paramCount) {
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

  const provided = Math.min(argCount, paramCount);
  /** @type {number[]} */
  const order = [];
  for (let position = 0; position < provided; position++) {
    const source = permutation[position];
    if (source >= provided) {
      return {
        kind: 'skip',
        reason: 'partial-args',
        detail: m('core.call.partialArgs', { provided }),
      };
    }
    order.push(source);
  }
  for (let position = provided; position < argCount; position++) order.push(position);

  return IDENTITY(order) ? { kind: 'none' } : { kind: 'reorder', order };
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
 * @param {{name:string, returnType:string, params:{id:number,name:string,type:string}[]}} input.edited
 * @param {import('./callsites.js').CallSite[]} input.sites
 * @param {string} [input.langId] language id used to re-parse the rendered text
 * @param {ReturnType<typeof describeEditable>} [input.editable]
 * @param {{applyRecursivelyToCalls?:boolean, maxImpactItems?:number}} [input.options]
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

  const seenIds = new Set();
  const permutation = [];
  for (const param of edited.params) {
    const id = param.id;
    if (!Number.isInteger(id) || id < 0 || id >= paramCount || seenIds.has(id)) {
      errors.push({ message: m('core.plan.inconsistentParams') });
      return { ok: false, errors, warnings, edits: [], previews: [], stats: emptyStats() };
    }
    seenIds.add(id);
    permutation.push(id);
  }
  if (permutation.length !== paramCount) {
    errors.push({ message: m('core.plan.paramCountMismatch') });
    return { ok: false, errors, warnings, edits: [], previews: [], stats: emptyStats() };
  }

  // Only declarations whose *name token* cannot be located stay fully
  // read-only. A function-pointer return type is handled per field instead.
  const requestedChange =
    edited.name !== model.name ||
    edited.returnType.trim() !== model.returnType.text.trim() ||
    !IDENTITY(permutation) ||
    edited.params.some((param) => {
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

  const variadicParam = originalParams.findIndex((param) => param.variadic || param.type === '...');
  if (variadicParam >= 0 && permutation[permutation.length - 1] !== variadicParam) {
    errors.push({ message: m('core.plan.variadicLast') });
  }

  const stats = emptyStats();
  stats.paramOrderChanged = !IDENTITY(permutation);
  stats.nameChanged = edited.name !== model.name;
  stats.returnTypeChanged = edited.returnType.trim() !== model.returnType.text.trim();

  /* ----- per-field safety ---------------------------------------- */

  if (stats.nameChanged && !editable.name) {
    errors.push({ message: m('core.plan.nameUnsafe'), field: 'name' });
  }
  if (stats.returnTypeChanged && !editable.returnType) {
    errors.push({ message: m('core.plan.returnTypeUnsafe'), field: 'returnType' });
  }
  for (const param of edited.params) {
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
  if (stats.paramOrderChanged && !editable.reorder) {
    errors.push({ message: m('core.plan.reorderUnsafe'), field: 'params' });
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
      addAtom(match.index, match.index + model.name.length, edited.name);
    }
  }

  /* ----- parameter renames --------------------------------------- */

  const scanStart = Math.min(model.headStart, model.nameStart);
  const scanEnd = model.bodyEnd > 0 ? model.bodyEnd : model.headEnd;

  for (const param of edited.params) {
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

  /* ----- parameter list reorder ---------------------------------- */

  let reorderBlocked = false;
  if (stats.paramOrderChanged) {
    reorderBlocked = true;
    if (editable.reorder && model.paramListOpen >= 0) {
      const result = makeListRegion(
        text,
        mask,
        model.paramListOpen,
        model.paramListClose,
        splitParamListChunks(text, mask, model.paramListOpen, model.paramListClose),
        permutation,
      );
      if (result && result.region) {
        nodes.push(result.region);
        reorderBlocked = false;
      } else {
        const reason = result ? result.reason : 'chunks';
        errors.push({
          message:
            reason === 'comments' || reason === 'comment-ambiguous'
              ? m('core.plan.reorderCommentUnsafe')
              : m('core.plan.reorderUnsafe'),
          field: 'params',
        });
      }
    }
  }

  /* ----- call sites ---------------------------------------------- */

  const applyToCalls = options.applyRecursivelyToCalls !== false;
  const starts = lineStarts(text);
  const previews = [];
  stats.totalCalls = sites.length;

  for (const site of sites) {
    const mapped = mapCallArguments(model, site, permutation);
    const line = lineTextAt(text, starts, site.nameStart);
    const before = collapse(text.slice(site.nameStart, site.closeParen + 1));

    if (mapped.kind === 'skip') {
      stats.skippedCalls++;
      previews.push({
        line: line.line + 1,
        status: 'skipped',
        before,
        after: before,
        detail: mapped.detail,
        code: mapped.reason,
      });
      continue;
    }
    if (mapped.kind === 'none') {
      previews.push({ line: line.line + 1, status: 'unchanged', before, after: before, detail: '', code: 'none' });
      continue;
    }

    if (reorderBlocked) {
      stats.skippedCalls++;
      previews.push({
        line: line.line + 1,
        status: 'skipped',
        before,
        after: before,
        detail: m('core.plan.reorderUnsafe'),
        code: 'declaration-unsafe',
      });
      continue;
    }

    const listResult = makeListRegion(
      text,
      mask,
      site.openParen,
      site.closeParen,
      site.chunks,
      mapped.order,
    );
    const region = listResult ? listResult.region : null;
    if (!region) {
      const reason = listResult ? listResult.reason : 'chunks';
      const commentUnsafe = reason === 'comments' || reason === 'comment-ambiguous';
      stats.skippedCalls++;
      previews.push({
        line: line.line + 1,
        status: 'unchanged',
        before,
        after: before,
        detail: commentUnsafe
          ? m('core.plan.reorderCommentUnsafe')
          : m('core.plan.reorderUnsafe'),
        code: reason,
      });
      continue;
    }

    if (!applyToCalls) {
      stats.skippedCalls++;
      previews.push({
        line: line.line + 1,
        status: 'skipped',
        before,
        after: before,
        detail: m('core.plan.callsDisabled'),
        code: 'disabled',
      });
      continue;
    }

    nodes.push(region);
    stats.reorderedCalls++;
    previews.push({
      line: line.line + 1,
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
 * @param {{name:string, returnType:string, params:{id:number,name:string,type:string}[]}} input.edited
 * @param {any} input.info language info from `langInfo()`
 * @param {string} input.langId
 * @param {Uint8Array|null} [input.mask] original analysis mask; required for the
 *   comment-preservation check
 * @param {boolean} [input.paramReordered] the caller reordered parameters, so
 *   declarator structure and comments must be compared as well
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
    const original = model.params[target.id];
    if (collapse(actual[i].name) !== collapse(target.name)) {
      return { ok: false, reason: 'params' };
    }
    if (original && Boolean(actual[i].variadic) !== Boolean(original.variadic)) {
      return { ok: false, reason: 'params' };
    }
    if (!original) continue;

    const typeChanged = collapse(target.type) !== collapse(original.type);
    if (typeChanged) {
      if (collapse(actual[i].type) !== collapse(target.type)) {
        return { ok: false, reason: 'params' };
      }
      continue;
    }

    // A reorder moves whole declarators. Names and offsets are deliberately
    // ignored; a type can only be "unchanged" if its full shape survived.
    if (paramReordered && paramTypeShape(actual[i]) !== paramTypeShape(original)) {
      return { ok: false, reason: 'structure' };
    }
  }

  // Reordering must not silently drop comments. Compare the comment multiset
  // of the original and rebuilt parameter lists (fresh mask from `after`).
  if (paramReordered && mask) {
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
    if (findLostComment(beforeComments, afterComments)) {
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
    skippedCalls: 0,
    renamedParams: 0,
    retypedParams: 0,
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
      return type ? `${name}: ${type}` : name;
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
      const original = model.params[param.id];
      const name = param.name.trim();
      const type = param.type.trim();
      if (original && original.typeSynthetic && original.typeNode) {
        return { name, typeNode: original.typeNode, variadic: original.variadic };
      }
      return { name, typeNode: { kind: 'base', text: type }, variadic: original?.variadic };
    });
    return spellType({ kind: 'function', returns: returnsNode, params }, edited.name.trim());
  }

  const params = edited.params.map((param) => {
    const original = model.params[param.id];
    const name = param.name.trim();
    const type = param.type.trim();
    if (!name && !type) return original.text;
    if (!name) return type;
    return `${type} ${name}`.trim();
  });
  const returnType = edited.returnType.trim();
  return `${returnType ? `${returnType} ` : ''}${edited.name}(${params.join(', ')})`;
}
