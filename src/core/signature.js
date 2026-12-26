/**
 * Function-signature parser.
 *
 * Given a document text and a cursor offset it produces a *model* of the
 * function declaration the cursor touches: name range, return-type range,
 * parameters with their own name/type ranges, the body range and the kind of
 * declaration (definition / prototype / arrow function).
 *
 * Two styles are supported:
 *   - `cpp`  C / C++ / CUDA / Objective-C:  `ret Class::name(args) [const|noexcept] [{]`
 *   - `ts`   TypeScript / JavaScript:       `function name(args): ret {` , `name(args): ret {`,
 *                                           `const name = (args): ret => ...`
 * Anything else falls back to the C++ style and is refined when a `:` typed
 * parameter list is detected.
 *
 * The parser is deliberately heuristic but conservative: whenever it cannot
 * prove a shape it returns `null` instead of guessing, and the caller degrades
 * to a friendly error message.
 */

import { KIND, classifyCode } from './lex.js';
import { isSupportedLanguage, langInfo } from './lang.js';
import { t as m } from '../i18n.js';
import {
  findWordAt,
  isWordChar,
  matchClose,
  skipSpaceBackward,
  skipSpaceForward,
  splitParamListChunks,
  splitTopLevel,
  trimRange,
} from './text.js';
import {
  isPrefixSpellable,
  parseCParameter,
  parseDeclarationChunk,
  spellType,
} from './ctype.js';
import { collectTypedefs } from './typedefs.js';
import { findPyTopLevelAssign } from './pyargs.js';

export const PARAM_MODES = Object.freeze({ named: 'named', unnamed: 'unnamed', pattern: 'pattern' });

const CPP_TYPE_WORDS = new Set([
  'void', 'bool', 'char', 'short', 'int', 'long', 'float', 'double', 'signed', 'unsigned', 'auto',
  'wchar_t', 'char8_t', 'char16_t', 'char32_t', 'const', 'volatile', 'struct', 'class', 'enum',
  'typename', 'register', 'mutable', 'static', 'constexpr', 'inline', 'restrict', '__restrict',
]);

const CPP_PREFIX_SPECIFIERS =
  /^(?:\s*(?:static|inline|virtual|explicit|constexpr|consteval|constinit|extern|friend|thread_local|mutable|register|__inline|__forceinline|__declspec\s*\([^()]*\)|__attribute__\s*\(\((?:[^()]|\([^()]*\))*\)\))(?![A-Za-z0-9_$]))+/;

/**
 * Method modifiers that may precede a Java / C# return type. They are stripped
 * from the editable return-type range but stay in the source untouched.
 */
const JAVA_METHOD_MODIFIERS = new Set([
  'public', 'private', 'protected', 'static', 'final', 'abstract',
  'synchronized', 'native', 'strictfp', 'default', 'transient', 'volatile',
]);

const CSHARP_METHOD_MODIFIERS = new Set([
  'public', 'private', 'protected', 'internal', 'static', 'abstract', 'virtual',
  'sealed', 'override', 'async', 'extern', 'unsafe', 'partial', 'new', 'readonly', 'ref',
]);

/**
 * Language-specific declaration heads that look like `return name(params)`
 * but are type/constructor/accessor declarations we cannot rewrite safely.
 * Matching these prefixes makes the parser fail closed (`not-a-function`)
 * instead of exposing a bogus editable signature.
 */
const JAVA_TYPE_DECLARATION_HEAD = /\b(?:class|interface|enum|record)\b/;
const CSHARP_TYPE_DECLARATION_HEAD = /\b(?:class|struct|interface|enum|record|delegate)\b/;
const DART_UNSUPPORTED_HEAD =
  /@|\b(?:class|mixin|extension|enum|typedef|factory|const|final|var|late|covariant|external|abstract|get|set|operator|required)\b/;

const TS_KEYWORDS_BEFORE_NAME = new Set([
  'type', 'interface', 'class', 'enum', 'namespace', 'module', 'import', 'declare', 'extends',
  'implements', 'abstract',
]);

/**
 * Words that can never appear inside a *type*, but do appear right before a call
 * that is the body of a statement:
 *
 *   else square_of_distance(x, y, z);
 *   return compute(a, b);
 *   if (ready) flush();
 *
 * The backwards return-type scan happily walks over `else`, so without this
 * guard `else` was parsed as the return type and the call never resolved to its
 * declaration (which also made the call site unreorderable).
 */
const NOT_A_TYPE_WORD =
  /\b(?:else|return|do|case|default|goto|throw|break|continue|if|while|for|switch|sizeof|new|delete|co_return|co_await|co_yield|using|namespace|typedef|public|private|protected|operator|this|template|static_assert|friend)\b/;

/**
 * @typedef {Object} Param
 * @property {number} index
 * @property {string} text        full parameter text
 * @property {number} start
 * @property {number} end
 * @property {string} name        '' when the parameter has no name
 * @property {number} nameStart   -1 when unnamed
 * @property {number} nameEnd
 * @property {string} type
 * @property {number} typeStart
 * @property {number} typeEnd
 * @property {number} declaratorStart exact source declarator start, or -1
 * @property {number} declaratorEnd exact source declarator end, or -1
 * @property {number} nameInsertPos where a name would be inserted when unnamed
 * @property {string} suffix      e.g. '[3]' or ': 3' (bitfield)
 * @property {string} defaultValue
 * @property {boolean} [optional]
 * @property {boolean} [variadic]
 * @property {''|'*'|'**'} [star] Python `*args` / `**kwargs` marker
 * @property {'named'|'unnamed'|'pattern'} [mode]
 * @property {any} [typeNode] shallow declarator type node for this parameter
 * @property {boolean} [typeSynthetic]
 */

/**
 * @typedef {Object} FunctionModel
 * @property {string} name
 * @property {number} nameStart
 * @property {number} nameEnd
 * @property {string} qualifier      e.g. 'Foo::'
 * @property {string} [scopeKey] Python lexical scope identity (class/def header chain)
 * @property {number} headStart
 * @property {number} headEnd
 * @property {{text: string, start: number, end: number, synthetic?: boolean}} returnType
 * @property {'before'|'after'} returnTypePosition
 * @property {Param[]} params
 * @property {{start:number,end:number}[]} [paramChunks]
 * @property {number} paramListOpen
 * @property {number} paramListClose
 * @property {'definition'|'declaration'|'arrow'} kind
 * @property {'function'|'method'|'arrow'|'constructor'} syntax
 * @property {number} bodyStart
 * @property {number} bodyEnd
 * @property {'cpp'|'ts'|'py'} style
 * @property {any} [structured] parsed return/parameter declarator nodes (C++ style)
 * @property {boolean} [structureOnly]
 * @property {string} [signatureText]
 */

/* ------------------------------------------------------------------ */
/* small helpers                                                       */
/* ------------------------------------------------------------------ */

/** First code character at or after `start` (skipping ws/comments), or -1. */
function nextSignificant(text, mask, start, limit = text.length) {
  let i = start;
  while (i < limit) {
    if (mask[i] !== KIND.CODE) {
      i++;
      continue;
    }
    if (/\s/.test(text[i])) {
      i++;
      continue;
    }
    return i;
  }
  return -1;
}

/** Index of the first top-level `ch` in [start, end), or -1. */
function findTopLevelChar(text, mask, start, end, ch, { angles = false } = {}) {
  let depth = 0;
  let angleDepth = 0;
  let prevSig = '';
  for (let i = start; i < end; i++) {
    if (mask[i] !== KIND.CODE) {
      let j = i;
      while (j < end && mask[j] !== KIND.CODE) j++;
      i = j - 1;
      continue;
    }
    const c = text[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      if (depth > 0) depth--;
    } else if (angles && depth === 0) {
      if (c === '<' && (isWordChar(prevSig) || prevSig === '>' || prevSig === ':')) angleDepth++;
      else if (c === '>' && angleDepth > 0) angleDepth--;
    }
    if (c === ch && depth === 0 && angleDepth === 0) {
      // do not mistake ==, <=, >=, != , => or :: for the operator we want
      const nextChar = text[i + 1];
      if (ch === '=' && (nextChar === '=' || nextChar === '>')) {
        prevSig = c;
        continue;
      }
      if ((c === '=' || c === '>') && '=!<>+-*/%&|^'.includes(text[i - 1])) {
        prevSig = c;
        continue;
      }
      if (ch === ':' && (text[i + 1] === ':' || text[i - 1] === ':')) {
        prevSig = c;
        continue;
      }
      return i;
    }
    if (!/\s/.test(c)) prevSig = c;
  }
  return -1;
}

/* ------------------------------------------------------------------ */
/* parameter parsing                                                   */
/* ------------------------------------------------------------------ */

/** @returns {Param|null} */
function makeParam(text, index, start, end) {
  return {
    index,
    text: text.slice(start, end),
    start,
    end,
    name: '',
    nameStart: -1,
    nameEnd: -1,
    type: '',
    typeStart: start,
    typeEnd: start,
    declaratorStart: -1,
    declaratorEnd: -1,
    nameInsertPos: start,
    suffix: '',
    defaultValue: '',
    optional: false,
    variadic: false,
    mode: PARAM_MODES.unnamed,
  };
}

function isAllTypeWords(text) {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return false;
  return words.every((word) => CPP_TYPE_WORDS.has(word.replace(/[*&]+$/, '')));
}

/**
 * Locate the declarator name inside a C/C++ parameter chunk.
 * @returns {{start:number,end:number}|null} name range
 */
function findCppDeclaratorName(text, mask, start, end) {
  let depth = 0;
  for (let i = end - 1; i >= start; i--) {
    if (mask[i] !== KIND.CODE) continue;
    const ch = text[i];
    if (ch === ')' || ch === ']' || ch === '}') {
      depth++;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      if (depth > 0) depth--;
      continue;
    }
    if (depth > 0 || !isWordChar(ch)) continue;

    let wordStart = i;
    while (wordStart > start && isWordChar(text[wordStart - 1])) wordStart--;
    const token = text.slice(wordStart, i + 1);
    if (/^[0-9]/.test(token)) continue;

    const before = text.slice(start, wordStart);
    const prevChar = before.replace(/\s+$/, '').slice(-1);
    const tail = text.slice(i + 1, end);

    // `std::string` — the token is the tail of a qualified type, not a name.
    if (prevChar === ':') return null;
    // `MyType*`, `MyType&&` — trailing declarator punctuation means no name.
    if (!/^(?:\s*\[[^\]]*\]\s*)*(?::\s*\d+\s*)?$/.test(tail)) return null;
    // Nothing precedes the token: the chunk is a bare type.
    if (before.trim() === '') return null;
    // `unsigned long`, `const int` — type keywords are never names.
    if (CPP_TYPE_WORDS.has(token) && isAllTypeWords(before)) return null;
    return { start: wordStart, end: i + 1 };
  }
  return null;
}

/**
 * Parse a C/C++ parameter with the recursive-descent declarator parser.
 * Returns `null` when the chunk has an exotic shape, so the legacy heuristic
 * below can degrade exactly like before.
 */
function parseCppParamNested(text, mask, start, end, index) {
  const raw = parseCParameter(text, mask, start, end, index);
  if (!raw.usable) return null;

  const param = makeParam(text, index, start, end);
  param.text = raw.text;
  param.start = raw.start;
  param.end = raw.end;
  param.name = raw.name;
  param.nameStart = raw.nameStart;
  param.nameEnd = raw.nameEnd;
  param.type = raw.type;
  param.typeNode = raw.typeNode;
  param.typeSynthetic = raw.typeSynthetic;
  param.typeStart = raw.typeStart;
  param.typeEnd = raw.typeEnd;
  param.declaratorStart = raw.declaratorStart;
  param.declaratorEnd = raw.declaratorEnd;
  param.nameInsertPos = raw.nameInsertPos;
  param.suffix = raw.suffix;
  param.defaultValue = raw.defaultValue;
  param.optional = raw.optional;
  param.variadic = raw.variadic;
  param.mode = raw.mode === 'named' ? PARAM_MODES.named : PARAM_MODES.unnamed;
  return param;
}

