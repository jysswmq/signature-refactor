/**
 * Language knowledge: how to lex a file, which parser style to use, what an
 * identifier may look like, and which words cannot be used as names.
 */

import { classifyCode } from './lex.js';
import { t as m } from '../i18n.js';

/** @typedef {'cpp'|'ts'|'generic'|'py'} Family */
/** @typedef {'cpp'|'ts'|'py'} Style */

const LANGUAGE_TABLE = {
  c: { family: 'cpp', style: 'cpp', label: 'C' },
  cpp: { family: 'cpp', style: 'cpp', label: 'C++' },
  'cuda-cpp': { family: 'cpp', style: 'cpp', label: 'CUDA C++' },
  'objective-c': { family: 'cpp', style: 'cpp', label: 'Objective-C' },
  'objective-cpp': { family: 'cpp', style: 'cpp', label: 'Objective-C++' },
  typescript: { family: 'ts', style: 'ts', label: 'TypeScript' },
  typescriptreact: { family: 'ts', style: 'ts', label: 'TypeScript React' },
  javascript: { family: 'ts', style: 'ts', label: 'JavaScript' },
  javascriptreact: { family: 'ts', style: 'ts', label: 'JavaScript React' },
  java: { family: 'generic', style: 'cpp', label: 'Java' },
  csharp: { family: 'generic', style: 'cpp', label: 'C#' },
  dart: { family: 'generic', style: 'cpp', label: 'Dart' },
  python: { family: 'py', style: 'py', label: 'Python' },
};

/** Language ids with a parser/tokenizer entry; used by the Code Action provider. */
export const LANGUAGE_IDS = Object.freeze(Object.keys(LANGUAGE_TABLE));

/**
 * Is this a language id the parser explicitly supports?
 * Unsupported ids are rejected with `unsupported-language` instead of being
 * parsed through the generic C-family fallback.
 * @param {string} langId
 */
export function isSupportedLanguage(langId) {
  return typeof langId === 'string' && Object.prototype.hasOwnProperty.call(LANGUAGE_TABLE, langId);
}

const CPP_RESERVED = new Set([
  'alignas', 'alignof', 'and', 'and_eq', 'asm', 'auto', 'bitand', 'bitor', 'bool', 'break', 'case',
  'catch', 'char', 'char8_t', 'char16_t', 'char32_t', 'class', 'compl', 'concept', 'const',
  'consteval', 'constexpr', 'constinit', 'const_cast', 'continue', 'co_await', 'co_return',
  'co_yield', 'decltype', 'default', 'delete', 'do', 'double', 'dynamic_cast', 'else', 'enum',
  'explicit', 'export', 'extern', 'false', 'float', 'for', 'friend', 'goto', 'if', 'inline', 'int',
  'long', 'mutable', 'namespace', 'new', 'noexcept', 'not', 'not_eq', 'nullptr', 'operator', 'or',
  'or_eq', 'private', 'protected', 'public', 'register', 'reinterpret_cast', 'requires', 'return',
  'short', 'signed', 'sizeof', 'static', 'static_assert', 'static_cast', 'struct', 'switch',
  'template', 'this', 'thread_local', 'throw', 'true', 'try', 'typedef', 'typeid', 'typename',
  'union', 'unsigned', 'using', 'virtual', 'void', 'volatile', 'wchar_t', 'while', 'xor', 'xor_eq',
]);

const TS_RESERVED = new Set([
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do',
  'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'import', 'in',
  'instanceof', 'new', 'null', 'return', 'super', 'switch', 'this', 'throw', 'true', 'try',
  'typeof', 'var', 'void', 'while', 'with', 'as', 'implements', 'interface', 'let', 'package',
  'private', 'protected', 'public', 'static', 'yield', 'any', 'boolean', 'constructor', 'declare',
  'get', 'module', 'require', 'number', 'set', 'string', 'symbol', 'type', 'from', 'of', 'async',
  'await', 'undefined',
]);

const PY_RESERVED = new Set([
  'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue',
  'def', 'del', 'elif', 'else', 'except', 'finally', 'for', 'from', 'global', 'if', 'import', 'in',
  'is', 'lambda', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with',
  'yield',
]);

/**
 * @param {string} langId VS Code language id
 * @returns {{id: string, family: Family, style: Style, label: string, reserved: Set<string>}}
 */
export function langInfo(langId) {
  const entry = LANGUAGE_TABLE[langId];
  if (entry) {
    return {
      id: langId,
      family: entry.family,
      style: entry.style,
      label: entry.label,
      reserved:
        entry.style === 'ts'
          ? TS_RESERVED
          : entry.style === 'py'
            ? PY_RESERVED
            : CPP_RESERVED,
    };
  }
  return {
    id: langId || 'plaintext',
    family: 'generic',
    style: 'cpp',
    label: (langId || 'text').toUpperCase(),
    reserved: CPP_RESERVED,
  };
}

