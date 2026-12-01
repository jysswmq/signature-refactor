/**
 * Language knowledge: how to lex a file, which parser style to use, what an
 * identifier may look like, and which words cannot be used as names.
 */

import { classifyCode } from './lex.js';
import { t as m } from '../i18n.js';

/** @typedef {'cpp'|'ts'|'generic'} Family */
/** @typedef {'cpp'|'ts'} Style */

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
  'csharp': { family: 'generic', style: 'cpp', label: 'C#' },
  rust: { family: 'generic', style: 'cpp', label: 'Rust' },
  go: { family: 'generic', style: 'cpp', label: 'Go' },
  swift: { family: 'generic', style: 'cpp', label: 'Swift' },
  kotlin: { family: 'generic', style: 'cpp', label: 'Kotlin' },
  php: { family: 'generic', style: 'ts', label: 'PHP' },
  dart: { family: 'generic', style: 'cpp', label: 'Dart' },
};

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
      reserved: entry.style === 'ts' ? TS_RESERVED : CPP_RESERVED,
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
  const pattern = info.family === 'cpp' ? /^[A-Za-z_][A-Za-z0-9_]*$/ : /^[A-Za-z_$][A-Za-z0-9_$]*$/;
  if (!pattern.test(name)) return false;
  return !info.reserved.has(name);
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

/** Cache so repeated opens of the panel do not re-lex an unchanged document. */
export class MaskCache {
  constructor(limit = 4) {
    this.limit = limit;
    /** @type {{key: string, mask: Uint8Array}[]} */
    this.entries = [];
  }

  /**
   * @param {string} key usually `${uri}@${version}`
   * @param {string} text
   * @param {Family} family
   * @returns {Uint8Array}
   */
  get(key, text, family) {
    const hit = this.entries.find((entry) => entry.key === key);
    if (hit) return hit.mask;
    const mask = classifyCode(text, family);
    this.entries.unshift({ key, mask });
    if (this.entries.length > this.limit) this.entries.pop();
    return mask;
  }
}
