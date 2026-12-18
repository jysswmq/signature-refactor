/**
 * Recursive-descent parser for C / C++ declarators (documented subset).
 *
 * Grammar implemented (simplified):
 *
 *   declaration  := specifier* declarator
 *   specifier    := storage | qualifier | builtin-type | tag-type
 *   declarator   := pointer* direct
 *   pointer      := ('*' | '&' | '&&') qualifier*
 *   direct       := name | '(' declarator ')' | ε
 *   direct       += direct '(' parameter-list ')'          (function suffix)
 *   direct       += direct '[' constant-expression? ']'    (array suffix)
 *
 * The parser works on absolute offsets into the original document plus the
 * per-character lexical mask, so every node keeps a source range. It never
 * throws: unsupported input yields `{ ok: false }` and the caller degrades.
 *
 * Supported shapes: plain prototypes, pointers/references, arrays, function
 * pointers as parameters, functions returning function pointers, arrays of
 * function pointers, parenthesised declarators such as `int (*p)[3]`.
 *
 * Not modelled (the caller falls back to the previous heuristic): member
 * pointers (`T C::*`), `decltype(...)` / `__typeof__(...)` types,
 * attributes containing parentheses, K&R parameter declarations, VLAs with
 * identifiers inside `[]`, and macro-expanded text.
 */

import { KIND } from './lex.js';
import { isWordChar, matchClose, splitTopLevel, trimRange } from './text.js';

const STORAGE = new Set([
  'typedef', 'static', 'extern', 'inline', 'register', 'constexpr',
  'consteval', 'constinit', 'thread_local', 'mutable', 'virtual', 'explicit',
  'friend', '__inline', '__forceinline',
]);

const QUALIFIERS = new Set(['const', 'volatile', 'restrict', '__restrict', '_Atomic']);

const BUILTIN = new Set([
  'void', 'bool', 'char', 'short', 'int', 'long', 'float', 'double', 'signed',
  'unsigned', 'wchar_t', 'char8_t', 'char16_t', 'char32_t', '_Bool',
  '_Complex', '__int8', '__int16', '__int32', '__int64', 'auto',
]);

const TAGGED = new Set(['struct', 'union', 'enum', 'class', 'typename']);

/** Keywords that can never be a declarator name. */
const NOT_A_NAME = new Set([...STORAGE, ...QUALIFIERS, ...BUILTIN, ...TAGGED]);

const ATTRIBUTE_WORDS = new Set(['__attribute__', '__declspec', 'alignas', '_Alignas']);

const UNSUPPORTED_TYPE_WORDS = new Set(['decltype', '__typeof__', '__typeof', 'typeof']);

export const MAX_DECLARATOR_DEPTH = 24;

