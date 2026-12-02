/**
 * Current-file typedef knowledge.
 *
 * The panel may display a type alias recursively expanded, but only as a
 * read-only semantic view. Nothing here rewrites source text, and the table is
 * deliberately small: top-level typedefs from the current document only.
 */

import { KIND } from './lex.js';
import { parseDeclarationChunk, deriveType, spellType } from './ctype.js';
import { isWordChar } from './text.js';

export const MAX_TYPEDEF_DEPTH = 12;

/**
 * Collect top-level `typedef` declarations from one document.
 *
 * Known limitations (documented in README): typedefs inside functions,
 * namespaces, `extern "C" { }` blocks, headers, other files or inactive
 * preprocessor branches are not collected.
 *
 * @param {string} text
 * @param {Uint8Array} mask
 * @param {{family:string}} info
 * @param {number} [limit]
 * @returns {{table: Map<string, {name:string, type:any, start:number, end:number}>}}
 */
export function collectTypedefs(text, mask, info, limit = text.length) {
  const table = new Map();
  if (!info || info.family !== 'cpp') return { table };

  const endLimit = Math.min(limit, text.length);
  let braceDepth = 0;

  for (let i = 0; i < endLimit; i++) {
    if (mask[i] !== KIND.CODE) continue;
    const ch = text[i];
    if (ch === '{') {
      braceDepth += 1;
      continue;
    }
    if (ch === '}') {
      if (braceDepth > 0) braceDepth -= 1;
      continue;
    }
    if (braceDepth !== 0 || ch !== 't') continue;
    if (!text.startsWith('typedef', i)) continue;
    if (isWordChar(text[i - 1] || '') || isWordChar(text[i + 7] || '')) continue;

    const stop = findTypedefEnd(text, mask, i + 'typedef'.length, endLimit);
    if (stop < 0) break;

    const parsed = parseDeclarationChunk(text, mask, i + 'typedef'.length, stop);
    if (parsed.ok && parsed.name && !table.has(parsed.name)) {
      // `parseDeclarationChunk()` peels trailing arrays from `parsed.type` for
      // its own callers, so derive from the full declarator to keep layers
      // such as `Handlers[1 << 2]`.
      const type = deriveType(parsed.declarator, { kind: 'base', text: parsed.typeText });
      table.set(parsed.name, { name: parsed.name, type, start: i, end: stop });
    }

    // Braces inside `typedef struct { ... } X;` are balanced; skipping the
    // whole chunk keeps the global depth accounting unchanged.
    i = stop;
  }

  return { table };
}

/**
 * @param {string} text
 * @param {Uint8Array} mask
 * @param {number} start
 * @param {number} limit
 * @returns {number} index of the terminating top-level `;`, or -1
 */
function findTypedefEnd(text, mask, start, limit) {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  for (let i = start; i < limit; i++) {
    if (mask[i] !== KIND.CODE) continue;
    const ch = text[i];
    if (ch === '(') paren += 1;
    else if (ch === ')') {
      if (paren > 0) paren -= 1;
    } else if (ch === '[') bracket += 1;
    else if (ch === ']') {
      if (bracket > 0) bracket -= 1;
    } else if (ch === '{') brace += 1;
    else if (ch === '}') {
      if (brace === 0) return -1;
      brace -= 1;
    } else if (ch === ';' && paren === 0 && bracket === 0 && brace === 0) {
      return i;
    }
  }
  return -1;
}

/**
 * Expand aliases recursively into a fresh type tree. The input is never
 * mutated; cycle and depth-limit nodes carry `to: null` so all consumers can
 * stop safely.
 *
 * @param {any} type
 * @param {Map<string, {type:any}>} [table]
 * @param {{maxDepth?:number, depth?:number, path?:Set<string>}} [options]
 * @returns {any}
 */