/** Identifier syntax for the language family. */
export function isValidIdentifier(name, info) {
  if (typeof name !== 'string' || name.length === 0) return false;
  if (!/^[A-Za-z_]/.test(name)) return false;
  const pattern =
    info.family === 'cpp' || info.family === 'py'
      ? /^[A-Za-z_][A-Za-z0-9_]*$/
      : /^[A-Za-z_$][A-Za-z0-9_$]*$/;
  if (!pattern.test(name)) return false;
  return !info.reserved.has(name);
}

/** Languages without default arguments (C, Objective-C, Java, Dart). */
const NO_DEFAULT_ARGUMENTS = new Set(['c', 'objective-c', 'java', 'dart']);

/** Can a new parameter carry `= value` in this language? */
export function supportsParameterDefaults(info) {
  if (!info) return false;
  if (info.style === 'ts' || info.style === 'py') return true;
  // C# shares the C-family `Type name = value` spelling and supports optional
  // parameters; the planner's default-order validation applies to it as well.
  if (info.id === 'csharp') return true;
  if (info.family !== 'cpp') return false;
  return !NO_DEFAULT_ARGUMENTS.has(info.id);
}

/**
 * Languages whose parameter spelling the panel can produce safely.
 *
 * `Type name` languages are the C family plus Java / C# / Dart. TypeScript and
 * JavaScript use `name: Type`. Languages without a dedicated parser (Rust, Go,
 * Swift, Kotlin, PHP, ...) are not in `LANGUAGE_TABLE` at all, so this guard
 * only has to keep unsupported spellings out of the supported set.
 */
const PARAM_ADDITION_LANGUAGES = new Set([
  'c',
  'cpp',
  'cuda-cpp',
  'objective-c',
  'objective-cpp',
  'java',
  'csharp',
  'dart',
  'typescript',
  'typescriptreact',
  'javascript',
  'javascriptreact',
  'python',
]);

export function supportsParameterAddition(info) {
  return Boolean(info && PARAM_ADDITION_LANGUAGES.has(info.id));
}

/**
 * Validate a single default value or call-argument expression. This is not a
 * full expression parser; it only guarantees that the snippet cannot escape
 * the comma-separated list it is inserted into.
 * @returns {string|null} error message, or null when fine
 */
export function validateExpressionText(text) {
  const value = typeof text === 'string' ? text.trim() : '';
  if (value.length === 0) return m('core.expr.empty');
  if (value.includes(';')) return m('core.expr.semicolon');
  if (value.includes('//') || value.includes('/*')) return m('core.expr.comment');
  const stack = [];
  const pairs = { '(': ')', '[': ']', '{': '}' };
  for (const ch of value) {
    if (pairs[ch]) stack.push(pairs[ch]);
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (stack.pop() !== ch) return m('core.expr.bracketMismatch', { char: ch });
    } else if (ch === ',' && stack.length === 0) {
      return m('core.expr.comma');
    }
  }
  if (stack.length > 0) return m('core.expr.unclosed');
  return null;
}

/**
 * A type snippet is only accepted when it can live inside a parameter list
 * without changing the shape of that list.
 * @returns {string|null} error message, or null when fine
 */
export function validateTypeText(text) {
  const value = text.trim();
  if (value.length === 0) return m('core.type.empty');
  if (/[;]/.test(value)) return m('core.type.semicolon');
  if (/\bfn\b|=>/.test(value) && /\{/.test(value)) return m('core.type.functionBody');
  if (value.includes('//') || value.includes('/*')) return m('core.type.comment');
  const stack = [];
  const pairs = { '(': ')', '[': ']', '{': '}' };
  for (const ch of value) {
    if (pairs[ch]) stack.push(pairs[ch]);
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (stack.pop() !== ch) return m('core.type.bracketMismatch', { char: ch });
    } else if (ch === ',' && stack.length === 0) return m('core.type.comma');
  }
  if (stack.length > 0) return m('core.type.unclosed');
  return null;
}

/** Cheap content fingerprint so a reused uri/version can never return a stale mask. */
function fingerprint(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${text.length}:${hash >>> 0}`;
}

/** Cache so repeated opens of the panel do not re-lex an unchanged document. */
export class MaskCache {
  constructor(limit = 4) {
    this.limit = limit;
    /** @type {{key: string, fingerprint: string, mask: Uint8Array}[]} */
    this.entries = [];
  }

  /**
   * Entries match on both `key` (usually `${uri}@${version}`) and a content
   * fingerprint, so reopening a file whose version restarted at 1 (or the same
   * path in two workspaces) never returns a mask for different text.
   *
   * @param {string} key usually `${uri}@${version}`
   * @param {string} text
   * @param {Family} family
   * @returns {Uint8Array}
   */
  get(key, text, family) {
    const print = fingerprint(text);
    const hit = this.entries.find(
      (entry) => entry.key === key && entry.fingerprint === print,
    );
    if (hit) return hit.mask;
    const mask = classifyCode(text, family);
    this.entries = this.entries.filter((entry) => entry.key !== key);
    this.entries.unshift({ key, fingerprint: print, mask });
    if (this.entries.length > this.limit) this.entries.pop();
    return mask;
  }
}