function skipTrivia(text, mask, index, limit) {
  let i = index;
  while (i < limit) {
    if (mask[i] !== KIND.CODE) {
      i += 1;
      continue;
    }
    const ch = text[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    break;
  }
  return i;
}

function readWord(text, mask, index, limit) {
  let i = index;
  while (i < limit && mask[i] !== KIND.CODE) i += 1;
  if (i >= limit || mask[i] !== KIND.CODE) return null;
  if (!/[A-Za-z_$]/.test(text[i])) return null;
  let end = i + 1;
  while (end < limit && mask[end] === KIND.CODE && isWordChar(text[end])) end += 1;
  return { text: text.slice(i, end), start: i, end };
}

/** Consume `::name` and `<...>` suffixes of a qualified name. */
function consumeQualified(text, mask, word, limit) {
  let end = word.end;
  for (let guard = 0; guard < 64; guard += 1) {
    const at = skipTrivia(text, mask, end, limit);
    if (mask[at] !== KIND.CODE) return { end, ok: true };
    if (text.startsWith('::', at)) {
      const next = readWord(text, mask, at + 2, limit);
      if (!next) return { end, ok: false };
      end = next.end;
      continue;
    }
    if (text[at] === '<') {
      const close = matchClose(text, at, mask, '<', '>');
      if (close > at) {
        end = close + 1;
        continue;
      }
    }
    return { end, ok: true };
  }
  return { end, ok: false };
}

/**
 * @typedef {Object} TypeNode
 * @property {'base'|'named'|'pointer'|'array'|'function'|'alias'} kind
 * @property {string} [text]       base spelling / alias name
 * @property {'*'|'&'|'&&'} [ptr]
 * @property {string} [quals]
 * @property {TypeNode} [to]       pointer target; alias expansion when kind='alias'
 * @property {TypeNode} [of]       array element
 * @property {string} [size]
 * @property {TypeNode} [returns]  function return type
 * @property {any[]} [params]
 * @property {{open:number,close:number}} [origin]
 * @property {boolean} [variadic]
 * @property {boolean} [typedef]   alias created from a current-file typedef
 * @property {boolean} [truncated] alias expansion stopped at the depth limit
 * @property {boolean} [cycle]     alias expansion formed a cycle
 */

/**
 * @param {string} text
 * @returns {TypeNode}
 */
function baseNode(text) {
  return { kind: 'base', text };
}

/**
 * Type of the declared entity: `derive(declarator, specifier)`, i.e. start
 * from the specifier type and wrap it once per declarator operator while
 * walking from the outside in.
 *
 * @param {any} node
 * @param {TypeNode} type
 * @returns {TypeNode}
 */
export function deriveType(node, type) {
  if (!node) return type;
  switch (node.kind) {
    case 'name':
    case 'abstract':
      return type;
    case 'group':
      return deriveType(node.inner, type);
    case 'pointer':
      return deriveType(node.inner, {
        kind: 'pointer',
        ptr: node.ptr,
        quals: node.quals || '',
        to: type,
      });
    case 'array':
      return deriveType(node.inner, {
        kind: 'array',
        of: type,
        size: node.size,
      });
    case 'function':
      return deriveType(node.inner, {
        kind: 'function',
        returns: type,
        params: node.params || [],
        origin: { open: node.open, close: node.close },
      });
    default:
      return type;
  }
}

/**
 * Spell an abstract or named type in C declaration syntax.
 * `spellType(pointerToFunction, 'cb')` → `int (*cb)(int)`.
 *
 * @param {TypeNode|null|undefined} type
 * @param {string} [name]
 * @returns {string}
 */
export function spellType(type, name = '') {
  if (!type) return name;
  switch (type.kind) {
    case 'base':
    case 'named':
    case 'alias': {
      const base = type.text || '';
      if (!name) return base;
      return base ? `${base} ${name}` : name;
    }
    case 'pointer': {
      const inner = type.to || baseNode('');
      const needsParens = inner.kind === 'function' || inner.kind === 'array';
      const quals = type.quals ? ` ${type.quals}` : '';
      // `int *a`, `int * const a`, never `int * a`.
      const tail = name ? (quals ? `${quals} ${name}` : name) : quals;
      const decl = needsParens ? `(${type.ptr}${tail})` : `${type.ptr}${tail}`;
      return spellType(inner, decl);
    }
    case 'array': {
      const size = type.size || '';
      return spellType(type.of || baseNode(''), `${name}[${size}]`);
    }
    case 'function': {
      const params = (type.params || []).map((param) => {
        const node = param.typeNode || (param.type && typeof param.type === 'object' ? param.type : null);
        const isVararg = param.variadic || (node && node.kind === 'base' && node.text === '...');
        if (isVararg) return '...';
        const spelled = spellType(node, param.name || '');
        const defaultValue =
          typeof param.defaultValue === 'string' ? param.defaultValue.trim() : '';
        return defaultValue ? `${spelled} = ${defaultValue}` : spelled;
      });
      if (type.variadic && params[params.length - 1] !== '...') params.push('...');
      return spellType(type.returns || baseNode(''), `${name}(${params.join(', ')})`);
    }
    default:
      return name;
  }
}

/** True when the type can be written as a prefix in front of the name. */
export function isPrefixSpellable(type) {
  let current = type;
  for (let guard = 0; current && guard < 64; guard += 1) {
    if (current.kind === 'function' || current.kind === 'array') return false;
    if (current.kind !== 'pointer') return true;
    current = current.to;
  }
  return true;
}

/** Number of function types nested anywhere inside the type tree. */
export function countFunctionTypes(type) {
  if (!type) return 0;
  switch (type.kind) {
    case 'function': {
      let count = 1;
      for (const param of type.params || []) {
        const node = param.typeNode || (param.type && typeof param.type === 'object' ? param.type : null);
        count += countFunctionTypes(node);
      }
      return count + countFunctionTypes(type.returns);
    }
    case 'pointer':
      return countFunctionTypes(type.to);
    case 'array':
      return countFunctionTypes(type.of);
    case 'alias':
      return countFunctionTypes(type.to);
    default:
      return 0;
  }
}

/**
 * Parameters of the first function type reached through pointer/array
 * wrappers, or `null` when the type does not contain a function.
 * @param {TypeNode} type
 * @returns {RawParam[]|null}
 */
export function functionParamsOf(type) {
  let current = type;
  for (let guard = 0; current && guard < 64; guard += 1) {
    if (current.kind === 'function') return current.params || [];
    if (current.kind === 'pointer') {
      current = current.to;
      continue;
    }
    if (current.kind === 'array') {
      current = current.of;
      continue;
    }
    if (current.kind === 'alias') {
      current = current.to;
      continue;
    }
    return null;
  }
  return null;
}

/**
 * Classify how a function type is reached, used for the tree label prefix.
 * @param {TypeNode} type
 * @returns {'function'|'fn-pointer'|'fn-array'|'type'}
 */
export function typeShape(type) {
  let current = type;
  let sawPointer = false;
  let sawArray = false;
  for (let guard = 0; current && guard < 64; guard += 1) {
    if (current.kind === 'function') {
      if (sawArray) return 'fn-array';
      return sawPointer ? 'fn-pointer' : 'function';
    }
    if (current.kind === 'pointer') {
      sawPointer = true;
      current = current.to;
      continue;
    }
    if (current.kind === 'array') {
      sawArray = true;
      current = current.of;
      continue;
    }
    if (current.kind === 'alias') {
      current = current.to;
      continue;
    }
    return 'type';
  }
  return 'type';
}

/**
 * @typedef {Object} RawParam
 * @property {number} index
 * @property {string} text
 * @property {number} start
 * @property {number} end
 * @property {string} name
 * @property {number} nameStart
 * @property {number} nameEnd
 * @property {string} type
 * @property {TypeNode|null} typeNode
 * @property {boolean} typeSynthetic
 * @property {number} typeStart
 * @property {number} typeEnd
 * @property {number} declaratorStart exact start of the source declarator
 * @property {number} declaratorEnd exact end of the source declarator
 * @property {number} nameInsertPos
 * @property {string} suffix
 * @property {string} defaultValue
 * @property {boolean} variadic
 * @property {boolean} [optional]
 * @property {boolean} [usable]
 * @property {'named'|'unnamed'|'pattern'} [mode]
 */

/**
 * Locate the declaration's identifier on the `inner` chain (never inside a
 * parameter list).
 * @param {any} node
 */
function declaratorName(node) {
  let current = node;
  for (let guard = 0; current && guard < 64; guard += 1) {
    if (current.kind === 'name') return current;
    if (current.kind === 'abstract') return null;
    current = current.inner;
  }
  return null;
}

/**
 * Find the abstract-name insertion slot: inside the innermost parenthesised
 * declarator, after any `*` prefix. `int (*)(int)` → after `*`.
 * @param {any} node
 * @param {number} fallback
 */
function nameSlotOf(node, fallback) {
  let current = node;
  let slot = fallback;
  for (let guard = 0; current && guard < 64; guard += 1) {
    if (current.kind === 'abstract') return current.slot;
    if (current.kind === 'group') {
      current = current.inner;
      continue;
    }
    if (current.kind === 'pointer' || current.kind === 'array' || current.kind === 'function') {
      // The slot belongs to the direct declarator of this operator, which is
      // the innermost abstract node; keep looking.
      current = current.inner;
      continue;
    }
    return slot;
  }
  return slot;
}

function findDefaultEquals(text, mask, start, end) {
  let depth = 0;
  for (let i = start; i < end; i += 1) {
    if (mask[i] !== KIND.CODE) continue;
    const ch = text[i];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (depth > 0) depth -= 1;
    } else if (ch === '=' && depth === 0) {
      const next = text[i + 1];
      const prev = text[i - 1];
      if (next === '=' || next === '>') continue;
      if (prev === '=' || prev === '!' || prev === '<' || prev === '>') continue;
      return i;
    }
  }
  return -1;
}

