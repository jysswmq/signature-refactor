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

/** Characters that can never appear in a TypeScript type-argument list. */
const TYPE_REJECTED_CHARS = new Set([';', '+', '*', '%', '/', '^', '~', '!', '@', '#', '\\', '-']);

/** Keywords that may legitimately sit directly before `(` in a TS type. */
const TYPE_PAREN_KEYWORDS = new Set([
  'abstract',
  'asserts',
  'extends',
  'import',
  'infer',
  'is',
  'keyof',
  'new',
  'readonly',
  'typeof',
  'unique',
]);

/**
 * Match a TypeScript explicit type-argument list such as `<T>` or
 * `<Map<string, number>>`, returning the index of its closing `>` or -1.
 *
 * `<` / `>` are also comparison operators in TypeScript, so this stays
 * deliberately conservative: balanced, non-empty type-like content only.
 * Anything questionable returns -1 and the call is skipped instead of risking
 * a bad edit of a comparison expression.
 *
 * @param {string} text
 * @param {number} openIndex index of the opening `<`
 * @param {Uint8Array} mask
 * @returns {number}
 */
function matchTypeArgumentList(text, openIndex, mask) {
  let angle = 0;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let argHasToken = false;
  let argCount = 0;
  let expectStart = true;
  let sawExtends = false;

  for (let i = openIndex; i < text.length; i++) {
    const kind = mask[i];
    if (kind !== KIND.CODE) {
      if (kind === KIND.STRING) {
        if (angle === 1 && paren === 0 && bracket === 0 && brace === 0 && expectStart) {
          expectStart = false;
        }
        argHasToken = true;
      }
      let j = i + 1;
      while (j < text.length && mask[j] !== KIND.CODE) j++;
      i = j - 1;
      continue;
    }
    const ch = text[i];
    if (/\s/.test(ch)) continue;
    const top = angle === 1 && paren === 0 && bracket === 0 && brace === 0;

    if (top && expectStart && ch !== '>') {
      if (!/[A-Za-z_$]/.test(ch) && ch !== '(' && ch !== '[' && ch !== '{') return -1;
      expectStart = false;
    }
    if (
      top &&
      /[A-Za-z_$]/.test(ch) &&
      text.startsWith('extends', i) &&
      !/[A-Za-z0-9_$]/.test(text[i - 1] || '') &&
      !/[A-Za-z0-9_$]/.test(text[i + 7] || '')
    ) {
      sawExtends = true;
    }

    if (ch === '<') {
      angle++;
      argHasToken = true;
      continue;
    }
    if (ch === '>') {
      if (angle === 0) return -1;
      angle--;
      if (angle === 0) {
        if (paren !== 0 || bracket !== 0 || brace !== 0) return -1;
        if (!argHasToken && argCount === 0) return -1;
        return i;
      }
      argHasToken = true;
      continue;
    }
    if (ch === ',') {
      if (top) {
        if (!argHasToken) return -1;
        argCount++;
        argHasToken = false;
        expectStart = true;
        continue;
      }
      argHasToken = true;
      continue;
    }
    if (ch === '=' && text[i + 1] === '>') {
      argHasToken = true;
      i++;
      continue;
    }
    if (ch === '=') return -1;
    if (ch === '(') {
      let k = i - 1;
      while (k >= 0 && (mask[k] !== KIND.CODE || /\s/.test(text[k]))) k--;
      if (k >= 0) {
        const prev = text[k];
        if (/[A-Za-z0-9_$]/.test(prev)) {
          let start = k;
          while (start > 0 && mask[start - 1] === KIND.CODE && /[A-Za-z0-9_$]/.test(text[start - 1])) {
            start--;
          }
          if (!TYPE_PAREN_KEYWORDS.has(text.slice(start, k + 1))) return -1;
        } else if (prev === ')' || prev === ']' || prev === '>') {
          if (!(prev === '>' && text[k - 1] === '=')) return -1;
        }
      }
      paren++;
      argHasToken = true;
      continue;
    }
    if (ch === ')') {
      if (paren === 0) return -1;
      paren--;
      argHasToken = true;
      continue;
    }
    if (ch === '[') {
      bracket++;
      argHasToken = true;
      continue;
    }
    if (ch === ']') {
      if (bracket === 0) return -1;
      bracket--;
      argHasToken = true;
      continue;
    }
    if (ch === '{') {
      brace++;
      argHasToken = true;
      continue;
    }
    if (ch === '}') {
      if (brace === 0) return -1;
      brace--;
      argHasToken = true;
      continue;
    }
    if ((ch === '?' || ch === ':') && top && !sawExtends) return -1;
    if ((ch === '&' || ch === '|') && text[i + 1] === ch) return -1;
    if (TYPE_REJECTED_CHARS.has(ch)) return -1;
    argHasToken = true;
  }
  return -1;
}

/**
 * @param {string} text
 * @param {Uint8Array} mask
 * @param {{id?: string, family?: string, style: 'cpp'|'ts'}} info
 * @param {import('./signature.js').FunctionModel} model
 * @param {import('./signature.js').FunctionModel[]} declarations all known declarations of that name
 * @returns {CallSite[]}
 */
export function findCallSites(text, mask, info, model, declarations = []) {
  /** @type {CallSite[]} */
  const sites = [];
  const namePattern = new RegExp(`\\b${escapeRegExp(model.name)}\\b`, 'g');
  const explicitGenerics = info.id === 'typescript' || info.id === 'typescriptreact';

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
    if (text[p] === '<') {
      let angleClose = -1;
      if (info.style === 'cpp') {
        angleClose = matchClose(text, p, mask, '<', '>');
      } else if (explicitGenerics && p === nameEnd) {
        // TS/TSX only, and only directly attached to the callee: `foo<T>(...)`.
        angleClose = matchTypeArgumentList(text, p, mask);
      }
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