function parseCppParam(text, mask, start, end, index) {
  const nested = parseCppParamNested(text, mask, start, end, index);
  if (nested) return nested;
  return parseCppParamLegacy(text, mask, start, end, index);
}

function parseCppParamLegacy(text, mask, start, end, index) {
  const param = makeParam(text, index, start, end);

  // default argument
  const eq = findTopLevelChar(text, mask, start, end, '=', { angles: true });
  let contentEnd = end;
  if (eq > 0) {
    const value = trimRange(text, eq + 1, end);
    param.defaultValue = value.text;
    contentEnd = eq;
  }

  const content = trimRange(text, start, contentEnd);
  if (content.start >= content.end) return param;
  const inner = text.slice(content.start, content.end);

  // `...` alone (C varargs) or a trailing `...` pack
  if (inner === '...') {
    param.variadic = true;
    param.type = '...';
    param.typeStart = content.start;
    param.typeEnd = content.end;
    param.nameInsertPos = content.end;
    return param;
  }

  const nameRange = findCppDeclaratorName(text, mask, content.start, content.end);
  if (!nameRange) {
    param.type = inner;
    param.typeStart = content.start;
    param.typeEnd = content.end;
    param.nameInsertPos = content.end;
    param.mode = inner.includes('...') ? PARAM_MODES.unnamed : PARAM_MODES.unnamed;
    param.variadic = /\.\.\.\s*$/.test(inner);
    return param;
  }

  const typeRange = trimRange(text, content.start, nameRange.start);
  const suffixRange = trimRange(text, nameRange.end, content.end);

  param.name = text.slice(nameRange.start, nameRange.end);
  param.nameStart = nameRange.start;
  param.nameEnd = nameRange.end;
  param.type = typeRange.text;
  param.typeStart = typeRange.start;
  param.typeEnd = typeRange.end;
  param.nameInsertPos = nameRange.start;
  param.suffix = suffixRange.text;
  param.mode = PARAM_MODES.named;
  if (param.suffix.startsWith(':')) param.optional = true;
  return param;
}

function parseTsParam(text, mask, start, end, index) {
  const param = makeParam(text, index, start, end);

  const eq = findTopLevelChar(text, mask, start, end, '=');
  let contentEnd = end;
  if (eq > 0) {
    const value = trimRange(text, eq + 1, end);
    param.defaultValue = value.text;
    contentEnd = eq;
  }

  const content = trimRange(text, start, contentEnd);
  if (content.start >= content.end) return param;

  const colon = findTopLevelChar(text, mask, content.start, content.end, ':');

  let nameStart = content.start;
  let nameEnd = colon > 0 ? colon : content.end;
  const nameRange = trimRange(text, nameStart, nameEnd);

  let typeText = '';
  if (colon > 0) {
    const typeRange = trimRange(text, colon + 1, content.end);
    typeText = typeRange.text;
    param.typeStart = typeRange.start;
    param.typeEnd = typeRange.end;
  } else {
    param.typeStart = content.start;
    param.typeEnd = content.start;
  }
  param.type = typeText;

  let rawName = text.slice(nameRange.start, nameRange.end);
  // `...rest`
  if (rawName.startsWith('...')) {
    param.variadic = true;
    rawName = rawName.slice(3).trimStart();
    nameStart = nameRange.end - rawName.length;
  }
  // `name?: T` / `name!: T`
  if (rawName.endsWith('?') || rawName.endsWith('!')) {
    param.optional = rawName.endsWith('?');
    rawName = rawName.slice(0, -1).trimEnd();
    nameEnd = nameStart + rawName.length;
  }

  param.name = rawName;
  param.nameInsertPos = nameStart;
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(rawName)) {
    param.nameStart = nameStart;
    param.nameEnd = nameEnd;
    param.mode = PARAM_MODES.named;
  } else if (rawName.length > 0) {
    // destructuring pattern or similar: displayed but not directly renameable
    param.nameStart = nameStart;
    param.nameEnd = nameEnd;
    param.mode = PARAM_MODES.pattern;
  }
  return param;
}

/**
 * @returns {{params: Param[], chunks: {start:number,end:number}[]}}
 */
export function parseParamList(text, mask, style, open, close) {
  /** @type {Param[]} */
  const params = [];
  if (style === 'py') {
    if (open < 0 || close < 0 || close <= open + 1) return { params, chunks: [] };
    const result = parsePyParamListResult(text, mask, open, close);
    return result.ok
      ? { params: result.params, chunks: result.chunks }
      : { params: [], chunks: [] };
  }
  if (open < 0 || close < 0 || close <= open + 1) {
    return { params, chunks: [] };
  }
  const chunks = splitParamListChunks(text, mask, open, close);
  for (const chunk of chunks) {
    const trimmed = trimRange(text, chunk.start, chunk.end);
    if (trimmed.start >= trimmed.end) continue;
    const param =
      style === 'cpp'
        ? parseCppParam(text, mask, trimmed.start, trimmed.end, params.length)
        : parseTsParam(text, mask, trimmed.start, trimmed.end, params.length);
    if (!param) continue;
    params.push(param);
  }
  // C/C++ `f(void)` means "no parameters"
  if (
    style === 'cpp' &&
    params.length === 1 &&
    params[0].mode === PARAM_MODES.unnamed &&
    params[0].type === 'void'
  ) {
    return { params: [], chunks: [] };
  }
  return { params, chunks };
}

/* ------------------------------------------------------------------ */
/* post-parameter classification                                       */
/* ------------------------------------------------------------------ */

/** Scan forward to the `{` that opens the body, ignoring () [] <> */
function scanToBody(text, mask, start) {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (mask[i] !== KIND.CODE) {
      let j = i;
      while (j < text.length && mask[j] !== KIND.CODE) j++;
      i = j - 1;
      continue;
    }
    const ch = text[i];
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') {
      if (depth > 0) depth--;
    } else if (depth === 0) {
      if (ch === '{') return i;
      if (ch === ';') return -1;
      if (ch === '}') return -1;
    }
  }
  return -1;
}

/** `-> ret` trailing return type used by C++11 functions: returns range after `->`. */
function parseTrailingReturn(text, mask, start) {
  let i = start;
  let angleDepth = 0;
  while (i < text.length) {
    if (mask[i] !== KIND.CODE) {
      i++;
      continue;
    }
    const ch = text[i];
    if (ch === '<') angleDepth++;
    else if (ch === '>' && angleDepth > 0) angleDepth--;
    else if (angleDepth === 0 && (ch === '{' || ch === ';')) break;
    i++;
  }
  const range = trimRange(text, start, i);
  return range.start >= range.end ? null : range;
}

const CPP_POST_MODIFIERS = ['const', 'volatile', 'override', 'final', 'noexcept', 'throw'];

function wordEndAt(text, start) {
  let end = start;
  while (end < text.length && isWordChar(text[end])) end++;
  return end;
}

/** End of a simple or dot-qualified identifier (`B.C`, `java.io.IOException`), or -1. */
function qualifiedNameEnd(text, mask, start) {
  let i = nextSignificant(text, mask, start);
  if (i < 0 || !/[A-Za-z_$]/.test(text[i] || '')) return -1;
  let end = wordEndAt(text, i + 1);
  for (;;) {
    let p = skipSpaceForward(text, end);
    if (text[p] !== '.' || text[p + 1] === '.') break;
    const next = skipSpaceForward(text, p + 1);
    if (!/[A-Za-z_$]/.test(text[next] || '')) return -1;
    end = wordEndAt(text, next + 1);
  }
  return end;
}

/** Skip a Java annotation (`@Override`, `@a.b.Foo("x")`) starting at `@`. */
function skipJavaAnnotation(text, mask, start) {
  if (text[start] !== '@') return -1;
  let i = nextSignificant(text, mask, start + 1);
  if (i < 0 || !/[A-Za-z_$]/.test(text[i] || '')) return -1;
  let end = wordEndAt(text, i + 1);
  for (;;) {
    const p = skipSpaceForward(text, end);
    if (text[p] !== '.' || text[p + 1] === '.') break;
    const next = skipSpaceForward(text, p + 1);
    if (!/[A-Za-z_$]/.test(text[next] || '')) return -1;
    end = wordEndAt(text, next + 1);
  }
  const p = skipSpaceForward(text, end);
  if (text[p] === '(') {
    const close = matchClose(text, p, mask);
    if (close < 0) return -1;
    end = close + 1;
  }
  return end;
}

/**
 * Java: optional `throws A, B.C` clause after the parameter list, then `{` or
 * `;`. Anything else stays a call / unsupported declaration.
 */
function classifyAfterParamsJava(text, mask, index) {
  let i = index;
  let sawThrows = false;
  for (let guard = 0; guard < 8; guard++) {
    const p = nextSignificant(text, mask, i);
    if (p < 0) return null;
    const ch = text[p];
    if (ch === ';') return { kind: 'declaration', returnType: null, end: p + 1 };
    if (ch === '{') return { kind: 'definition', returnType: null, bodyOpen: p };
    if (!sawThrows && text.startsWith('throws', p) && !isWordChar(text[p + 6])) {
      let end = qualifiedNameEnd(text, mask, p + 6);
      if (end < 0) return null;
      for (;;) {
        const comma = nextSignificant(text, mask, end);
        if (comma < 0) return null;
        if (text[comma] !== ',') {
          end = comma;
          break;
        }
        const next = qualifiedNameEnd(text, mask, comma + 1);
        if (next < 0) return null;
        end = next;
      }
      sawThrows = true;
      i = end;
      continue;
    }
    return null;
  }
  return null;
}

function classifyAfterParamsCppGeneric(text, mask, index) {
  let i = index;
  for (let guard = 0; guard < 64; guard++) {
    const p = nextSignificant(text, mask, i);
    if (p < 0) return null;
    const ch = text[p];

    if (ch === ';') return { kind: 'declaration', returnType: null, end: p + 1 };
    if (ch === '{') return { kind: 'definition', returnType: null, bodyOpen: p };
    if (ch === '=') {
      // `=>` is an arrow/expression body (Dart `=>`, C# expression body), not
      // a declaration terminator; never treat it as an editable declaration.
      if (text[p + 1] === '>') return null;
      return { kind: 'declaration', returnType: null, end: p + 1 };
    }
    if (ch === ':') {
      const bodyOpen = scanToBody(text, mask, p + 1);
      return bodyOpen < 0
        ? { kind: 'declaration', returnType: null, end: p + 1 }
        : { kind: 'definition', returnType: null, bodyOpen };
    }
    if (text.startsWith('->', p)) {
      const range = parseTrailingReturn(text, mask, p + 2);
      if (!range) return null;
      const after = nextSignificant(text, mask, range.end);
      if (after < 0) return null;
      if (text[after] === '{') return { kind: 'definition', returnType: range, bodyOpen: after };
      if (text[after] === ';') return { kind: 'declaration', returnType: range, end: after + 1 };
      i = after;
      continue;
    }
    if (text.startsWith('[[', p)) {
      const close = text.indexOf(']]', p);
      if (close < 0) return null;
      i = close + 2;
      continue;
    }
    let matched = false;
    for (const modifier of CPP_POST_MODIFIERS) {
      if (text.startsWith(modifier, p) && !isWordChar(text[p + modifier.length])) {
        let after = p + modifier.length;
        const q = nextSignificant(text, mask, after);
        if (text[q] === '(') {
          const close = matchClose(text, q, mask);
          if (close < 0) return null;
          after = close + 1;
        }
        i = after;
        matched = true;
        break;
      }
    }
    if (matched) continue;
    if (text.startsWith('&&', p) || ch === '&') {
      i = p + (text.startsWith('&&', p) ? 2 : 1);
      continue;
    }
    return null;
  }
  return null;
}