/**
 * @param {string} text
 * @param {Uint8Array} mask
 * @param {number} start
 * @param {number} end
 * @param {number} index
 * @param {number} depth
 * @returns {RawParam}
 */
function parseParameterChunk(text, mask, start, end, index, depth) {
  const eq = findDefaultEquals(text, mask, start, end);
  const contentEnd = eq >= 0 ? trimRange(text, start, eq).end : end;
  const content = trimRange(text, start, contentEnd);
  const defaultValue = eq >= 0 ? text.slice(eq + 1, end).trim() : '';

  const voidRange = trimRange(text, start, end);
  const rawText = text.slice(voidRange.start, voidRange.end);

  if (rawText === '...') {
    return {
      index,
      text: rawText,
      start: voidRange.start,
      end: voidRange.end,
      name: '',
      nameStart: -1,
      nameEnd: -1,
      type: '...',
      typeNode: baseNode('...'),
      typeSynthetic: false,
      typeStart: voidRange.start,
      typeEnd: voidRange.end,
      declaratorStart: voidRange.start,
      declaratorEnd: voidRange.end,
      nameInsertPos: voidRange.start,
      suffix: '',
      defaultValue,
      variadic: true,
    };
  }

  const parsed = parseDeclarationChunk(text, mask, content.start, content.end, { depth: depth + 1 });
  if (!parsed.ok) {
    // Degrade: keep the whole chunk as an unnamed type, exactly like the old
    // heuristic did.
    return {
      index,
      text: rawText,
      start: voidRange.start,
      end: voidRange.end,
      name: '',
      nameStart: -1,
      nameEnd: -1,
      type: rawText,
      typeNode: null,
      typeSynthetic: false,
      typeStart: voidRange.start,
      typeEnd: voidRange.end,
      declaratorStart: voidRange.start,
      declaratorEnd: voidRange.end,
      nameInsertPos: voidRange.end,
      suffix: '',
      defaultValue,
      variadic: false,
    };
  }

  const core = parsed.coreDeclarator || parsed.declarator;
  const nameNode = declaratorName(core);
  const suffixSource = nameNode ? text.slice(nameNode.end, parsed.declaratorEnd).trim() : '';
  const typeSynthetic = !isPrefixSpellable(parsed.type);
  const typeText = spellType(parsed.type);

  let typeStart;
  let typeEnd;
  if (typeSynthetic) {
    typeStart = content.start;
    typeEnd = content.start;
  } else if (nameNode) {
    const typeRange = trimRange(text, parsed.typeStart, nameNode.start);
    typeStart = typeRange.start;
    typeEnd = typeRange.end;
  } else {
    typeStart = content.start;
    typeEnd = content.end;
  }

  const suffix = typeSynthetic ? '' : suffixSource;
  return {
    index,
    text: rawText,
    start: voidRange.start,
    end: voidRange.end,
    name: nameNode ? nameNode.name : '',
    nameStart: nameNode ? nameNode.start : -1,
    nameEnd: nameNode ? nameNode.end : -1,
    type: typeText,
    typeNode: parsed.type,
    typeSynthetic,
    typeStart,
    typeEnd,
    // `typeStart` is deliberately collapsed for synthetic declarators, but
    // extraction needs the exact source slice: leading comments and default
    // values must stay outside it.
    declaratorStart: parsed.typeStart,
    declaratorEnd: parsed.declaratorEnd,
    nameInsertPos: nameNode ? nameNode.start : nameSlotOf(core, content.end),
    suffix,
    defaultValue,
    optional: suffix.trimStart().startsWith(':'),
    variadic: false,
    mode: nameNode ? 'named' : 'unnamed',
    usable: parsed.specifierText !== '',
  };
}

