/**
 * List-region builders and edit-tree rendering for the planner.
 * Split out of plan.js.
 */

import { KIND } from '../lex.js';
import { trimRange } from '../text.js';
import { IDENTITY, collapse } from './editable.js';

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
export function readCommentToken(text, start, end) {
  if (text.startsWith('//', start) || text[start] === '#') {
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
export function attributeListEntries(text, mask, chunks) {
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
export function emptyListInsertionText(text, open, close, joined) {
  const trimmed = text.slice(open + 1, close).trim();
  if (trimmed === '' || trimmed === 'void') return joined;
  if (trimmed.includes('//') || trimmed.includes('#')) {
    return `${trimmed}\n${lineIndentAt(text, close)}${joined}`;
  }
  return `${trimmed} ${joined}`;
}

/**
 * Declarator text for a parameter that does not exist in the original list.
 * Appended parameters always follow the language's own spelling.
 */
export function formatAddedParameter(param, model) {
  const name = String(param.name === undefined || param.name === null ? '' : param.name).trim();
  const type = String(param.type === undefined || param.type === null ? '' : param.type).trim();
  const defaultValue = String(
    param.defaultValue === undefined || param.defaultValue === null ? '' : param.defaultValue,
  ).trim();
  const core =
    model.style === 'ts' || model.style === 'py'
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
export function makeListRegion(text, mask, open, close, chunks, order, options = {}) {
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

  /** @type {any[]} */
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
 * @param {{kind:string,start:number,end:number,newText?:string,items?:any[],order?:number[],children?:any[]}[]} nodes
 */
export function renderTree(text, nodes) {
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
    // Atoms render their replacement text verbatim and cannot own children; a
    // zero-width insertion at an atom's end boundary stays a sibling so it is
    // not silently swallowed (e.g rename + add `: T` at the same name end).
    if (node.kind !== 'atom') stack.push(node);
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

/**
 * Render one call-site slice (`name(...)`) with the supplied edit nodes, used
 * for preview rows that combine function-name, keyword-label and argument-list
 * changes (including nested atoms inside a list region).
 */
export function previewSiteText(text, site, nodes) {
  const { edits } = renderTree(text, nodes);
  const start = site.nameStart;
  const end = site.closeParen + 1;
  let out = text.slice(start, end);
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    if (edit.start < start || edit.end > end) continue;
    const from = edit.start - start;
    const to = edit.end - start;
    out = out.slice(0, from) + edit.newText + out.slice(to);
  }
  return collapse(out);
}