/**
 * Post-parameter classification for C-family style languages.
 *
 * Java adds `throws ...` and Dart adds `async` / `async*` / `sync*` before the
 * body. C# `where` constraints and expression bodies remain unsupported: they
 * are not recognised below and fail safely as `not-a-function`.
 */
function classifyAfterParamsCpp(text, mask, index, info) {
  const langId = info && info.id;
  if (langId === 'java') return classifyAfterParamsJava(text, mask, index);
  if (langId === 'csharp') {
    const p = nextSignificant(text, mask, index);
    // Expression-bodied members and `where` constraints stay unsupported
    // instead of being mistaken for a declaration ending at `=` / `where`.
    if (p >= 0 && text.startsWith('=>', p)) return null;
    return classifyAfterParamsCppGeneric(text, mask, index);
  }
  if (langId === 'dart') {
    let i = index;
    let sawModifier = false;
    for (let guard = 0; guard < 8; guard++) {
      const p = nextSignificant(text, mask, i);
      if (p < 0) return null;
      if (!sawModifier && text.startsWith('async', p) && !isWordChar(text[p + 5])) {
        let q = skipSpaceForward(text, p + 5);
        if (text[q] === '*') q = skipSpaceForward(text, q + 1);
        i = q;
        sawModifier = true;
        continue;
      }
      if (!sawModifier && text.startsWith('sync', p) && !isWordChar(text[p + 4])) {
        const q = skipSpaceForward(text, p + 4);
        if (text[q] === '*') {
          i = skipSpaceForward(text, q + 1);
          sawModifier = true;
          continue;
        }
        return null;
      }
      return classifyAfterParamsCppGeneric(text, mask, p);
    }
    return null;
  }
  return classifyAfterParamsCppGeneric(text, mask, index);
}

/**
 * Parse a TS return type annotation starting right after the `:`.
 * Stops at the body `{` or `;` that belongs to the function itself.
 * When `stopAtArrow` is set the annotation ends at the `=>` of an arrow
 * function (the arrow is not part of the type).
 */
function parseTsReturnType(text, mask, start, { stopAtArrow = false } = {}) {
  let depth = 0;
  let angleDepth = 0;
  let i = start;
  let lastSig = ':';
  while (i < text.length) {
    if (mask[i] !== KIND.CODE) {
      i++;
      continue;
    }
    const ch = text[i];
    if (ch === '(' || ch === '[') {
      depth++;
    } else if (ch === ')' || ch === ']') {
      if (depth === 0) break;
      depth--;
    } else if (ch === '<') {
      angleDepth++;
    } else if (ch === '>' && angleDepth > 0) {
      angleDepth--;
    } else if (depth === 0 && angleDepth === 0) {
      if (ch === '{') {
        const objectType = [':', '|', '&', '(', ',', '<'].includes(lastSig);
        if (objectType) {
          const close = matchClose(text, i, mask, '{', '}');
          if (close < 0) break;
          i = close + 1;
          lastSig = '}';
          continue;
        }
        break;
      }
      if (ch === ';') break;
      if (ch === '=' && text[i + 1] === '>') {
        if (stopAtArrow) break;
        // `() => void` inside a function type: keep it as part of the type
        lastSig = '>';
        i += 2;
        continue;
      }
      if (ch === '=') break;
    }
    if (!/\s/.test(ch)) lastSig = ch;
    i++;
  }
  const range = trimRange(text, start, i);
  return range.start >= range.end ? null : range;
}

function classifyAfterParamsTs(text, mask, index) {
  let i = skipSpaceForward(text, index);
  let returnType = null;
  if (text[i] === ':') {
    returnType = parseTsReturnType(text, mask, i + 1);
    if (!returnType) return null;
    i = skipSpaceForward(text, returnType.end);
  }
  if (text[i] === '{') return { kind: 'definition', returnType, bodyOpen: i };
  if (text[i] === ';') return { kind: 'declaration', returnType, end: i + 1 };
  if (text.startsWith('=>', i)) return { kind: 'arrow', returnType, arrowAt: i };
  return null;
}

/* ------------------------------------------------------------------ */
/* C++ declaration prefix → return type                                */
/* ------------------------------------------------------------------ */

/** Start of the declaration head (return type + specifiers) that precedes `nameAt`. */
function declarationHeadStart(text, mask, nameAt) {
  let depth = 0;
  let i = nameAt - 1;
  while (i >= 0) {
    if (mask[i] !== KIND.CODE) {
      let j = i;
      while (j >= 0 && mask[j] !== KIND.CODE) j--;
      // A comment between the type and the name: keep scanning before it.
      i = j;
      continue;
    }
    const ch = text[i];
    if (ch === ')' || ch === ']' || ch === '>') depth++;
    else if (ch === '(' || ch === '[' || ch === '<') {
      if (depth === 0) break;
      depth--;
    } else if (depth === 0) {
      if (ch === ';' || ch === '{' || ch === '}' || ch === '=') break;
      if (ch === ':') {
        // `public:` / `case x:` is a statement boundary, but `std::string` is not.
        if (text[i - 1] !== ':' && text[i + 1] !== ':') break;
      }
    }
    i--;
  }
  return i + 1;
}

/** Text of a range with comments/directives removed, for keyword guards. */
function codeOnlyText(text, mask, start, end) {
  let out = '';
  for (let i = start; i < end; i++) {
    if (mask[i] === KIND.CODE) out += text[i];
  }
  return out;
}

function stripPrefixSpecifiers(text, mask, start, end, info) {
  const langId = info && info.id;
  if (langId === 'java') {
    let cursor = start;
    for (let guard = 0; guard < 64; guard++) {
      cursor = nextSignificant(text, mask, cursor, end);
      if (cursor < 0 || cursor >= end) {
        cursor = end;
        break;
      }
      const ch = text[cursor];
      if (ch === '@') {
        const after = skipJavaAnnotation(text, mask, cursor);
        if (after <= cursor) break;
        cursor = after;
        continue;
      }
      if (ch === '<') {
        const close = matchClose(text, cursor, mask, '<', '>');
        if (close < 0 || close >= end) break;
        cursor = close + 1;
        continue;
      }
      const word = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(text.slice(cursor, end));
      if (word && JAVA_METHOD_MODIFIERS.has(word[0])) {
        cursor += word[0].length;
        continue;
      }
      break;
    }
    return trimRange(text, cursor, end);
  }
  if (langId === 'csharp') {
    let cursor = start;
    for (let guard = 0; guard < 64; guard++) {
      cursor = nextSignificant(text, mask, cursor, end);
      if (cursor < 0 || cursor >= end) {
        cursor = end;
        break;
      }
      const ch = text[cursor];
      if (ch === '[') {
        const close = matchClose(text, cursor, mask, '[', ']');
        if (close < 0 || close >= end) break;
        cursor = close + 1;
        continue;
      }
      if (ch === '<') {
        const close = matchClose(text, cursor, mask, '<', '>');
        if (close < 0 || close >= end) break;
        cursor = close + 1;
        continue;
      }
      const word = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(text.slice(cursor, end));
      if (word && CSHARP_METHOD_MODIFIERS.has(word[0])) {
        cursor += word[0].length;
        continue;
      }
      break;
    }
    return trimRange(text, cursor, end);
  }

  let cursor = start;
  for (let guard = 0; guard < 16; guard++) {
    // Skip whitespace and comments between specifiers/types. Using `nextCode`
    // here kept a leading banner comment inside the return type, which both
    // polluted the UI and made statement keywords in that comment look like
    // the declaration's return type.
    cursor = nextSignificant(text, mask, cursor, end);
    if (cursor < 0) {
      cursor = end;
      break;
    }
    if (cursor >= end) break;
    const rest = text.slice(cursor, end);
    const templateMatch = rest.match(/^\s*template\s*</);
    if (templateMatch) {
      const open = cursor + rest.indexOf('<');
      const close = matchClose(text, open, mask, '<', '>');
      if (close < 0) break;
      cursor = close + 1;
      continue;
    }
    const attrMatch = rest.match(/^\s*\[\[/);
    if (attrMatch) {
      const close = text.indexOf(']]', cursor);
      if (close < 0) break;
      cursor = close + 2;
      continue;
    }
    const specMatch = rest.match(CPP_PREFIX_SPECIFIERS);
    if (specMatch && specMatch[0].length > 0) {
      cursor += specMatch[0].length;
      continue;
    }
    const externMatch = rest.match(/^\s*extern\s*"[^"]*"/);
    if (externMatch) {
      cursor += externMatch[0].length;
      continue;
    }
    break;
  }
  return trimRange(text, cursor, end);
}

/* ------------------------------------------------------------------ */
/* declaration parsing                                                 */
/* ------------------------------------------------------------------ */

/** Words that must not directly precede a function name for `name(` to be a declaration. */
function previousWord(text, mask, nameStart) {
  const p = skipSpaceBackward(text, nameStart);
  if (p <= 0) return '';
  let end = p;
  let start = end;
  while (start > 0 && isWordChar(text[start - 1])) start--;
  if (start === end) return '';
  return text.slice(start, end);
}

function hasFunctionKeyword(text, mask, nameStart) {
  const word = previousWord(text, mask, nameStart);
  if (word === 'function') return true;
  // `export default async function name(` etc.
  const before = text.slice(Math.max(0, nameStart - 120), nameStart);
  return /\bfunction\s*$/.test(before.replace(/\s+$/, '')) || /\bfunction\s+$/.test(before);
}

/** Nearest significant code character before `index` (skips whitespace/comments). */
function previousCodeChar(text, mask, index) {
  for (let i = index - 1; i >= 0; i--) {
    if (mask[i] !== KIND.CODE) continue;
    if (/\s/.test(text[i])) continue;
    return { char: text[i], index: i };
  }
  return null;
}

/** Is this prefix a declaration head we only know how to display, not edit? */
function hasUnsupportedDeclarationHead(langId, prefixType) {
  if (langId === 'java') return JAVA_TYPE_DECLARATION_HEAD.test(prefixType);
  if (langId === 'csharp') {
    return CSHARP_TYPE_DECLARATION_HEAD.test(prefixType) || prefixType.includes('~');
  }
  if (langId === 'dart') return DART_UNSUPPORTED_HEAD.test(prefixType);
  return false;
}

/**
 * Comma-separated initializer-list tails (`: x(a), y(0)`), enum constants
 * (`SMALL(10), LARGE(20)`) and stray statement punctuation are not return
 * types. A type never ends with `,` or contains `{}` / `;`.
 */
function hasUnsafeCppStylePrefix(prefixType) {
  const value = String(prefixType || '').trim();
  if (!value) return false;
  if (value.endsWith(',')) return true;
  return /[{};]/.test(value);
}

/**
 * Index of the `>` closing a plausible generic-argument list at `openIndex`,
 * or -1 when the `<` is a comparison operator / unterminated. Parentheses and
 * nested angles inside the list are allowed; statement/expression operators
 * mean this is not a generic list.
 */
function genericAngleClose(text, openIndex) {
  let depth = 0;
  let paren = 0;
  let bracket = 0;
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(') paren++;
    else if (ch === ')') {
      if (paren > 0) paren--;
    } else if (ch === '[') bracket++;
    else if (ch === ']') {
      if (bracket > 0) bracket--;
    } else if (ch === '<') depth++;
    else if (ch === '>') {
      depth--;
      if (depth === 0) return i;
    } else if (ch === ';' || ch === '{' || ch === '}' || ch === '=') {
      return -1;
    } else if ('+/%!&|^'.includes(ch)) {
      return -1;
    }
  }
  return -1;
}

/**
 * C# return-type prefixes may contain parentheses only as a generic argument
 * (`Task<(int, int)>`, angle depth > 0). At angle depth 0 the sole legal form
 * is one complete tuple type spanning the whole prefix (`(int, int)`,
 * `(int Id, string Name)`, `((int, int), string)`), whose outer group must
 * contain a top-level comma. Anything else — casts `(Foo)`, generic casts
 * `(Dictionary<int, string>)`, double-parenthesised casts `((int, int))`, or
 * expression prefixes like `count + (int)` / `c ? (Foo)` — is rejected.
 */
function hasUnsafeCsharpPrefixParens(prefixType) {
  const value = String(prefixType || '').trim();
  if (!value || (!value.includes('(') && !value.includes(')'))) return false;

  let parenOutsideGeneric = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '<') {
      const close = genericAngleClose(value, i);
      if (close > i) {
        i = close;
        continue;
      }
    }
    if (ch === '(' || ch === ')') {
      parenOutsideGeneric = true;
      break;
    }
  }
  if (!parenOutsideGeneric) return false;

  if (value[0] !== '(') return true;
  let depth = 0;
  let close = -1;
  let topLevelComma = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '<') {
      const end = genericAngleClose(value, i);
      if (end > i) {
        i = end;
        continue;
      }
    }
    if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    } else if (ch === ',' && depth === 1) {
      topLevelComma = true;
    }
  }
  if (close !== value.length - 1) return true;
  return !topLevelComma;
}