/**
 * Parse one C / C++ parameter chunk (declaration + optional default value).
 * Exported for the signature parser, which keeps its own Param shape.
 *
 * @param {string} text
 * @param {Uint8Array} mask
 * @param {number} start
 * @param {number} end
 * @param {number} index
 * @returns {RawParam}
 */
export function parseCParameter(text, mask, start, end, index) {
  const trimmed = trimRange(text, start, end);
  return parseParameterChunk(text, mask, trimmed.start, trimmed.end, index, 0);
}

/**
 * @param {string} text
 * @param {Uint8Array} mask
 * @param {number} open
 * @param {number} close
 * @param {number} depth
 * @returns {RawParam[]}
 */
function parseParameterList(text, mask, open, close, depth) {
  const chunks = splitTopLevel(text, open + 1, close, mask, { angles: false });
  /** @type {RawParam[]} */
  const params = [];
  for (const chunk of chunks) {
    const trimmed = trimRange(text, chunk.start, chunk.end);
    if (trimmed.start >= trimmed.end) continue;
    const param = parseParameterChunk(text, mask, chunk.start, chunk.end, params.length, depth);
    if (param.variadic) {
      // `void f(void)` is a single unnamed void parameter, not varargs.
      if (params.length === 0 && text.slice(trimmed.start, trimmed.end) === '...') {
        params.push(param);
      } else {
        params.push(param);
      }
      continue;
    }
    params.push(param);
  }
  // Collapse `f(void)`.
  if (params.length === 1 && !params[0].name && !params[0].variadic && params[0].type === 'void') {
    const source = text.slice(params[0].start, params[0].end);
    if (/^void$/.test(source.trim())) return [];
  }
  return params;
}

