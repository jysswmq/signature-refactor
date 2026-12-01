/**
 * Call-site scanner.
 *
 * Finds every `name(...)` occurrence in the document that is a *call* (as
 * opposed to a declaration), the ranges of its arguments, and the nesting tree
 * between calls so that `f(f(1, 2), 3)` can be rewritten inside-out.
 */

import { KIND } from './lex.js';
import { matchClose, skipSpaceForward, splitTopLevel, trimRange } from './text.js';

/**
 * @typedef {Object} CallSite
 * @property {number} index
 * @property {number} nameStart
 * @property {number} nameEnd
 * @property {number} openParen
 * @property {number} closeParen
 * @property {{start:number,end:number}[]} chunks   untrimmed argument chunks
 * @property {{start:number,end:number}[]} args     trimmed, non-empty arguments
 * @property {number} depth
 * @property {number} parent                        index into the site list, -1 for top level
 * @property {string} callText                      `name(...)` as written
 */

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function insideAny(offset, ranges) {
  for (const range of ranges) {
    if (offset >= range.start && offset < range.end) return true;
  }
  return false;
}

/**
 * @param {string} text
 * @param {Uint8Array} mask
 * @param {{style: 'cpp'|'ts'}} info
 * @param {import('./signature.js').FunctionModel} model
 * @param {import('./signature.js').FunctionModel[]} declarations all known declarations of that name
 * @returns {CallSite[]}
 */
export function findCallSites(text, mask, info, model, declarations = []) {
  /** @type {CallSite[]} */
  const sites = [];
  const namePattern = new RegExp(`\\b${escapeRegExp(model.name)}\\b`, 'g');

  const declarationRanges = declarations
    .filter((decl) => decl.name === model.name)
    .map((decl) => ({ start: decl.headStart, end: Math.max(decl.headEnd, decl.bodyStart >= 0 ? decl.bodyStart : decl.headEnd) }));

  let match;
  while ((match = namePattern.exec(text)) !== null) {
    const nameStart = match.index;
    const nameEnd = nameStart + model.name.length;
    if (mask[nameStart] !== KIND.CODE) continue;
    if (nameStart >= model.nameStart && nameStart < model.nameEnd) continue;
    if (insideAny(nameStart, declarationRanges)) continue;

    let p = skipSpaceForward(text, nameEnd);
    if (info.style === 'cpp' && text[p] === '<') {
      const angleClose = matchClose(text, p, mask, '<', '>');
      if (angleClose > p) p = skipSpaceForward(text, angleClose + 1);
    }
    if (text[p] !== '(') continue;
    // `obj.method(...)`, `p->method(...)`, `Type::method(...)` are all real calls.
    const closeParen = matchClose(text, p, mask);
    if (closeParen < 0) continue;

    const chunks = splitTopLevel(text, p + 1, closeParen, mask, { angles: false });
    const args = [];
    for (const chunk of chunks) {
      const trimmed = trimRange(text, chunk.start, chunk.end);
      if (trimmed.start < trimmed.end) args.push({ start: trimmed.start, end: trimmed.end });
    }

    sites.push({
      index: sites.length,
      nameStart,
      nameEnd,
      openParen: p,
      closeParen,
      chunks,
      args,
      depth: 0,
      parent: -1,
      callText: text.slice(nameStart, closeParen + 1),
    });
  }

  return linkNesting(sites);
}

/**
 * Compute the containment tree between sibling calls.
 * @param {CallSite[]} sites
 * @returns {CallSite[]}
 */
function linkNesting(sites) {
  const sorted = [...sites].sort((a, b) => a.openParen - b.openParen || b.closeParen - a.closeParen);
  /** @type {CallSite[]} */
  const stack = [];
  for (const site of sorted) {
    while (stack.length > 0 && stack[stack.length - 1].closeParen < site.openParen) stack.pop();
    if (stack.length > 0) {
      site.parent = stack[stack.length - 1].index;
      site.depth = stack[stack.length - 1].depth + 1;
    } else {
      site.parent = -1;
      site.depth = 0;
    }
    stack.push(site);
  }
  return sites;
}