/**
 * Reject parameters that are obviously call arguments of a variable's
 * parenthesised initializer (`Widget w(1, 2)`, `Foo f("x")`, `Bar b(a + c)`).
 * Type names cannot start with a literal/operator, and expressions cannot be
 * unnamed parameter types. Syntactically ambiguous forms such as `Widget w(x)`
 * (`x` looks like a type name) stay intentionally indistinguishable; README's
 * known limitations document this C++ most-vexing-parse boundary.
 */
function isLiteralOrExpressionParameter(param) {
  if (!param || param.variadic) return false;
  const type = String(param.type || '').trim();
  if (!type) return false;
  if (/^(?:\d|\.\d)/.test(type)) return true;
  if (/^(?:(?:u8|u|U|L)?['"`])/.test(type)) return true;
  if (/^(?:true|false|nullptr|NULL|this|new|sizeof|alignof|throw)$/.test(type)) return true;
  if (/^[!&*+\-/%~?|,;{}]/.test(type)) return true;
  if (type.startsWith('(')) return true;

  // Look for binary/ternary operators outside nested brackets and template
  // argument lists; `*` and `&` are intentionally allowed (pointer/reference
  // types), while `+ - / % ! ? |` are not part of a C-family type spelling.
  let depth = 0;
  let angle = 0;
  let quote = '';
  for (let i = 0; i < type.length; i++) {
    const ch = type[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth++;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      if (depth > 0) depth--;
      continue;
    }
    if (ch === '<' && depth === 0 && angle === 0) {
      const prev = type[i - 1] || '';
      const next = type[i + 1] || '';
      if (/[\w>:$]/.test(prev) && /[\w:$]/.test(next)) {
        angle++;
        continue;
      }
    }
    if (ch === '>' && angle > 0) {
      angle--;
      continue;
    }
    if (depth === 0 && angle === 0 && '+-/%!?=|'.includes(ch)) return true;
  }
  return false;
}

/**
 * Start offset of a C++ qualified declarator prefix (`Foo::`, `ns::Box<T>::`)
 * immediately before `nameStart`, or -1. Template argument lists may nest.
 */
function qualifierStartBefore(text, mask, nameStart) {
  const skipTrivia = (index) => {
    let i = index;
    while (i >= 0 && (mask[i] !== KIND.CODE || /\s/.test(text[i]))) i--;
    return i;
  };
  let pos = nameStart;
  let start = -1;
  for (let guard = 0; guard < 16; guard++) {
    const colon = skipTrivia(pos - 1);
    if (colon < 1 || text[colon] !== ':' || text[colon - 1] !== ':' || mask[colon - 1] !== KIND.CODE) {
      break;
    }
    let before = skipTrivia(colon - 2);
    if (before < 0) break;
    if (text[before] === '>') {
      let depth = 0;
      let open = -1;
      for (let i = before; i >= 0; i--) {
        if (mask[i] !== KIND.CODE) continue;
        const ch = text[i];
        if (ch === '>') depth++;
        else if (ch === '<') {
          depth--;
          if (depth === 0) {
            open = i;
            break;
          }
        } else if (depth === 0 && (ch === ';' || ch === '{' || ch === '}' || ch === '=')) {
          break;
        }
      }
      if (open < 0) break;
      before = skipTrivia(open - 1);
      if (before < 0) break;
    }
    if (!isWordChar(text[before])) break;
    let idStart = before;
    while (idStart > 0 && isWordChar(text[idStart - 1])) idStart--;
    if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(text.slice(idStart, before + 1))) break;
    start = idStart;
    pos = idStart;
  }
  return start;
}

/** Base identifier of the last qualifier segment (`ns::Box<T>::` -> `Box`). */
function qualifierBaseName(qualifier) {
  const base = String(qualifier || '').trim().replace(/::\s*$/, '');
  let depth = 0;
  let cut = -1;
  for (let i = 0; i < base.length - 1; i++) {
    const ch = base[i];
    if (ch === '<') depth++;
    else if (ch === '>' && depth > 0) depth--;
    else if (depth === 0 && ch === ':' && base[i + 1] === ':') {
      cut = i;
      i++;
    }
  }
  let segment = (cut >= 0 ? base.slice(cut + 2) : base).trim();
  const lt = segment.indexOf('<');
  if (lt >= 0) segment = segment.slice(0, lt).trim();
  return segment;
}

/**
 * Dart optional/named parameter groups (`{...}`, `[...]`) and nested function
 * / record types using those brackets are not modelled by the C-style
 * parameter parser. Rejecting the whole declaration is safer than emitting an
 * invalid signature. C/C++/TS/JS never reach this check.
 */
function hasUnsupportedDartParameters(text, mask, openParen, closeParen) {
  for (let i = openParen + 1; i < closeParen; i++) {
    if (mask[i] !== KIND.CODE) continue;
    const ch = text[i];
    if (ch === '{' || ch === '[') return true;
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* Python parser (style: 'py')                                         */
/* ------------------------------------------------------------------ */

const PY_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PY_PROPERTY_DECORATORS = new Set([
  'property',
  'cached_property',
  'setter',
  'getter',
  'deleter',
]);

function pyLineEndAt(text, start) {
  const nl = text.indexOf('\n', start);
  return nl < 0 ? text.length : nl;
}

function pyLineIndentAt(text, start) {
  let end = start;
  while (end < text.length && (text[end] === ' ' || text[end] === '\t')) end++;
  return text.slice(start, end);
}

function pyLineHasContent(text, mask, start, end) {
  for (let i = start; i < end; i++) {
    if (mask[i] === KIND.CODE) {
      if (!/\s/.test(text[i])) return true;
    } else if (mask[i] === KIND.STRING || mask[i] === KIND.DIRECTIVE) {
      return true;
    }
  }
  return false;
}

/**
 * Advance the Python logical-line state across one physical line [start, end)
 * (end excludes the newline). `inString` is true when the newline itself is
 * inside a multi-line string (the lexer marks it STRING).
 */
function pyAdvanceLineState(text, mask, start, end, state) {
  let depth = state.depth;
  let last = '';
  for (let i = start; i < end; i++) {
    if (mask[i] !== KIND.CODE) continue;
    const ch = text[i];
    if (/\s/.test(ch)) continue;
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (depth > 0) depth--;
    }
    last = ch;
  }
  const inString = end < text.length && mask[end] === KIND.STRING;
  return { depth, continued: last === '\\', inString };
}

/** End (newline index or text.length) of the logical line starting at `start`. */
function pyLogicalLineEnd(text, mask, start) {
  let state = { depth: 0, continued: false, inString: false };
  let pos = start;
  for (let guard = 0; guard < 100000; guard++) {
    const lineEnd = pyLineEndAt(text, pos);
    state = pyAdvanceLineState(text, mask, pos, lineEnd, state);
    if (state.depth === 0 && !state.continued && !state.inString) return lineEnd;
    if (lineEnd >= text.length) return text.length;
    pos = lineEnd + 1;
  }
  return text.length;
}

/**
 * Validate the `def [name]` head on one physical line:
 * only leading indentation or `async` + horizontal whitespace may precede
 * `def`, and only spaces/tabs may separate `def` from the name.
 */
function pyDefKeywordBefore(text, mask, nameStart) {
  let i = nameStart - 1;
  while (i >= 0 && (text[i] === ' ' || text[i] === '\t')) i--;
  if (i < 2) return null;
  if (text.slice(i - 2, i + 1) !== 'def') return null;
  const defStart = i - 2;
  for (let k = defStart; k <= i; k++) {
    if (mask[k] !== KIND.CODE) return null;
  }
  if (defStart > 0 && mask[defStart - 1] === KIND.CODE && /[A-Za-z0-9_$]/.test(text[defStart - 1])) {
    return null;
  }
  let lineStart = defStart;
  while (lineStart > 0 && text[lineStart - 1] !== '\n') lineStart--;
  const before = text.slice(lineStart, defStart);
  const match = /^([ \t]*)(async[ \t]+)?$/.exec(before);
  if (!match) return null;
  let asyncStart = defStart;
  if (match[2]) {
    asyncStart = lineStart + match[1].length;
    for (let k = asyncStart; k < asyncStart + 5; k++) {
      if (mask[k] !== KIND.CODE) return null;
    }
  }
  return { defStart, lineStart, asyncStart };
}

/** Logical end (newline offset or EOF) of a decorator expression at `@`. */
function pyDecoratorLogicalEnd(text, mask, atPos) {
  let depth = 0;
  for (let i = atPos + 1; i < text.length; i++) {
    if (mask[i] !== KIND.CODE) continue;
    const ch = text[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (depth > 0) depth--;
    } else if (ch === '\n') {
      if (depth > 0) continue;
      let j = i - 1;
      while (j > atPos && (text[j] === ' ' || text[j] === '\t' || text[j] === '\r')) j--;
      if (!(j > atPos && mask[j] === KIND.CODE && text[j] === '\\')) return i;
    }
  }
  return text.length;
}

/** Last dotted segment of a decorator target on its header line. */
function pyDecoratorTarget(text, atPos) {
  const lineEnd = pyLineEndAt(text, atPos + 1);
  const expr = text.slice(atPos + 1, lineEnd).trim();
  let cut = expr.length;
  for (let k = 0; k < expr.length; k++) {
    if (/\s/.test(expr[k]) || expr[k] === '(' || expr[k] === '\\') {
      cut = k;
      break;
    }
  }
  const target = expr.slice(0, cut);
  const dot = target.lastIndexOf('.');
  return dot >= 0 ? target.slice(dot + 1) : target;
}

/** Start of the previous physical line that contains code or a string. */
function pyPreviousContentLineStart(text, mask, beforeLineStart) {
  let cursor = beforeLineStart;
  while (cursor > 0) {
    let end = cursor - 1;
    if (end >= 0 && text[end] === '\n') end--;
    if (end >= 0 && text[end] === '\r') end--;
    if (end < 0) return -1;
    let start = end;
    while (start > 0 && text[start - 1] !== '\n') start--;
    if (pyLineHasContent(text, mask, start, end + 1)) return start;
    cursor = start;
  }
  return -1;
}

/**
 * True when an adjacent same-indent decorator is a property accessor.
 * Multi-line decorators are tracked via bracket depth / backslash
 * continuation from their `@` header line up to the continuation line just
 * above the def.
 */
function pyHasForbiddenDecorator(text, mask, defLineStart, defIndent) {
  let cursor = defLineStart;
  for (let guard = 0; guard < 4000; guard++) {
    const lastLineStart = pyPreviousContentLineStart(text, mask, cursor);
    if (lastLineStart < 0) break;
    const lastLineEnd = pyLineEndAt(text, lastLineStart);
    /** @type {{lineStart:number, at:number}|null} */
    let header = null;
    let scanStart = lastLineStart;
    for (let back = 0; back < 4000; back++) {
      const lineEnd = pyLineEndAt(text, scanStart);
      const segment = text.slice(scanStart, lineEnd);
      const indentMatch = /^([ \t]*)/.exec(segment);
      const indent = indentMatch ? indentMatch[1] : '';
      const at = scanStart + indent.length;
      if (
        indent === defIndent &&
        text[at] === '@' &&
        mask[at] === KIND.CODE &&
        pyDecoratorLogicalEnd(text, mask, at) === lastLineEnd
      ) {
        header = { lineStart: scanStart, at };
        break;
      }
      if (scanStart <= 0) break;
      let end = scanStart - 1;
      if (end >= 0 && text[end] === '\n') end--;
      if (end >= 0 && text[end] === '\r') end--;
      if (end < 0) break;
      let start = end;
      while (start > 0 && text[start - 1] !== '\n') start--;
      scanStart = start;
    }
    if (!header) break;
    if (PY_PROPERTY_DECORATORS.has(pyDecoratorTarget(text, header.at))) return true;
    cursor = header.lineStart;
  }
  return false;
}

/**
 * Full lexical scope chain for a Python definition. Scans logical lines from
 * the top of the file with an indentation stack; control-flow suites
 * (`if`/`for`/`with`/`try`/`match`/...) are transparent. Returns the display
 * qualifier for class-scoped definitions, whether the def is a real method
 * (directly in a class scope, not inside another def) and an internal scope
 * key (header identity chain) that also distinguishes nested functions.
 */
function findPyScopeInfo(text, mask, defInfo) {
  const defIndentMatch = /^([ \t]*)/.exec(text.slice(defInfo.lineStart, defInfo.defStart));
  const defIndent = defIndentMatch ? defIndentMatch[1] : '';
  /** @type {{indent:string, kind:'def'|'class'|'control', name:string, start:number}[]} */
  const stack = [];
  /** @param {string} indent */
  const popForIndent = (indent) => {
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (indent !== top.indent && indent.startsWith(top.indent)) break;
      stack.pop();
    }
  };
  const target = defInfo.lineStart;
  let pos = 0;
  for (let guard = 0; guard < 200000 && pos < text.length; guard++) {
    if (pos >= target) {
      popForIndent(defIndent);
      break;
    }
    const lineEnd = pyLineEndAt(text, pos);
    if (!pyLineHasContent(text, mask, pos, lineEnd)) {
      if (lineEnd >= text.length) break;
      pos = lineEnd + 1;
      continue;
    }
    const logicalEnd = pyLogicalLineEnd(text, mask, pos);
    if (logicalEnd >= target) {
      popForIndent(defIndent);
      break;
    }
    const indent = pyLineIndentAt(text, pos);
    popForIndent(indent);
    if (pyLogicalLineOpensBlock(text, mask, pos, logicalEnd)) {
      const code = codeOnlyText(text, mask, pos + indent.length, logicalEnd).trim();
      const defMatch = /^(?:async[ \t]+)?def[ \t]+([A-Za-z_][A-Za-z0-9_]*)/.exec(code);
      const classMatch = /^class[ \t]+([A-Za-z_][A-Za-z0-9_]*)/.exec(code);
      if (defMatch) stack.push({ indent, kind: 'def', name: defMatch[1], start: pos });
      else if (classMatch) stack.push({ indent, kind: 'class', name: classMatch[1], start: pos });
      else stack.push({ indent, kind: 'control', name: '', start: pos });
    }
    if (logicalEnd >= text.length) break;
    pos = logicalEnd + 1;
  }
  popForIndent(defIndent);
  const scopes = stack.filter((entry) => entry.kind !== 'control');
  const nearest = scopes.length > 0 ? scopes[scopes.length - 1] : null;
  const isMethod = Boolean(nearest && nearest.kind === 'class');
  const qualifier = isMethod ? scopes.map((entry) => `${entry.name}.`).join('') : '';
  const scopeKey = scopes
    .map((entry) => `${entry.kind}:${entry.name}@${entry.start}`)
    .join('>');
  return { qualifier, scopeKey, isMethod };
}

function pyHasLineContinuation(text, mask, start, end) {
  for (let i = start; i < end; i++) {
    if (mask[i] !== KIND.CODE || text[i] !== '\\') continue;
    if (text[i + 1] === '\n') return true;
    if (text[i + 1] === '\r' && text[i + 2] === '\n') return true;
  }
  return false;
}

/** Top-level `:` in [start, end), skipping nested brackets/strings/comments. */
function findPyTopLevelColon(text, mask, start, end) {
  let depth = 0;
  for (let i = start; i < end; i++) {
    if (mask[i] !== KIND.CODE) {
      const kind = mask[i];
      let j = i;
      while (j < end && mask[j] === kind) j++;
      i = j - 1;
      continue;
    }
    const ch = text[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (depth > 0) depth--;
    } else if (ch === ':' && depth === 0) {
      return i;
    }
  }
  return -1;
}

/**
 * Scan a Python return annotation after `->` up to the header colon. A
 * top-level newline before the colon (without brackets) is invalid.
 */
function parsePyReturnAnnotation(text, mask, arrowEnd) {
  let depth = 0;
  let i = arrowEnd;
  while (i < text.length) {
    if (mask[i] !== KIND.CODE) {
      const kind = mask[i];
      let j = i;
      while (j < text.length && mask[j] === kind) j++;
      i = j;
      continue;
    }
    const ch = text[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (depth > 0) depth--;
      else return null;
    } else if (ch === '\\' && (text[i + 1] === '\n' || (text[i + 1] === '\r' && text[i + 2] === '\n'))) {
      return { error: 'py-continuation' };
    } else if (ch === ':' && depth === 0) {
      const range = trimRange(text, arrowEnd, i);
      if (range.start >= range.end) return null;
      return { range, colonAt: i };
    } else if (ch === '\n' && depth === 0) {
      return null;
    }
    i++;
  }
  return null;
}

/**
 * Trim whitespace *and* boundary comments from a Python parameter chunk.
 * Inline `#` comments commonly sit before the declarator (after a comma) or
 * after it (before a line break); they are attributed to the parameter by the
 * list renderer and must not become part of the name/type text.
 */
function pyTrimCodeRange(text, mask, start, end) {
  let s = start;
  let e = end;
  const trivia = (i) => mask[i] === KIND.COMMENT || /\s/.test(text[i]);
  while (s < e && trivia(s)) s++;
  while (e > s && trivia(e - 1)) e--;
  return { start: s, end: e, text: text.slice(s, e) };
}

/**
 * Parse one Python parameter chunk:
 *   name | name: ann | name = default | name: ann = default
 *   *args / **kwargs (annotation allowed, default forbidden)
 * @returns {{param?: Param, error?: string}}
 */
function parsePyParamResult(text, mask, start, end, index) {
  const raw = pyTrimCodeRange(text, mask, start, end);
  if (raw.start >= raw.end) return { error: 'py-complex-param' };
  if (raw.text === '*' || raw.text === '**') return { error: 'py-bare-star' };
  if (raw.text === '/') return { error: 'py-bare-slash' };

  let cursor = raw.start;
  /** @type {''|'*'|'**'} */
  let star = '';
  if (text.startsWith('**', cursor)) {
    star = '**';
    cursor += 2;
  } else if (text[cursor] === '*') {
    star = '*';
    cursor += 1;
  }
  while (cursor < raw.end && (text[cursor] === ' ' || text[cursor] === '\t')) cursor++;
  if (cursor >= raw.end) return { error: star ? 'py-bare-star' : 'py-complex-param' };

  const eq = findPyTopLevelAssign(text, mask, raw.start, raw.end);
  let defaultValue = '';
  let contentEnd = raw.end;
  if (eq >= 0) {
    const valueRange = trimRange(text, eq + 1, raw.end);
    if (valueRange.start >= valueRange.end) return { error: 'py-default' };
    if (star) return { error: 'py-default' };
    defaultValue = valueRange.text;
    contentEnd = eq;
  }

  const content = trimRange(text, cursor, contentEnd);
  if (content.start >= content.end) return { error: star ? 'py-bare-star' : 'py-complex-param' };
  if (content.text.startsWith('/')) return { error: 'py-bare-slash' };

  const colon = findPyTopLevelColon(text, mask, content.start, content.end);
  let nameRange;
  let typeRange;
  let typeText = '';
  if (colon >= 0) {
    nameRange = trimRange(text, content.start, colon);
    typeRange = trimRange(text, colon + 1, content.end);
    if (typeRange.start >= typeRange.end) return { error: 'py-complex-param' };
    typeText = typeRange.text;
  } else {
    nameRange = content;
    typeRange = { start: nameRange.end, end: nameRange.end, text: '' };
  }
  if (!nameRange.text || !PY_IDENTIFIER.test(nameRange.text)) {
    return { error: 'py-complex-param' };
  }

  const param = makeParam(text, index, raw.start, raw.end);
  param.text = raw.text;
  param.start = raw.start;
  param.end = raw.end;
  param.name = nameRange.text;
  param.nameStart = nameRange.start;
  param.nameEnd = nameRange.end;
  param.type = typeText;
  param.typeStart = typeRange.start;
  param.typeEnd = typeRange.end;
  param.declaratorStart = raw.start;
  param.declaratorEnd = raw.end;
  param.nameInsertPos = nameRange.start;
  param.suffix = '';
  param.defaultValue = defaultValue;
  param.optional = false;
  param.variadic = star !== '';
  param.mode = PARAM_MODES.named;
  param.star = star;
  return { param };
}

/**
 * Parse the whole Python parameter list. Returns `{ok:false,error}` for
 * unsupported shapes so the declaration fails closed as a whole.
 */
function parsePyParamListResult(text, mask, open, close) {
  const chunks = splitParamListChunks(text, mask, open, close, {
    angles: false,
    dropTrailingEmpty: true,
  });
  /** @type {Param[]} */
  const params = [];
  let hasStarArgs = false;
  let hasKwargs = false;
  let defaultSeen = false;
  for (let index = 0; index < chunks.length; index++) {
    const chunk = chunks[index];
    const trimmed = pyTrimCodeRange(text, mask, chunk.start, chunk.end);
    if (trimmed.start >= trimmed.end) {
      let hasComment = false;
      for (let i = chunk.start; i < chunk.end; i++) {
        if (mask[i] === KIND.COMMENT) {
          hasComment = true;
          break;
        }
      }
      return { ok: false, error: hasComment ? 'py-comment-block' : 'py-complex-param' };
    }
    const parsed = parsePyParamResult(text, mask, trimmed.start, trimmed.end, params.length);
    if (!parsed.param) return { ok: false, error: parsed.error || 'py-complex-param' };
    const param = parsed.param;
    if (param.star === '*') {
      if (hasStarArgs || hasKwargs) return { ok: false, error: 'py-param-order' };
      hasStarArgs = true;
    } else if (param.star === '**') {
      if (hasKwargs) return { ok: false, error: 'py-param-order' };
      hasKwargs = true;
      if (index !== chunks.length - 1) return { ok: false, error: 'py-param-order' };
    } else {
      if (hasStarArgs || hasKwargs) return { ok: false, error: 'py-param-order' };
      if (param.defaultValue !== '') {
        defaultSeen = true;
      } else if (defaultSeen) {
        return { ok: false, error: 'py-param-order' };
      }
    }
    params.push(param);
  }
  return { ok: true, params, chunks };
}

/** True when the logical line [start, end) ends with a top-level `:`. */
function pyLogicalLineOpensBlock(text, mask, start, end) {
  let i = end - 1;
  while (i >= start) {
    if (/\s/.test(text[i]) || mask[i] === KIND.COMMENT) {
      i--;
      continue;
    }
    return mask[i] === KIND.CODE && text[i] === ':';
  }
  return false;
}

/**
 * Compute the body range of a Python definition.
 * Single-line body after `:` runs to the end of that logical line; a block
 * body uses logical-line indentation: blank/comment lines are skipped,
 * continuation lines (brackets, triple strings, backslash) do not take part
 * in indentation checks, and an indentation stack rejects unexpected
 * indents, mismatched dedents and tab/space mix-ups (fail-closed).
 */
function parsePyBody(text, mask, colonAt, defInfo) {
  const colonLineEnd = pyLineEndAt(text, colonAt + 1);
  let singleLineStart = -1;
  for (let i = colonAt + 1; i < colonLineEnd; i++) {
    if (/\s/.test(text[i])) continue;
    if (mask[i] === KIND.COMMENT) break;
    singleLineStart = i;
    break;
  }
  if (singleLineStart >= 0) {
    return {
      bodyStart: singleLineStart,
      bodyEnd: pyLogicalLineEnd(text, mask, singleLineStart),
    };
  }

  if (colonLineEnd >= text.length) return { error: 'py-body' };
  const defIndentMatch = /^([ \t]*)/.exec(text.slice(defInfo.lineStart, defInfo.defStart));
  const defIndent = defIndentMatch ? defIndentMatch[1] : '';
  let pos = colonLineEnd + 1;
  let bodyStart = -1;
  let bodyIndent = '';
  let bodyEnd = -1;
  /** @type {string[]} */
  const indentStack = [];
  let prevOpensBlock = false;
  while (pos < text.length) {
    const lineEnd = pyLineEndAt(text, pos);
    if (!pyLineHasContent(text, mask, pos, lineEnd)) {
      if (lineEnd >= text.length) break;
      pos = lineEnd + 1;
      continue;
    }
    const logicalEnd = pyLogicalLineEnd(text, mask, pos);
    const indent = pyLineIndentAt(text, pos);
    if (bodyStart < 0) {
      if (!indent.startsWith(defIndent) || indent.length <= defIndent.length) {
        return { error: 'py-body' };
      }
      bodyStart = pos;
      bodyIndent = indent;
      indentStack.push(indent);
    } else if (!indent.startsWith(bodyIndent)) {
      // Only a dedent to an enclosing level (a prefix shared with the def
      // indentation) may end the body; any other indentation is malformed.
      const legalOuter = bodyIndent.startsWith(indent) && defIndent.startsWith(indent);
      if (!legalOuter || prevOpensBlock) return { error: 'py-body' };
      bodyEnd = pos;
      break;
    } else {
      const top = indentStack[indentStack.length - 1];
      if (prevOpensBlock) {
        // After a top-level `:` the suite must be indented further.
        if (!(indent.startsWith(top) && indent.length > top.length)) {
          return { error: 'py-body' };
        }
        indentStack.push(indent);
      } else if (indent === top) {
        // Same block level.
      } else if (indent.length > top.length && indent.startsWith(top)) {
        return { error: 'py-body' }; // unexpected indent
      } else if (indent.length < top.length && top.startsWith(indent)) {
        // A dedent must land exactly on an outer level still on the stack.
        const level = indentStack.lastIndexOf(indent);
        if (level < 0) return { error: 'py-body' };
        indentStack.length = level + 1;
      } else {
        return { error: 'py-body' };
      }
    }
    prevOpensBlock = pyLogicalLineOpensBlock(text, mask, pos, logicalEnd);
    if (logicalEnd >= text.length) break;
    pos = logicalEnd + 1;
  }
  if (bodyStart < 0) return { error: 'py-body' };
  if (bodyEnd < 0) {
    if (prevOpensBlock) return { error: 'py-body' };
    bodyEnd = text.length;
  }
  return { bodyStart, bodyEnd };
}

/**
 * Detailed Python declaration parse. `error` carries a stable reason code used
 * by explainFailure; a missing `def` context returns a generic null-result.
 * @returns {{model?: any, error?: string}}
 */
function parsePyDeclarationResult(text, mask, info, nameStart, nameEnd) {
  const name = text.slice(nameStart, nameEnd);
  if (!PY_IDENTIFIER.test(name)) return { error: '' };
  const defInfo = pyDefKeywordBefore(text, mask, nameStart);
  if (!defInfo) return { error: '' };

  const openParen = nameEnd;
  // `(` must directly follow the name (no whitespace/comment in between).
  if (text[openParen] === '[') return { error: 'py-generic-def' };
  if (text[openParen] !== '(') return { error: '' };
  const closeParen = matchClose(text, openParen, mask);
  if (closeParen < 0) return { error: 'py-complex-param' };

  const defIndentMatch = /^([ \t]*)/.exec(text.slice(defInfo.lineStart, defInfo.defStart));
  const defIndent = defIndentMatch ? defIndentMatch[1] : '';
  if (pyHasForbiddenDecorator(text, mask, defInfo.lineStart, defIndent)) {
    return { error: 'py-property' };
  }
  if (pyHasLineContinuation(text, mask, openParen + 1, closeParen)) {
    return { error: 'py-continuation' };
  }

  const paramsResult = parsePyParamListResult(text, mask, openParen, closeParen);
  if (!paramsResult.ok) return { error: paramsResult.error };

  let cursor = closeParen + 1;
  while (
    cursor < text.length &&
    (text[cursor] === ' ' || text[cursor] === '\t' || text[cursor] === '\r')
  ) {
    cursor++;
  }
  let returnType = { text: '', start: closeParen + 1, end: closeParen + 1 };
  let colonAt;
  if (
    text.startsWith('->', cursor) &&
    mask[cursor] === KIND.CODE &&
    mask[cursor + 1] === KIND.CODE
  ) {
    const annotation = parsePyReturnAnnotation(text, mask, cursor + 2);
    if (annotation && annotation.error) return { error: annotation.error };
    if (!annotation) return { error: 'py-return-annotation' };
    if (pyHasLineContinuation(text, mask, cursor, annotation.colonAt)) {
      return { error: 'py-continuation' };
    }
    returnType = {
      text: annotation.range.text,
      start: annotation.range.start,
      end: annotation.range.end,
    };
    colonAt = annotation.colonAt;
  } else {
    if (text[cursor] !== ':' || mask[cursor] !== KIND.CODE) {
      return { error: 'py-return-annotation' };
    }
    colonAt = cursor;
  }

  const body = parsePyBody(text, mask, colonAt, defInfo);
  if (body.error) return { error: body.error };

  const scopeInfo = findPyScopeInfo(text, mask, defInfo);
  return {
    model: {
      name,
      nameStart,
      nameEnd,
      qualifier: scopeInfo.qualifier,
      scopeKey: scopeInfo.scopeKey,
      headStart: defInfo.asyncStart,
      headEnd: colonAt + 1,
      returnType,
      returnTypePosition: 'after',
      params: paramsResult.params,
      paramChunks: paramsResult.chunks,
      paramListOpen: openParen,
      paramListClose: closeParen,
      kind: 'definition',
      syntax: scopeInfo.isMethod ? 'method' : 'function',
      bodyStart: body.bodyStart,
      bodyEnd: body.bodyEnd,
      style: 'py',
      structured: undefined,
      structureOnly: false,
      signatureText: '',
    },
  };
}

function parsePyDeclaration(text, mask, info, nameStart, nameEnd) {
  const result = parsePyDeclarationResult(text, mask, info, nameStart, nameEnd);
  return result.model || null;
}

const PY_FAILURE_KEYS = {
  'py-bare-star': 'core.cursor.pyBareStar',
  'py-bare-slash': 'core.cursor.pyBareSlash',
  'py-complex-param': 'core.cursor.pyComplexParam',
  'py-comment-block': 'core.cursor.pyCommentParam',
  'py-param-order': 'core.cursor.pyParamOrder',
  'py-default': 'core.cursor.pyDefault',
  'py-continuation': 'core.cursor.pyContinuation',
  'py-generic-def': 'core.cursor.pyGenericDef',
  'py-property': 'core.cursor.pyProperty',
  'py-return-annotation': 'core.cursor.pyReturnAnnotation',
  'py-body': 'core.cursor.pyBody',
};

/**
 * Try to read a declaration whose name occupies [nameStart, nameEnd).
 * @returns {FunctionModel|null}
 */
export function parseDeclaration(text, mask, info, nameStart, nameEnd) {
  if (mask[nameStart] !== KIND.CODE) return null;
  const name = text.slice(nameStart, nameEnd);
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) return null;

  const style = info.style;
  if (style === 'py') {
    return parsePyDeclaration(text, mask, info, nameStart, nameEnd);
  }

  // TS: `const x = ...` is not a declaration of a function called x.
  const beforeWord = previousWord(text, mask, nameStart);
  if (style === 'ts' && TS_KEYWORDS_BEFORE_NAME.has(beforeWord)) return null;

  // Member calls / member access (`obj.foo(...)`, `p->foo(...)`) and Dart
  // named constructors (`A.named(...)`) are never free-function declarations.
  // Rejecting them keeps call statements out of `findDeclarations` and makes
  // C# explicit interface implementations (`int IFoo.Bar(...)`) fail closed.
  if (style === 'cpp') {
    const previous = previousCodeChar(text, mask, nameStart);
    if (previous && previous.char === '.') return null;
    if (previous && previous.char === '~') return null;
    if (
      previous &&
      previous.char === '>' &&
      previous.index > 0 &&
      mask[previous.index - 1] === KIND.CODE &&
      text[previous.index - 1] === '-'
    ) {
      return null;
    }
  }

  let p = skipSpaceForward(text, nameEnd);

  // C++ template arguments on the name itself, e.g. `void Foo<T>::bar(...)`
  if (style === 'cpp' && text[p] === '<') {
    const close = matchClose(text, p, mask, '<', '>');
    if (close > 0) p = skipSpaceForward(text, close + 1);
  }

  if (text[p] === '(') {
    const plain = parseParenDeclaration(text, mask, info, { name, nameStart, nameEnd, openParen: p, style });
    if (plain) return plain;
    if (style === 'cpp') {
      return parseNestedDeclarator(text, mask, info, { name, nameStart, nameEnd });
    }
    return null;
  }

  if (style === 'ts' && text[p] === '=' && text[p + 1] !== '=' && text[p + 1] !== '>') {
    return parseArrowDeclaration(text, mask, info, { name, nameStart, nameEnd, eqAt: p });
  }

  return null;
}

/**
 * Find the `(` that opens the parenthesised declarator around `nameStart`,
 * e.g. the `(` in `int (*name(...))(int)`. Only pointer-ish prefixes
 * (`*`, `&`, qualifiers) are accepted before the name.
 */
function findDeclaratorGroup(text, mask, nameStart) {
  let depth = 0;
  let sawPointer = false;
  for (let i = nameStart - 1; i >= 0; i--) {
    if (mask[i] !== KIND.CODE) continue;
    const ch = text[i];
    if (ch === ')' || ch === ']') {
      depth++;
      continue;
    }
    if (ch === '(' || ch === '[') {
      if (depth > 0) {
        depth--;
        continue;
      }
      return ch === '(' && sawPointer ? i : -1;
    }
    if (depth > 0) continue;
    if (ch === '*' || ch === '&') {
      sawPointer = true;
      continue;
    }
    if (isWordChar(ch)) {
      let start = i;
      while (start > 0 && isWordChar(text[start - 1])) start--;
      const word = text.slice(start, i + 1);
      if (word === 'const' || word === 'volatile' || word === 'restrict' || word === '__restrict') {
        i = start;
        continue;
      }
      return -1;
    }
    if (ch === ':' && text[i - 1] === ':') return -1;
    if (!/\s/.test(ch)) return -1;
  }
  return -1;
}

/** Index of the next top-level `;`, `{`, `}` or `=` at or after `start`. */
function declarationTerminator(text, mask, start) {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (mask[i] !== KIND.CODE) continue;
    const ch = text[i];
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') {
      if (depth === 0) return null;
      depth--;
    } else if (depth === 0) {
      if (ch === ';' || ch === '{' || ch === '}' || ch === '=') return { at: i, ch };
    }
  }
  return null;
}