/**
 * @param {string} text
 * @param {Uint8Array} mask
 * @param {number} pos
 * @param {number} limit
 * @param {number} depth
 * @returns {{node:any,end:number}|null}
 */
function parseDeclarator(text, mask, pos, limit, depth) {
  if (depth > MAX_DECLARATOR_DEPTH) return null;
  let i = skipTrivia(text, mask, pos, limit);
  /** @type {any[]} */
  const prefixes = [];

  for (let guard = 0; guard < 64; guard += 1) {
    const at = skipTrivia(text, mask, i, limit);
    if (at >= limit || mask[at] !== KIND.CODE) break;
    const ch = text[at];
    if (ch !== '*' && ch !== '&') break;
    let ptr = ch;
    let end = at + 1;
    if (ch === '&' && text[end] === '&' && mask[end] === KIND.CODE) {
      ptr = '&&';
      end += 1;
    }
    const quals = [];
    for (let qGuard = 0; qGuard < 8; qGuard += 1) {
      const q = skipTrivia(text, mask, end, limit);
      const word = readWord(text, mask, q, limit);
      if (word && QUALIFIERS.has(word.text)) {
        quals.push(word.text);
        end = word.end;
        continue;
      }
      break;
    }
    prefixes.push({ ptr, quals: quals.join(' '), start: at, end });
    i = end;
  }

  const direct = parseDirect(text, mask, i, limit, depth);
  if (!direct) return null;

  /** @type {any} */
  let node = direct.node;
  for (let k = prefixes.length - 1; k >= 0; k -= 1) {
    node = {
      kind: 'pointer',
      ptr: prefixes[k].ptr,
      quals: prefixes[k].quals,
      inner: node,
      start: prefixes[k].start,
      end: direct.end,
    };
  }
  return { node, end: direct.end };
}