export function expandType(type, table, options = {}) {
  if (!type) return type;
  const maxDepth = options.maxDepth ?? MAX_TYPEDEF_DEPTH;
  const depth = options.depth ?? 0;
  const path = options.path || new Set();

  switch (type.kind) {
    case 'base':
    case 'named': {
      const name = type.text || '';
      if (!table || !table.has(name)) return { ...type };
      if (path.has(name)) {
        return { kind: 'alias', text: name, to: null, typedef: true, cycle: true };
      }
      if (depth >= maxDepth) {
        return { kind: 'alias', text: name, to: null, typedef: true, truncated: true };
      }
      const nextPath = new Set(path);
      nextPath.add(name);
      return {
        kind: 'alias',
        text: name,
        typedef: true,
        to: expandType(table.get(name).type, table, {
          maxDepth,
          depth: depth + 1,
          path: nextPath,
        }),
      };
    }
    case 'pointer':
      return { ...type, to: expandType(type.to, table, options) };
    case 'array':
      return { ...type, of: expandType(type.of, table, options) };
    case 'function':
      return {
        ...type,
        returns: expandType(type.returns, table, options),
        params: (type.params || []).map((param) => ({
          ...param,
          typeNode: param.typeNode
            ? expandType(param.typeNode, table, options)
            : param.typeNode,
        })),
      };
    default:
      return { ...type };
  }
}

/**
 * Replace aliases by their expansion for display purposes. Cycle/truncated
 * aliases stop at the alias name so the result is always finite.
 * @param {any} type
 * @returns {any}
 */
export function stripAliases(type) {
  if (!type) return type;
  switch (type.kind) {
    case 'alias':
      return type.to ? stripAliases(type.to) : { kind: 'base', text: type.text };
    case 'pointer':
      return { ...type, to: stripAliases(type.to) };
    case 'array':
      return { ...type, of: stripAliases(type.of) };
    case 'function':
      return {
        ...type,
        returns: stripAliases(type.returns),
        params: (type.params || []).map((param) => ({
          ...param,
          typeNode: param.typeNode ? stripAliases(param.typeNode) : param.typeNode,
        })),
      };
    default:
      return { ...type };
  }
}

/** Does any alias in this subtree carry `truncated` or `cycle`? */
export function hasExpansionFlags(type, flag) {
  if (!type) return false;
  if (type.kind === 'alias') {
    if ((!flag || flag === 'cycle') && type.cycle) return true;
    if ((!flag || flag === 'truncated') && type.truncated) return true;
    return hasExpansionFlags(type.to, flag);
  }
  switch (type.kind) {
    case 'pointer':
      return hasExpansionFlags(type.to, flag);
    case 'array':
      return hasExpansionFlags(type.of, flag);
    case 'function':
      return (
        hasExpansionFlags(type.returns, flag) ||
        (type.params || []).some((param) => hasExpansionFlags(param.typeNode, flag))
      );
    default:
      return false;
  }
}

/**
 * All alias names reachable from a type, in source order and without repeats.
 * This is the `typedef` chain shown in the tree title.
 * @param {any} type
 * @param {string[]} out
 * @param {Set<string>} seen
 */
function collectAliasNames(type, out, seen) {
  if (!type) return;
  switch (type.kind) {
    case 'alias':
      if (!seen.has(type.text)) {
        seen.add(type.text);
        out.push(type.text);
      }
      collectAliasNames(type.to, out, seen);
      return;
    case 'pointer':
      collectAliasNames(type.to, out, seen);
      return;
    case 'array':
      collectAliasNames(type.of, out, seen);
      return;
    case 'function':
      collectAliasNames(type.returns, out, seen);
      for (const param of type.params || []) collectAliasNames(param.typeNode, out, seen);
      return;
    default:
      return;
  }
}

/**
 * Metadata used by the hierarchy rows: alias name, chain, expansion spelling
 * and truncation/cycle markers.
 * @param {any} type
 */
export function typeAliasInfo(type) {
  const truncated = hasExpansionFlags(type, 'truncated');
  const cycle = hasExpansionFlags(type, 'cycle');
  if (!type || type.kind !== 'alias') {
    return { aliasName: '', typedefChain: [], expandedTypeText: '', truncated, cycle };
  }

  const typedefChain = [];
  collectAliasNames(type, typedefChain, new Set());

  return {
    aliasName: type.text,
    typedefChain,
    expandedTypeText: spellType(stripAliases(type)),
    truncated,
    cycle,
  };
}