/**
 * Start of the declaration head when the name is nested inside one or more
 * parenthesised declarators (`int (*name(...))(...)`, `int (*(*name(...))[4])(int)`).
 * Unlike `declarationHeadStart`, an unmatched `(`/`[` is treated as the opening
 * of an enclosing group instead of a statement boundary, so the scan reaches
 * the specifiers that precede the outermost group.
 */
function declarationStartBefore(text, mask, nameStart) {
  let depth = 0;
  let outerGroup = -1;
  let i = nameStart - 1;
  while (i >= 0) {
    if (mask[i] !== KIND.CODE) {
      i--;
      continue;
    }
    const ch = text[i];
    if (ch === ')' || ch === ']' || ch === '>') {
      depth++;
    } else if (ch === '(' || ch === '[' || ch === '<') {
      if (depth > 0) depth--;
      else if (ch === '(') outerGroup = i; // outermost enclosing group wins
      // depth === 0: we are inside this group, so keep scanning for the head.
    } else if (depth === 0) {
      if (ch === ';' || ch === '{' || ch === '}' || ch === '=') break;
      if (ch === ':' && text[i - 1] !== ':' && text[i + 1] !== ':') break;
    }
    i--;
  }
  return { start: trimRange(text, i + 1, nameStart).start, outerGroup };
}