/**
 * @param {string} text
 * @param {Uint8Array} mask
 * @param {number} pos
 * @param {number} limit
 * @param {number} depth
 */
function parseDirect(text, mask, pos, limit, depth) {
  let i = skipTrivia(text, mask, pos, limit);
  let node;

  if (i < limit && mask[i] === KIND.CODE && text[i] === '(') {
    const inner = parseDeclarator(text, mask, i + 1, limit, depth + 1);
    if (!inner) return null;
    const close = skipTrivia(text, mask, inner.end, limit);
    if (close >= limit || mask[close] !== KIND.CODE || text[close] !== ')') return null;
    node = { kind: 'group', inner: inner.node, start: i, end: close + 1 };
    i = close + 1;
  } else {
    const word = readWord(text, mask, i, limit);
    if (word && !NOT_A_NAME.has(word.text)) {
      node = { kind: 'name', name: word.text, start: word.start, end: word.end };
      i = word.end;
    } else {
      node = { kind: 'abstract', slot: i, start: i, end: i };
    }
  }

  for (let guard = 0; guard < 64; guard += 1) {
    const at = skipTrivia(text, mask, i, limit);
    if (at >= limit || mask[at] !== KIND.CODE) break;
    const ch = text[at];
    if (ch === '(') {
      const close = matchClose(text, at, mask, '(', ')');
      if (close < 0) return null;
      const params = parseParameterList(text, mask, at, close, depth + 1);
      node = {
        kind: 'function',
        inner: node,
        open: at,
        close,
        params,
        variadic: params.length > 0 && params[params.length - 1].variadic,
        start: node.start,
        end: close + 1,
      };
      i = close + 1;
      continue;
    }
    if (ch === '[') {
      const close = matchClose(text, at, mask, '[', ']');
      if (close < 0) return null;
      node = {
        kind: 'array',
        inner: node,
        open: at,
        close,
        size: text.slice(at + 1, close).trim(),
        start: node.start,
        end: close + 1,
      };
      i = close + 1;
      continue;
    }
    break;
  }
  return { node, end: i };
}

/**
 * Parse declarator specifiers. Returns the range of the whole specifier
 * sequence and the range of the *type* part (storage classes removed).
 *
 * @param {string} text
 * @param {Uint8Array} mask
 * @param {number} start
 * @param {number} limit
 */