/**
 * Parse declarations whose name sits inside a parenthesised declarator, e.g.
 *
 *   int (*Function_shift(int (*srcF)(int,int), int shift))(int,int) { … }
 *   void (*signal(int, void (*)(int)))(int);
 *
 * The declaration is parsed by the recursive-descent declarator parser; the
 * derived type at the name yields the parameter list and the (function
 * pointer) return type. The function name, parameter names and parameter order
 * stay editable; only the return type is read-only (`returnType.synthetic`).
 */
/** @returns {FunctionModel|null} */
function parseNestedDeclarator(text, mask, info, { name, nameStart, nameEnd }) {
  const groupOpen = findDeclaratorGroup(text, mask, nameStart);
  if (groupOpen < 0) return null;

  const context = declarationStartBefore(text, mask, nameStart);
  const prefixStart = context.start;
  if (prefixStart >= groupOpen) return null;

  const term = declarationTerminator(
    text,
    mask,
    context.outerGroup >= 0 ? context.outerGroup : groupOpen,
  );
  if (!term) return null;

  const head = parseDeclarationChunk(text, mask, prefixStart, term.at);
  if (!head.ok) return null;
  if (head.name !== name || head.nameStart !== nameStart || head.nameEnd !== nameEnd) return null;
  if (!head.type || head.type.kind !== 'function') return null;
  const guardEnd =
    Number.isInteger(head.typeStart) && head.typeStart >= prefixStart
      ? head.typeStart
      : head.declaratorEnd;
  const specifierText = codeOnlyText(text, mask, prefixStart, guardEnd);
  if (!head.specifierText || NOT_A_TYPE_WORD.test(specifierText)) return null;
  if (!head.params || !head.paramList) return null;

  /** @type {'definition'|'declaration'|'arrow'} */
  let kind;
  let bodyStart = -1;
  let bodyEnd = -1;
  if (term.ch === '{') {
    kind = 'definition';
    bodyStart = term.at;
    bodyEnd = matchClose(text, bodyStart, mask, '{', '}');
  } else if (term.ch === ';' || term.ch === '=') {
    kind = 'declaration';
  } else {
    return null;
  }

  const params = head.params;
  const chunks =
    params.length > 0
      ? splitParamListChunks(text, mask, head.paramList.open, head.paramList.close)
      : [];
  const returns = head.type.returns;
  // The return type cannot be rewritten in place, but the declaration itself is
  // still editable through the name / parameter token spans.
  const returnSynthetic = !isPrefixSpellable(returns);
  const signatureStart = nextSignificant(text, mask, prefixStart, nameStart);

  return {
    name,
    nameStart,
    nameEnd,
    qualifier: '',
    headStart: prefixStart,
    headEnd: head.declaratorEnd,
    returnType: {
      text: spellType(returns),
      start: head.typeStart,
      end: head.typeEnd,
      synthetic: returnSynthetic,
    },
    returnTypePosition: 'before',
    params,
    paramChunks: chunks,
    paramListOpen: head.paramList.open,
    paramListClose: head.paramList.close,
    kind,
    syntax: 'function',
    bodyStart,
    bodyEnd,
    style: 'cpp',
    structured: { returns, params: params.map((param) => param.typeNode) },
    structureOnly: false,
    signatureText: text
      .slice(signatureStart >= 0 ? signatureStart : prefixStart, head.declaratorEnd)
      .replace(/\s+/g, ' ')
      .trim(),
  };
}

/** @returns {FunctionModel|null} */
function parseParenDeclaration(text, mask, info, { name, nameStart, nameEnd, openParen, style }) {
  const close = matchClose(text, openParen, mask);
  if (close < 0) return null;
  if (info.id === 'dart' && hasUnsupportedDartParameters(text, mask, openParen, close)) {
    return null;
  }

  const after =
    style === 'cpp'
      ? classifyAfterParamsCpp(text, mask, close + 1, info)
      : classifyAfterParamsTs(text, mask, close + 1);
  if (!after) return null;

  // Reject call statements such as `f(a);` / `foo(x) { }` that have no return type.
  let qualifier = '';
  let returnType = { text: '', start: nameStart, end: nameStart };
  let headStart = nameStart;
  let isMethod = false;

  if (style === 'cpp') {
    const qualifierStart = qualifierStartBefore(text, mask, headStart);
    if (qualifierStart >= 0) {
      qualifier = text.slice(qualifierStart, nameStart).trim();
      headStart = qualifierStart;
    }
    const prefixStart = declarationHeadStart(text, mask, headStart);
    if (info.id === 'dart') {
      // `typedef Name = ... Function(...)` (new-style Dart typedef) and
      // assignment expressions are not function declarations.
      const beforeHead = previousCodeChar(text, mask, prefixStart);
      if (beforeHead && beforeHead.char === '=') return null;
    }
    const typeRange = stripPrefixSpecifiers(text, mask, prefixStart, headStart, info);
    // `else f(x);` / `return f(x);`: what precedes the name is a statement
    // keyword, not a type, so this is a call and not a declaration. Comments
    // between the type and the name must not count as type text.
    const prefixType = codeOnlyText(text, mask, typeRange.start, typeRange.end);
    const trimmedPrefix = prefixType.trim();
    const expressionPrefix =
      ((info.id === 'dart' || info.id === 'csharp' || info.id === 'java') &&
        /\b(?:await|yield|async)\b/.test(prefixType)) ||
      ((info.id === 'java' || info.id === 'dart') && /\bassert\b/.test(prefixType)) ||
      // Dart top-level arrow bodies: `int twice(int x) => helper(x);` makes a
      // later call look like `returnType = "int twice(int x) =>"`.
      (info.id === 'dart' && prefixType.includes('=>')) ||
      // Java/C# cast expressions: a Java return type never contains
      // parentheses after annotations/modifiers are stripped; a C# prefix may
      // only contain them as a generic argument or one complete tuple type.
      (info.id === 'java' && (prefixType.includes('(') || prefixType.includes(')'))) ||
      (info.id === 'csharp' && hasUnsafeCsharpPrefixParens(trimmedPrefix));
    if (
      NOT_A_TYPE_WORD.test(prefixType) ||
      expressionPrefix ||
      hasUnsafeCppStylePrefix(prefixType) ||
      hasUnsupportedDeclarationHead(info.id, prefixType)
    ) {
      return null;
    }
    returnType = { text: typeRange.text, start: typeRange.start, end: typeRange.end };
    headStart = trimRange(text, prefixStart, headStart).start;

    const hasPrefixType = returnType.text.length > 0;
    if (!hasPrefixType) {
      if (!qualifier) return null;
      // Without a return type only a real constructor (`Foo::Foo(...)`,
      // `ns::Foo::Foo(...)`, `Box<T>::Box(...)`) is a declaration. Qualified
      // static calls such as `Math::add(5, 6)` are not.
      if (qualifierBaseName(qualifier) !== name) return null;
    }
  } else {
    if (after.returnType) {
      returnType = {
        text: after.returnType.text !== undefined
          ? after.returnType.text
          : text.slice(after.returnType.start, after.returnType.end),
        start: after.returnType.start,
        end: after.returnType.end,
      };
    }
    const hasKeyword = hasFunctionKeyword(text, mask, nameStart);
    if (after.kind === 'declaration' && !returnType.text && !hasKeyword) {
      return null;
    }
    if (after.kind === 'definition' && !hasKeyword) isMethod = true;
  }

  if (after.kind !== 'definition' && after.kind !== 'arrow') {
    // A `{`-less TS declaration must be introduced by `function` or carry a type.
    if (style === 'ts' && !hasFunctionKeyword(text, mask, nameStart) && !returnType.text) return null;
  }

  const { params, chunks } = parseParamList(text, mask, style, openParen, close);
  if (
    style === 'cpp' &&
    info.family === 'cpp' &&
    params.some((param) => isLiteralOrExpressionParameter(param))
  ) {
    return null;
  }

  let bodyStart = -1;
  let bodyEnd = -1;
  if (after.kind === 'definition') {
    bodyStart = after.bodyOpen;
    bodyEnd = matchClose(text, bodyStart, mask, '{', '}');
  }

  const syntax = qualifier || isMethod ? 'method' : 'function';
  return {
    name,
    nameStart,
    nameEnd,
    qualifier,
    headStart,
    headEnd: Math.max(close + 1, returnType.end),
    returnType,
    returnTypePosition: style === 'ts' ? 'after' : 'before',
    params,
    paramChunks: chunks,
    paramListOpen: openParen,
    paramListClose: close,
    kind: /** @type {any} */ (after.kind === 'arrow' ? 'arrow' : after.kind),
    syntax: !returnType.text && qualifier ? 'constructor' : syntax,
    bodyStart,
    bodyEnd,
    style,
    structured:
      style === 'cpp'
        ? {
            returns: { kind: 'base', text: returnType.text },
            params: params.map((param) => param.typeNode || null),
          }
        : undefined,
    structureOnly: false,
    signatureText: '',
  };
}