function parseSpecifiers(text, mask, start, limit) {
  let i = start;
  let end = start;
  let typeStart = -1;
  let typeEnd = start;
  let sawType = false;
  let sawAnything = false;
  let tagPending = false;

  for (let guard = 0; guard < 128; guard += 1) {
    const at = skipTrivia(text, mask, i, limit);
    if (at >= limit || mask[at] !== KIND.CODE) break;

    if (text.startsWith('[[', at)) {
      const close = text.indexOf(']]', at);
      if (close < 0 || close + 2 > limit) break;
      i = close + 2;
      end = i;
      continue;
    }

    const word = readWord(text, mask, at, limit);
    if (!word) break;
    const value = word.text;

    if (ATTRIBUTE_WORDS.has(value)) {
      const after = skipTrivia(text, mask, word.end, limit);
      if (text[after] === '(' && mask[after] === KIND.CODE) {
        const close = matchClose(text, after, mask, '(', ')');
        if (close < 0) break;
        i = close + 1;
        end = i;
        sawAnything = true;
        continue;
      }
    }

    if (UNSUPPORTED_TYPE_WORDS.has(value)) {
      return { ok: false };
    }

    if (STORAGE.has(value)) {
      i = word.end;
      end = i;
      sawAnything = true;
      continue;
    }

    if (QUALIFIERS.has(value)) {
      if (typeStart < 0) typeStart = word.start;
      i = word.end;
      end = i;
      typeEnd = i;
      sawAnything = true;
      continue;
    }

    if (BUILTIN.has(value) || TAGGED.has(value)) {
      if (typeStart < 0) typeStart = word.start;
      sawType = true;
      tagPending = TAGGED.has(value);
      i = word.end;
      end = i;
      typeEnd = i;
      sawAnything = true;
      continue;
    }

    if (tagPending) {
      const qualified = consumeQualified(text, mask, word, limit);
      if (!qualified.ok) break;
      if (typeStart < 0) typeStart = word.start;
      sawType = true;
      tagPending = false;
      i = qualified.end;
      end = qualified.end;
      typeEnd = qualified.end;
      continue;
    }

    // An identifier: either the type name or the declarator name.
    const qualified = consumeQualified(text, mask, word, limit);
    if (!qualified.ok) break;
    const after = skipTrivia(text, mask, qualified.end, limit);
    const nextWord = readWord(text, mask, after, limit);
    const nextChar = after < limit && mask[after] === KIND.CODE ? text[after] : '';
    // `Foo x`, `Foo *x` → Foo is the type. `Foo (` is only a type when no
    // type has been seen yet (`Foo (*cb)(int)`); otherwise it is the function
    // name being declared (`int add(...)`).
    const looksLikeType =
      nextWord !== null ||
      nextChar === '*' ||
      nextChar === '&' ||
      (nextChar === '(' && !sawType);

    if (!looksLikeType) break;

    if (typeStart < 0) typeStart = word.start;
    sawType = true;
    i = qualified.end;
    end = qualified.end;
    typeEnd = qualified.end;
    sawAnything = true;
  }

  // A bare qualified name (`Foo`, `std::vector<int>`, `const Foo`) is a type.
  if (!sawType) {
    const at = skipTrivia(text, mask, end, limit);
    const word = readWord(text, mask, at, limit);
    if (word && !NOT_A_NAME.has(word.text)) {
      const qualified = consumeQualified(text, mask, word, limit);
      if (qualified.ok) {
        const after = skipTrivia(text, mask, qualified.end, limit);
        if (after >= limit) {
          if (typeStart < 0) typeStart = word.start;
          end = qualified.end;
          typeEnd = end;
          sawType = true;
          sawAnything = true;
        }
      }
    }
  }

  return {
    ok: true,
    start,
    end,
    sawType,
    sawAnything,
    typeStart: typeStart < 0 ? start : typeStart,
    typeEnd,
    specifierText: text.slice(start, end).replace(/\s+/g, ' ').trim(),
    typeText: typeStart >= 0 ? text.slice(typeStart, typeEnd).replace(/\s+/g, ' ').trim() : '',
  };
}

/**
 * Strip array suffixes that are written after the name (`a[3]`, `*a[3]`) so
 * the type chip stays editable, exactly like the old heuristic.
 *
 * @param {any} node
 */
function peelTrailingArrays(node) {
  /** @type {any[]} */
  const pointers = [];
  let current = node;
  // `int *a[3]` parses as pointer(array(name)): the array suffix binds to the
  // name, the pointer is spelled before it.
  while (current && current.kind === 'pointer') {
    pointers.push(current);
    current = current.inner;
  }
  if (!current || current.kind !== 'array') return null;
  let base = current;
  while (base.kind === 'array') base = base.inner;
  if (!base || (base.kind !== 'name' && base.kind !== 'abstract')) return null;
  let core = base;
  for (let k = pointers.length - 1; k >= 0; k -= 1) {
    core = { kind: 'pointer', ptr: pointers[k].ptr, quals: pointers[k].quals, inner: core };
  }
  return { core, complete: true };
}

/**
 * @typedef {Object} ParsedDeclaration
 * @property {boolean} ok
 * @property {string} [reason]
 * @property {string} specifierText
 * @property {string} typeText
 * @property {number} typeStart
 * @property {number} typeEnd
 * @property {string} name
 * @property {number} nameStart
 * @property {number} nameEnd
 * @property {number} nameInsertPos
 * @property {any} declarator
 * @property {any} coreDeclarator
 * @property {number} declaratorEnd
 * @property {TypeNode|null} type
 * @property {boolean} typeSynthetic
 * @property {RawParam[]|null} params
 * @property {{open:number,close:number}|null} paramList
 * @property {string} [bitfield]
 */