/** @returns {FunctionModel|null} */
function parseArrowDeclaration(text, mask, info, { name, nameStart, nameEnd, eqAt }) {
  let i = skipSpaceForward(text, eqAt + 1);
  if (text.startsWith('async', i) && !isWordChar(text[i + 5])) i = skipSpaceForward(text, i + 5);

  if (text[i] === '(') {
    const close = matchClose(text, i, mask);
    if (close < 0) return null;
    let p = skipSpaceForward(text, close + 1);
    let returnType = { text: '', start: close + 1, end: close + 1 };
    if (text[p] === ':') {
      const range = parseTsReturnType(text, mask, p + 1, { stopAtArrow: true });
      if (!range) return null;
      returnType = { text: text.slice(range.start, range.end), start: range.start, end: range.end };
      p = skipSpaceForward(text, range.end);
    }
    if (!text.startsWith('=>', p)) return null;
    const body = arrowBody(text, mask, p + 2);
    const { params, chunks } = parseParamList(text, mask, 'ts', i, close);
    return {
      name,
      nameStart,
      nameEnd,
      qualifier: '',
      headStart: nameStart,
      headEnd: Math.max(close + 1, returnType.end),
      returnType,
      returnTypePosition: 'after',
      params,
      paramChunks: chunks,
      paramListOpen: i,
      paramListClose: close,
      kind: 'arrow',
      syntax: 'arrow',
      bodyStart: body.start,
      bodyEnd: body.end,
      style: 'ts',
    };
  }

  // single unparenthesised parameter:  const f = a => ...
  const word = findWordAt(text, i);
  if (!word) return null;
  const p = skipSpaceForward(text, word.end);
  let returnType = { text: '', start: word.end, end: word.end };
  let arrowAt = p;
  if (text[p] === ':') {
    // ambiguous with `x => ...` — a type annotation needs a parenthesised param list
    return null;
  }
  if (!text.startsWith('=>', arrowAt)) return null;
  const body = arrowBody(text, mask, arrowAt + 2);
  return {
    name,
    nameStart,
    nameEnd,
    qualifier: '',
    headStart: nameStart,
    headEnd: word.end,
    returnType,
    returnTypePosition: 'after',
    params: [
      {
        index: 0,
        text: word.word,
        start: word.start,
        end: word.end,
        name: word.word,
        nameStart: word.start,
        nameEnd: word.end,
        type: '',
        typeStart: word.start,
        typeEnd: word.start,
        declaratorStart: word.start,
        declaratorEnd: word.end,
        nameInsertPos: word.start,
        suffix: '',
        defaultValue: '',
        optional: false,
        variadic: false,
        mode: PARAM_MODES.named,
      },
    ],
    paramChunks: [{ start: word.start, end: word.end }],
    paramListOpen: -1,
    paramListClose: -1,
    kind: 'arrow',
    syntax: 'arrow',
    bodyStart: body.start,
    bodyEnd: body.end,
    style: 'ts',
  };
}

function arrowBody(text, mask, start) {
  const i = skipSpaceForward(text, start);
  if (text[i] === '{') {
    const close = matchClose(text, i, mask, '{', '}');
    return { start: i, end: close < 0 ? text.length : close + 1 };
  }
  // expression body: up to `;` or an unbalanced `)` / `,` / `}`
  let depth = 0;
  for (let k = i; k < text.length; k++) {
    if (mask[k] !== KIND.CODE) continue;
    const ch = text[k];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) return { start: i, end: k };
      depth--;
    } else if (ch === ';' && depth === 0) {
      return { start: i, end: k };
    }
  }
  return { start: i, end: text.length };
}

/* ------------------------------------------------------------------ */
/* public entry points                                                 */
/* ------------------------------------------------------------------ */

/**
 * Find every declaration of `name` in the document.
 * @returns {FunctionModel[]}
 */
export function findDeclarations(text, mask, info, name) {
  const models = [];
  const pattern = new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'g');
  let match;
  while ((match = pattern.exec(text)) !== null) {
    if (mask[match.index] !== KIND.CODE) continue;
    const model = parseDeclaration(text, mask, info, match.index, match.index + name.length);
    if (model) models.push(model);
  }
  return dedupeModels(models);
}

function dedupeModels(models) {
  const seen = new Set();
  const out = [];
  for (const model of models) {
    const key = `${model.nameStart}:${model.paramListClose}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(model);
  }
  return out;
}

/**
 * Enumerate every parseable function declaration in source order. Same-name
 * overloads and prototype/definition pairs are all listed separately; tokens
 * that do not parse as declarations are skipped.
 *
 * @param {string} text
 * @param {Uint8Array} mask
 * @param {{id?: string}} info
 * @returns {FunctionModel[]}
 */
export function listDeclarations(text, mask, info) {
  if (typeof text !== 'string' || !mask || !info) return [];
  if (!isSupportedLanguage(info.id)) return [];
  const models = [];
  const pattern = /[A-Za-z_$][A-Za-z0-9_$]*/g;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > 0 && isWordChar(text[match.index - 1])) continue;
    if (mask[match.index] !== KIND.CODE) continue;
    const model = parseDeclaration(text, mask, info, match.index, match.index + match[0].length);
    if (model) models.push(model);
  }
  return dedupeModels(models).sort((left, right) => left.nameStart - right.nameStart);
}

/**
 * @typedef {Object} Analysis
 * @property {boolean} ok
 * @property {string} [code] machine-readable failure code
 * @property {string} [message] human readable failure message
 * @property {string} langId
 * @property {string} text analysed document, for token-based refactors
 * @property {Uint8Array|null} mask
 * @property {FunctionModel} [model]
 * @property {FunctionModel[]} [declarations]
 * @property {boolean} multipleDeclarations
 * @property {boolean} [fromCallSite]
 * @property {any} [info]
 * @property {Map<string, any>} [typedefs]
 * @property {any[]} [sites]
 * @property {any} [editable]
 * @property {(target:number)=>number} [lineOf]
 * @property {number} [lineCount]
 */

/**
 * Explain why a plausible declaration was rejected, so the UI can show a
 * readable reason instead of a generic error.
 * @returns {{code:string,message:string}|null}
 */
function explainFailure(text, mask, info, word) {
  if (info.style === 'py') {
    if (text && mask) {
      const defInfo = pyDefKeywordBefore(text, mask, word.start);
      if (defInfo) {
        const result = parsePyDeclarationResult(text, mask, info, word.start, word.end);
        const key = result.error ? PY_FAILURE_KEYS[result.error] : '';
        if (key) {
          return { code: 'not-a-function', message: m(key) };
        }
      }
    }
    return null;
  }
  if (info.style !== 'cpp') return null;
  const around = text.slice(Math.max(0, word.start - 240), Math.min(text.length, word.end + 240));
  if (/[A-Za-z0-9_$]\s*::\s*\*/.test(around)) {
    return { code: 'unsupported-declarator', message: m('core.cursor.memberPointer') };
  }
  if (/(?:\bdecltype|\b__typeof__?|\btypeof)\s*\(/.test(around)) {
    return { code: 'unsupported-declarator', message: m('core.cursor.decltypeType') };
  }
  const groupOpen = findDeclaratorGroup(text, mask, word.start);
  if (groupOpen >= 0) {
    const close = matchClose(text, groupOpen, mask);
    if (close < 0) {
      return {
        code: 'unbalanced-declarator',
        message: m('core.cursor.unbalancedDeclarator', { word: word.word }),
      };
    }
    return {
      code: 'unsupported-declarator',
      message: m('core.cursor.functionPointerShape', { word: word.word }),
    };
  }
  return null;
}

/**
 * Main entry point: analyse the document around `offset`.
 * @param {string} text
 * @param {number} offset
 * @param {string} langId
 * @param {Uint8Array} [cachedMask]
 * @returns {Analysis}
 */
export function analyzeAt(text, offset, langId, cachedMask) {
  try {
    return analyzeAtCore(text, offset, langId, cachedMask);
  } catch {
    // A malformed document must never crash the panel; degrade to a message.
    return {
      ok: false,
      code: 'internal-parse-error',
      message: m('core.cursor.internalParseError'),
      langId,
      text,
      mask: cachedMask || null,
      declarations: [],
      multipleDeclarations: false,
      typedefs: new Map(),
    };
  }
}

function analyzeAtCore(text, offset, langId, cachedMask) {
  if (!isSupportedLanguage(langId)) {
    return {
      ok: false,
      code: 'unsupported-language',
      message: m('core.cursor.unsupportedLanguage', { lang: langId || 'plaintext' }),
      langId,
      text,
      mask: cachedMask || null,
      declarations: [],
      multipleDeclarations: false,
      typedefs: new Map(),
    };
  }
  const info = langInfo(langId);
  const mask = cachedMask || classifyCode(text, info.family);
  const { table: typedefs } = collectTypedefs(text, mask, info, text.length);
  const base = { langId, text, mask, info, declarations: [], multipleDeclarations: false, typedefs };

  const word = findWordAt(text, offset);
  if (!word) {
    return {
      ...base,
      ok: false,
      code: 'no-identifier',
      message: m('core.cursor.placeOnName'),
    };
  }

  const direct = parseDeclaration(text, mask, info, word.start, word.end);
  let model = direct;

  if (!model) {
    // Cursor may be on a call site: look for the matching declaration.
    const declarations = findDeclarations(text, mask, info, word.word);
    if (declarations.length === 0) {
      const reason = explainFailure(text, mask, info, word);
      if (reason) {
        return { ...base, ok: false, code: reason.code, message: reason.message };
      }
      return {
        ...base,
        ok: false,
        code: 'not-a-function',
        message: m('core.cursor.notFunction', { word: word.word }),
      };
    }
    model = pickCallSiteDeclaration(text, mask, declarations, offset, word);
    return {
      ...base,
      ok: true,
      model,
      declarations,
      multipleDeclarations: declarations.length > 1,
      fromCallSite: true,
    };
  }

  const declarations = findDeclarations(text, mask, info, model.name);
  return {
    ...base,
    ok: true,
    model,
    declarations,
    multipleDeclarations: declarations.length > 1,
    fromCallSite: false,
  };
}

/**
 * Prefer a declaration whose parenthesis range contains the cursor, then a
 * true call site with same-name overloads prefers the overload whose parameter
 * count matches the call's argument count, then a body that contains the
 * cursor, and finally the first declaration. The body check is a fallback for
 * calls that live inside a function body but do not match any overload arity.
 */
function pickCallSiteDeclaration(text, mask, declarations, offset, word) {
  for (const decl of declarations) {
    if (decl.paramListOpen < 0) continue;
    if (offset > decl.paramListOpen && offset <= decl.paramListClose) return decl;
  }
  if (declarations.length > 1 && word) {
    let p = skipSpaceForward(text, word.end);
    if (text[p] === '<') {
      const close = matchClose(text, p, mask, '<', '>');
      if (close > p) p = skipSpaceForward(text, close + 1);
    }
    if (text[p] === '(') {
      const close = matchClose(text, p, mask);
      if (close > p) {
        let argCount = 0;
        for (const chunk of splitTopLevel(text, p + 1, close, mask, { angles: false })) {
          const trimmed = trimRange(text, chunk.start, chunk.end);
          if (trimmed.start < trimmed.end) argCount++;
        }
        const exact = declarations.filter(
          (decl) => Array.isArray(decl.params) && decl.params.length === argCount,
        );
        if (exact.length > 0) return exact[0];
      }
    }
  }
  for (const decl of declarations) {
    if (decl.bodyStart >= 0 && offset > decl.bodyStart && offset <= decl.bodyEnd) return decl;
  }
  return declarations[0];
}