/**
 * Parse `specifiers declarator` inside `[start, end)`.
 *
 * @param {string} text
 * @param {Uint8Array} mask
 * @param {number} start
 * @param {number} end
 * @param {{depth?:number}} [options]
 * @returns {ParsedDeclaration}
 */
export function parseDeclarationChunk(text, mask, start, end, options = {}) {
  const depth = options.depth || 0;
  const empty = {
    ok: false,
    reason: 'empty',
    specifierText: '',
    typeText: '',
    typeStart: start,
    typeEnd: start,
    name: '',
    nameStart: -1,
    nameEnd: -1,
    nameInsertPos: start,
    declarator: null,
    coreDeclarator: null,
    declaratorEnd: start,
    type: null,
    typeSynthetic: false,
    params: null,
    paramList: null,
  };
  const content = trimRange(text, start, end);
  if (content.start >= content.end) return empty;

  const spec = parseSpecifiers(text, mask, content.start, content.end);
  if (!spec.ok) return { ...empty, reason: 'unsupported-specifier' };

  const declarator = parseDeclarator(text, mask, spec.end, content.end, depth);
  if (!declarator) return { ...empty, reason: 'declarator', typeText: spec.typeText };

  let declaratorEnd = declarator.end;
  let bitfield = '';
  const colon = skipTrivia(text, mask, declaratorEnd, content.end);
  if (colon < content.end && mask[colon] === KIND.CODE && text[colon] === ':') {
    bitfield = text.slice(colon, content.end).replace(/\s+/g, ' ').trim();
    declaratorEnd = content.end;
  }

  const leftover = skipTrivia(text, mask, declaratorEnd, content.end);
  if (leftover < content.end) {
    // The declarator did not consume the whole chunk (e.g. `int (int)`).
    return { ...empty, reason: 'leftover', typeText: spec.typeText, declaratorEnd };
  }

  const node = declarator.node;
  const nameNode = declaratorName(node);
  const base = baseNode(spec.typeText);
  let core = node;
  let type = deriveType(node, base);

  const peeled = peelTrailingArrays(node);
  if (peeled && !bitfield) {
    core = peeled.core;
    type = deriveType(core, base);
  }

  const nameInsertPos = nameNode ? nameNode.start : nameSlotOf(node, content.end);

  let typeSynthetic = !isPrefixSpellable(type);
  if (bitfield && (type.kind === 'function' || type.kind === 'array')) typeSynthetic = true;

  let params = null;
  let paramList = null;
  if (nameNode && type.kind === 'function') {
    params = type.params || [];
    paramList = type.origin || null;
  }

  return {
    ok: true,
    specifierText: spec.specifierText,
    typeText: spec.typeText,
    typeStart: spec.typeStart,
    typeEnd: spec.typeEnd,
    name: nameNode ? nameNode.name : '',
    nameStart: nameNode ? nameNode.start : -1,
    nameEnd: nameNode ? nameNode.end : -1,
    nameInsertPos,
    declarator: node,
    coreDeclarator: core,
    declaratorEnd,
    type,
    typeSynthetic,
    params,
    paramList,
    bitfield,
  };
}

/**
 * Parse a full declaration starting at `start` and return the terminating
 * position and kind. Used by the nested-declarator entry point.
 *
 * @param {string} text
 * @param {Uint8Array} mask
 * @param {number} start
 * @param {number} limit
 * @returns {{parsed: ParsedDeclaration, after:number}|null}
 */
export function parseDeclarationAt(text, mask, start, limit) {
  const parsed = parseDeclarationChunk(text, mask, start, limit, {});
  if (!parsed.ok) return null;
  let after = skipTrivia(text, mask, parsed.declaratorEnd, limit);
  return { parsed, after };
}
