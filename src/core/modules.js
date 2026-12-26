/**
 * Cross-file pairing support (project layer, pure).
 *
 * C/C++: parse `#include` directives so the host can pair a header with the
 * implementation file that includes it.
 * TS/JS: parse static imports/exports and compute conservative
 * import/export-specifier edits when an exported function is renamed.
 *
 * This module is deliberately free of VS Code or filesystem imports. The host
 * resolves specifiers to concrete files and attaches `target` to each module
 * reference before calling `planModuleBindings`.
 */

import { KIND } from './lex.js';
import { lineAt, lineStarts } from './text.js';

/** @param {string} value */
function collapse(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

/** @param {string} value */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Characters allowed in identifiers for the TS/JS family. */
const ID_START = /[A-Za-z_$]/;
const ID_PART = /[A-Za-z0-9_$]/;

/** @param {string} ch */
function isIdStart(ch) {
  return ch !== undefined && ID_START.test(ch);
}

/** @param {string} ch */
function isIdPart(ch) {
  return ch !== undefined && ID_PART.test(ch);
}

/**
 * Find every identifier token of `name` in CODE regions.
 * `\b` is unsuitable because `$` is a valid TS/JS identifier character.
 *
 * @param {string} text
 * @param {Uint8Array} mask
 * @param {string} name
 * @returns {number[]}
 */
function identifierOccurrences(text, mask, name) {
  const out = [];
  if (!name) return out;
  const pattern = new RegExp(escapeRegExp(name), 'g');
  let match;
  while ((match = pattern.exec(text)) !== null) {
    const start = match.index;
    const end = start + name.length;
    if (mask[start] !== KIND.CODE) continue;
    if (start > 0 && isIdPart(text[start - 1])) continue;
    if (end < text.length && isIdPart(text[end])) continue;
    out.push(start);
  }
  return out;
}

/** @param {number} index @param {{start:number,end:number}[]} ranges */
function insideRanges(index, ranges) {
  for (const range of ranges) {
    if (index >= range.start && index < range.end) return true;
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* C / C++ includes                                                    */
/* ------------------------------------------------------------------ */

/**
 * Parse `#include "..."` and `#include <...>` directives.
 * Only directive lines (as classified by the lexer) are considered.
 *
 * @param {string} text
 * @param {Uint8Array} mask
 * @returns {{specifier:string,quoted:boolean,start:number,end:number,line:number}[]}
 */
export function parseCppIncludes(text, mask) {
  /** @type {{specifier:string,quoted:boolean,start:number,end:number,line:number}[]} */
  const includes = [];
  if (typeof text !== 'string' || !mask) return includes;
  const starts = lineStarts(text);
  const pattern = /^[ \t]*#[ \t]*include[ \t]*(?:"([^"\r\n]+)"|<([^>\r\n]+)>)/gm;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    const hash = match.index + match[0].indexOf('#');
    if (mask[hash] !== KIND.DIRECTIVE) continue;
    const quoted = match[1] !== undefined;
    includes.push({
      specifier: quoted ? match[1] : match[2],
      quoted,
      start: hash,
      end: match.index + match[0].length,
      line: lineAt(starts, hash) + 1,
    });
  }
  return includes;
}

/* ------------------------------------------------------------------ */
/* TS / JS import / export parser                                      */
/* ------------------------------------------------------------------ */

/** @param {string} text @param {Uint8Array} mask @param {number} index */
function skipTrivia(text, mask, index) {
  let i = index;
  while (i < text.length) {
    if (mask[i] === KIND.COMMENT) {
      i++;
      continue;
    }
    const ch = text[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v') {
      i++;
      continue;
    }
    break;
  }
  return i;
}

/** @param {string} text @param {Uint8Array} mask @param {number} index */
function readIdentifier(text, mask, index) {
  if (index < 0 || index >= text.length) return null;
  if (mask[index] !== KIND.CODE) return null;
  if (!isIdStart(text[index])) return null;
  let end = index + 1;
  while (end < text.length && mask[end] === KIND.CODE && isIdPart(text[end])) end++;
  return { word: text.slice(index, end), start: index, end };
}

/** @param {string} text @param {Uint8Array} mask @param {number} index */
function readStringLiteral(text, mask, index) {
  if (index < 0 || index >= text.length) return null;
  if (mask[index] !== KIND.STRING) return null;
  const quote = text[index];
  if (quote !== '"' && quote !== "'") return null;
  let end = index + 1;
  let value = '';
  while (end < text.length) {
    const ch = text[end];
    if (ch === '\\') {
      const next = text[end + 1];
      if (next === undefined) {
        break;
      }
      value += next === 'n' ? '\n' : next === 't' ? '\t' : next === 'r' ? '\r' : next;
      end += 2;
      continue;
    }
    if (ch === quote) return { value, start: index, end: end + 1 };
    if (ch === '\n') return null;
    value += ch;
    end++;
  }
  return null;
}

/**
 * Parse the inside of `{ ... }` named specifiers.
 * Handles `name`, `name as alias`, and TS `type name` entries.
 *
 * @param {string} text
 * @param {Uint8Array} mask
 * @param {number} openIndex
 */
function parseBraceBindings(text, mask, openIndex) {
  /** @type {{first:{word:string,start:number,end:number}, second:{word:string,start:number,end:number}|null, typeOnly:boolean}[]} */
  const entries = [];
  let i = skipTrivia(text, mask, openIndex + 1);
  let closed = false;
  let guard = 0;
  while (i < text.length && guard++ < 2000) {
    i = skipTrivia(text, mask, i);
    if (i >= text.length) break;
    if (text[i] === '}') {
      i++;
      closed = true;
      break;
    }
    if (text[i] === ',') {
      i++;
      continue;
    }
    let typeOnly = false;
    let first = readIdentifier(text, mask, i);
    if (!first) {
      const literal = readStringLiteral(text, mask, i);
      if (literal) {
        let j = skipTrivia(text, mask, literal.end);
        const asWord = readIdentifier(text, mask, j);
        if (asWord && asWord.word === 'as') {
          const alias = readIdentifier(text, mask, skipTrivia(text, mask, asWord.end));
          j = alias ? alias.end : asWord.end;
        }
        i = j;
        continue;
      }
      i++;
      continue;
    }
    let token = first;
    let after = skipTrivia(text, mask, first.end);
    const secondToken = readIdentifier(text, mask, after);
    if (first.word === 'type' && secondToken && secondToken.word !== 'as') {
      // `type Foo [as Bar]`
      typeOnly = true;
      token = secondToken;
      after = skipTrivia(text, mask, secondToken.end);
    }
    let alias = null;
    const asWord = readIdentifier(text, mask, after);
    if (asWord && asWord.word === 'as') {
      const aliasToken = readIdentifier(text, mask, skipTrivia(text, mask, asWord.end));
      if (aliasToken) {
        alias = aliasToken;
        after = aliasToken.end;
      } else {
        after = asWord.end;
      }
    }
    entries.push({ first: token, second: alias, typeOnly });
    i = skipTrivia(text, mask, after);
    if (text[i] === ',') i++;
  }
  return { entries, end: i, closed };
}

/**
 * @param {string} text
 * @param {Uint8Array} mask
 * @param {number} start
 * @param {number[]} starts
 */
function parseImportAt(text, mask, start, starts) {
  const line = lineAt(starts, start) + 1;
  let i = skipTrivia(text, mask, start + 6);
  if (text[i] === '(' || text[i] === '.' || text[i] === '=') return null;

  let typeOnly = false;
  const typeWord = readIdentifier(text, mask, i);
  if (typeWord && typeWord.word === 'type') {
    const afterType = skipTrivia(text, mask, typeWord.end);
    const nextWord = readIdentifier(text, mask, afterType);
    if (text[afterType] === '{' || text[afterType] === '*' || (nextWord && nextWord.word !== 'from')) {
      typeOnly = true;
      i = afterType;
    }
  }

  if (text[i] === '"' || text[i] === "'") {
    const literal = readStringLiteral(text, mask, i);
    if (!literal) return null;
    return {
      kind: 'import',
      typeOnly,
      sideEffect: true,
      source: literal.value,
      specifierStart: literal.start,
      specifierEnd: literal.end,
      bindings: [],
      start,
      end: literal.end,
      line,
    };
  }

  /** @type {any[]} */
  const bindings = [];
  let sawClause = false;
  let guard = 0;
  while (i < text.length && guard++ < 500) {
    i = skipTrivia(text, mask, i);
    const ch = text[i];
    if (ch === ',') {
      i++;
      continue;
    }
    if (ch === '*') {
      const asWord = readIdentifier(text, mask, skipTrivia(text, mask, i + 1));
      if (!asWord || asWord.word !== 'as') return null;
      const local = readIdentifier(text, mask, skipTrivia(text, mask, asWord.end));
      if (!local) return null;
      bindings.push({
        kind: 'namespace',
        imported: '*',
        local: local.word,
        localStart: local.start,
        localEnd: local.end,
        importedStart: -1,
        importedEnd: -1,
        aliased: true,
        typeOnly,
      });
      i = local.end;
      sawClause = true;
      continue;
    }
    if (ch === '{') {
      const parsed = parseBraceBindings(text, mask, i);
      if (!parsed.closed) return null;
      for (const entry of parsed.entries) {
        if (entry.typeOnly) continue;
        const localToken = entry.second || entry.first;
        bindings.push({
          kind: 'named',
          imported: entry.first.word,
          local: localToken.word,
          importedStart: entry.first.start,
          importedEnd: entry.first.end,
          localStart: localToken.start,
          localEnd: localToken.end,
          aliased: Boolean(entry.second),
          typeOnly: false,
        });
      }
      i = parsed.end;
      sawClause = true;
      continue;
    }
    const word = readIdentifier(text, mask, i);
    if (word && word.word === 'from') {
      i = word.end;
      break;
    }
    if (word) {
      if (sawClause) return null;
      sawClause = true;
      bindings.push({
        kind: 'default',
        imported: 'default',
        local: word.word,
        localStart: word.start,
        localEnd: word.end,
        importedStart: word.start,
        importedEnd: word.end,
        aliased: false,
        typeOnly,
      });
      i = word.end;
      continue;
    }
    return null;
  }
  if (!sawClause) return null;
  i = skipTrivia(text, mask, i);
  const literal = readStringLiteral(text, mask, i);
  if (!literal) return null;
  return {
    kind: 'import',
    typeOnly,
    sideEffect: false,
    source: literal.value,
    specifierStart: literal.start,
    specifierEnd: literal.end,
    bindings: typeOnly ? [] : bindings,
    start,
    end: literal.end,
    line,
  };
}

/**
 * @param {string} text
 * @param {Uint8Array} mask
 * @param {number} start
 * @param {number[]} starts
 */
function parseExportAt(text, mask, start, starts) {
  const line = lineAt(starts, start) + 1;
  let i = skipTrivia(text, mask, start + 6);
  if (text[i] === '=') return null;

  let typeOnly = false;
  let word = readIdentifier(text, mask, i);
  if (word && word.word === 'type') {
    const afterType = skipTrivia(text, mask, word.end);
    if (text[afterType] === '{' || text[afterType] === '*') {
      typeOnly = true;
      i = afterType;
      word = null;
    } else {
      return { kind: 'skip', end: word.end, line };
    }
  }

  if (word && word.word === 'default') {
    let j = skipTrivia(text, mask, word.end);
    let next = readIdentifier(text, mask, j);
    if (next && next.word === 'async') {
      j = skipTrivia(text, mask, next.end);
      next = readIdentifier(text, mask, j);
    }
    if (next && next.word === 'function') {
      let k = skipTrivia(text, mask, next.end);
      if (text[k] === '*') k = skipTrivia(text, mask, k + 1);
      const name = readIdentifier(text, mask, k);
      if (name) {
        return {
          kind: 'exportDecl',
          default: true,
          name: name.word,
          nameStart: name.start,
          nameEnd: name.end,
          start,
          end: name.end,
          line,
        };
      }
    }
    return { kind: 'skip', end: word.end, line };
  }

  if (text[i] === '*') {
    let j = skipTrivia(text, mask, i + 1);
    let exported = null;
    let next = readIdentifier(text, mask, j);
    if (next && next.word === 'as') {
      const name = readIdentifier(text, mask, skipTrivia(text, mask, next.end));
      if (!name) return null;
      exported = name;
      j = skipTrivia(text, mask, name.end);
      next = readIdentifier(text, mask, j);
    }
    if (!next || next.word !== 'from') return null;
    const literal = readStringLiteral(text, mask, skipTrivia(text, mask, next.end));
    if (!literal) return null;
    if (exported) {
      return {
        kind: 'exportNamespace',
        typeOnly,
        source: literal.value,
        specifierStart: literal.start,
        specifierEnd: literal.end,
        exported: exported.word,
        exportedStart: exported.start,
        exportedEnd: exported.end,
        start,
        end: literal.end,
        line,
      };
    }
    return {
      kind: 'exportAll',
      typeOnly,
      source: literal.value,
      specifierStart: literal.start,
      specifierEnd: literal.end,
      start,
      end: literal.end,
      line,
    };
  }

  if (text[i] === '{') {
    const parsed = parseBraceBindings(text, mask, i);
    if (!parsed.closed) return null;
    const afterBrace = skipTrivia(text, mask, parsed.end);
    const fromWord = readIdentifier(text, mask, afterBrace);
    if (fromWord && fromWord.word === 'from') {
      const literal = readStringLiteral(text, mask, skipTrivia(text, mask, fromWord.end));
      if (!literal) return null;
      /** @type {any[]} */
      const bindings = [];
      for (const entry of parsed.entries) {
        if (entry.typeOnly) continue;
        const exportedToken = entry.second || entry.first;
        bindings.push({
          imported: entry.first.word,
          exported: exportedToken.word,
          importedStart: entry.first.start,
          importedEnd: entry.first.end,
          exportedStart: exportedToken.start,
          exportedEnd: exportedToken.end,
          aliased: Boolean(entry.second),
        });
      }
      return {
        kind: 'reexport',
        typeOnly,
        source: literal.value,
        specifierStart: literal.start,
        specifierEnd: literal.end,
        bindings: typeOnly ? [] : bindings,
        start,
        end: literal.end,
        line,
      };
    }
    /** @type {any[]} */
    const bindings = [];
    for (const entry of parsed.entries) {
      if (entry.typeOnly) continue;
      const exportedToken = entry.second || entry.first;
      bindings.push({
        local: entry.first.word,
        exported: exportedToken.word,
        localStart: entry.first.start,
        localEnd: entry.first.end,
        exportedStart: exportedToken.start,
        exportedEnd: exportedToken.end,
        aliased: Boolean(entry.second),
      });
    }
    return {
      kind: 'localExport',
      typeOnly,
      bindings: typeOnly ? [] : bindings,
      start,
      end: parsed.end,
      line,
    };
  }

  if (!word) word = readIdentifier(text, mask, i);
  if (!word) return null;
  if (word.word === 'declare') {
    i = skipTrivia(text, mask, word.end);
    word = readIdentifier(text, mask, i);
  }
  if (word && word.word === 'async') {
    i = skipTrivia(text, mask, word.end);
    word = readIdentifier(text, mask, i);
  }
  if (word && word.word === 'function') {
    let k = skipTrivia(text, mask, word.end);
    if (text[k] === '*') k = skipTrivia(text, mask, k + 1);
    const name = readIdentifier(text, mask, k);
    if (!name) return { kind: 'skip', end: word.end, line };
    return {
      kind: 'exportDecl',
      default: false,
      name: name.word,
      nameStart: name.start,
      nameEnd: name.end,
      start,
      end: name.end,
      line,
    };
  }
  if (word && (word.word === 'const' || word.word === 'let' || word.word === 'var')) {
    const name = readIdentifier(text, mask, skipTrivia(text, mask, word.end));
    if (!name) return { kind: 'skip', end: word.end, line };
    return {
      kind: 'exportDecl',
      default: false,
      name: name.word,
      nameStart: name.start,
      nameEnd: name.end,
      start,
      end: name.end,
      line,
    };
  }
  return { kind: 'skip', end: word.end, line };
}

/**
 * Parse static import/export statements from a TS/JS file.
 *
 * @param {string} text
 * @param {Uint8Array} mask
 * @returns {{
 *   references: any[],
 *   localExports: any[],
 *   exportDecls: any[],
 * }}
 */
export function parseModuleSyntax(text, mask) {
  /** @type {any[]} */
  const references = [];
  /** @type {any[]} */
  const localExports = [];
  /** @type {any[]} */
  const exportDecls = [];
  if (typeof text !== 'string' || !mask) return { references, localExports, exportDecls };
  const starts = lineStarts(text);
  const pattern = /\b(import|export)\b/g;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    const index = match.index;
    if (mask[index] !== KIND.CODE) continue;
    let previous = index - 1;
    while (previous >= 0 && /\s/.test(text[previous])) previous--;
    if (previous >= 0 && text[previous] === '.') continue;
    const parsed =
      match[1] === 'import'
        ? parseImportAt(text, mask, index, starts)
        : parseExportAt(text, mask, index, starts);
    if (!parsed) continue;
    if (parsed.end > pattern.lastIndex) pattern.lastIndex = parsed.end;
    if (parsed.kind === 'import' || parsed.kind === 'reexport' || parsed.kind === 'exportAll' || parsed.kind === 'exportNamespace') {
      references.push(parsed);
    } else if (parsed.kind === 'localExport') {
      localExports.push(parsed);
    } else if (parsed.kind === 'exportDecl') {
      exportDecls.push(parsed);
    }
  }
  return { references, localExports, exportDecls };
}

/**
 * Does the module syntax mention `name` as an import/export binding?
 * @param {any} module
 * @param {string} name
 */
export function moduleMentionsSymbol(module, name) {
  if (!module || !name) return false;
  for (const ref of module.references || []) {
    if (ref.typeOnly) continue;
    if (ref.kind === 'import') {
      for (const binding of ref.bindings || []) {
        if (binding.kind === 'named' && (binding.imported === name || binding.local === name)) return true;
        if (binding.kind === 'default' && binding.local === name) return true;
      }
    } else if (ref.kind === 'reexport') {
      for (const binding of ref.bindings || []) {
        if (binding.imported === name || binding.exported === name) return true;
      }
    } else if (ref.kind === 'exportNamespace' && ref.exported === name) {
      return true;
    }
  }
  for (const group of module.localExports || []) {
    for (const binding of group.bindings || []) {
      if (binding.local === name || binding.exported === name) return true;
    }
  }
  for (const decl of module.exportDecls || []) {
    if (decl.name === name) return true;
  }
  return false;
}

/**
 * Named exports whose name changes when the active declaration is renamed.
 * @param {any} module
 * @param {string} oldName
 * @param {string} newName
 * @returns {Map<string,string>}
 */
export function activeExportTransitions(module, oldName, newName) {
  /** @type {Map<string,string>} */
  const transitions = new Map();
  if (!module || !oldName || !newName || oldName === 'default') return transitions;
  const add = () => transitions.set(oldName, newName);
  for (const decl of module.exportDecls || []) {
    if (!decl.default && decl.name === oldName) add();
  }
  for (const group of module.localExports || []) {
    for (const binding of group.bindings || []) {
      if (
        binding.local === oldName &&
        binding.exported === oldName &&
        binding.exported !== 'default'
      ) {
        add();
      }
    }
  }
  return transitions;
}

/* ------------------------------------------------------------------ */
/* import / export binding sync                                        */
/* ------------------------------------------------------------------ */

/** @param {any} binding */
function defaultBindingLocal(binding) {
  return binding && binding.local === undefined ? '' : String(binding.local || '');
}

/**
 * Compute import/export binding edits for modules connected to the active
 * module when its named export `oldName` becomes `newName`.
 *
 * Each file in `files` has `{uid, text, mask, module, sites, info}` and every
 * module reference has a resolved `ref.target` uid (or null/undefined).
 * Files without `text` are only used as pass-through graph nodes (e.g. a
 * barrel that only has `export * from`).
 *
 * Conservative rules:
 *   - explicit aliases (`import { a as b }`, `export { a as b }`) keep their
 *     alias; only the imported/exported specifier that must follow the rename
 *     is edited;
 *   - an unaliased import's local binding is renamed only when every local use
 *     is a call site, import specifier or local-export specifier; otherwise the
 *     import falls back to `import { new as old }` and local uses stay intact;
 *   - `export * from` passes the transition through without editing;
 *   - default / namespace bindings and non-relative module specifiers are not
 *     rewritten (namespace member calls are still handled by call-site rows).
 *
 * @param {{
 *   activeUid: string,
 *   oldName: string,
 *   newName: string,
 *   activeModule: any,
 *   files: Map<string, any>,
 *   excludedByFile?: Map<string, Set<number>|number[]>,
 * }} input
 *   `excludedByFile` lists call-site ids per file uid that the user chose to
 *   leave untouched (or that semantic filtering excluded). An excluded call
 *   still references the old local name, so the import binding falls back to
 *   an explicit alias (`new as old`) instead of a bare local rename.
 */
export function planModuleBindings(input) {
  const { activeUid, oldName, newName, activeModule } = input;
  const files = input.files instanceof Map ? input.files : new Map();
  /** @type {Map<string, Set<number>>} */
  const excludedByFile = new Map();
  if (input.excludedByFile instanceof Map) {
    for (const [uid, raw] of input.excludedByFile) {
      if (typeof uid !== 'string') continue;
      const set = new Set();
      for (const value of raw instanceof Set ? raw : Array.isArray(raw) ? raw : []) {
        const id = Number(value);
        if (Number.isInteger(id) && id >= 0) set.add(id);
      }
      if (set.size > 0) excludedByFile.set(uid, set);
    }
  }
  /** @type {Map<string, any>} */
  const byFile = new Map();
  /** @type {Set<string>} */
  const related = new Set();
  /** @type {Map<string, Map<string,string>>} */
  const transitionsByFile = new Map();
  const identity = oldName === newName;

  const activeEntry = files.get(activeUid);
  if (!activeEntry && activeModule) {
    files.set(activeUid, { uid: activeUid, module: activeModule });
  }

  /** Reverse module graph: target uid -> referencing files. */
  const reverse = new Map();
  for (const entry of files.values()) {
    if (!entry || !entry.module) continue;
    for (const ref of entry.module.references || []) {
      if (!ref || ref.typeOnly || !ref.target) continue;
      let list = reverse.get(ref.target);
      if (!list) {
        list = [];
        reverse.set(ref.target, list);
      }
      list.push({ uid: entry.uid, ref });
    }
  }

  const resultFor = (uid) => {
    let result = byFile.get(uid);
    if (!result) {
      result = {
        uid,
        editMap: new Map(),
        changes: new Map(),
        rows: [],
        edits: [],
        changed: 0,
        localName: null,
        conflict: false,
        paired: false,
        _localRenames: new Map(),
        _preserveLocal: null,
      };
      byFile.set(uid, result);
    }
    return result;
  };

  const maybeResultFor = (uid) => byFile.get(uid) || null;

  const addEdit = (uid, start, end, newText) => {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) {
      resultFor(uid).conflict = true;
      return;
    }
    const result = resultFor(uid);
    const key = `${start}:${end}`;
    const previous = result.editMap.get(key);
    if (previous !== undefined) {
      if (previous !== newText) result.conflict = true;
      return;
    }
    result.editMap.set(key, newText);
  };

  const markChange = (uid, start, end, line, kind) => {
    const result = resultFor(uid);
    const key = `${start}:${end}`;
    if (!result.changes.has(key)) result.changes.set(key, { start, end, line, kind });
  };

  const transitionsFor = (uid) => {
    let map = transitionsByFile.get(uid);
    if (!map) {
      map = new Map();
      transitionsByFile.set(uid, map);
    }
    return map;
  };

  /** @type {{uid:string}[]} */
  const queue = [];
  const queued = new Set();
  const enqueue = (uid) => {
    if (queued.has(uid)) return;
    queued.add(uid);
    queue.push({ uid });
  };
  const addTransition = (uid, from, to) => {
    if (!from || !to || from === 'default' || to === 'default') return;
    const map = transitionsFor(uid);
    if (map.has(from)) {
      if (map.get(from) !== to) resultFor(uid).conflict = true;
      return;
    }
    map.set(from, to);
    related.add(uid);
    enqueue(uid);
  };

  const initial = activeExportTransitions(activeModule, oldName, newName);
  const activeTransitions = transitionsFor(activeUid);
  for (const [from, to] of initial) activeTransitions.set(from, to);
  if (initial.size > 0) enqueue(activeUid);

  // Direct default imports of the active module: default import names are
  // chosen locally and never follow the active declaration's name, even when
  // the active function is a default export (`export default function foo`).
  // Preserve their local calls instead of renaming them, and surface a
  // baseline/paired row so the project layer shows the relationship.
  for (const { uid, ref } of reverse.get(activeUid) || []) {
    if (uid === activeUid || !ref || ref.typeOnly || ref.kind !== 'import') continue;
    for (const binding of ref.bindings || []) {
      if (binding.typeOnly || binding.kind !== 'default' || !binding.local) continue;
      const result = resultFor(uid);
      result.paired = true;
      related.add(uid);
      if (binding.local === oldName) {
        if (!identity) result._preserveLocal = binding.local;
        markChange(uid, ref.start, ref.end, ref.line, 'import');
      } else if (identity) {
        markChange(uid, ref.start, ref.end, ref.line, 'import');
      }
    }
  }

  /** Ensure an unaliased import's local name can follow `oldLocal -> newLocal`. */
  const canRenameLocal = (entry, oldLocal, newLocal, allowed) => {
    if (!entry || typeof entry.text !== 'string' || !entry.mask) return false;
    if (!newLocal || newLocal === oldLocal) return true;
    const result = maybeResultFor(entry.uid);
    if (result && result._preserveLocal && result._preserveLocal !== oldLocal && result._preserveLocal === newLocal) {
      return false;
    }
    // Allowed spans: import/reexport specifier tokens, local-export tokens and
    // call-site names. Any other CODE occurrence is a local value reference and
    // makes the rename risky, so the caller falls back to an explicit alias.
    const allowedSpans = allowed || [];
    const module = entry.module || { references: [], localExports: [] };
    for (const ref of module.references || []) {
      if (ref.kind === 'import') {
        for (const binding of ref.bindings || []) {
          if (binding.importedStart >= 0) {
            allowedSpans.push({ start: binding.importedStart, end: binding.importedEnd });
          }
          if (binding.localStart >= 0) {
            allowedSpans.push({ start: binding.localStart, end: binding.localEnd });
          }
        }
      } else if (ref.kind === 'reexport') {
        for (const binding of ref.bindings || []) {
          allowedSpans.push({ start: binding.importedStart, end: binding.importedEnd });
          allowedSpans.push({ start: binding.exportedStart, end: binding.exportedEnd });
        }
      }
    }
    for (const group of module.localExports || []) {
      for (const binding of group.bindings || []) {
        allowedSpans.push({ start: binding.localStart, end: binding.localEnd });
        allowedSpans.push({ start: binding.exportedStart, end: binding.exportedEnd });
      }
    }
    const excluded = excludedByFile.get(entry.uid) || null;
    for (const site of entry.sites || []) {
      // Excluded call sites keep the old local identifier in the file; treating
      // them as renameable would leave a dangling reference after the import
      // is renamed, so they must fall through to the alias fallback below.
      if (excluded && excluded.has(Number(site.index))) continue;
      allowedSpans.push({ start: site.nameStart, end: site.nameEnd });
    }
    for (const occurrence of identifierOccurrences(entry.text, entry.mask, oldLocal)) {
      if (insideRanges(occurrence, allowedSpans)) continue;
      const previous = occurrence > 0 ? entry.text[occurrence - 1] : '';
      if (previous === '.') continue;
      return false;
    }
    for (const occurrence of identifierOccurrences(entry.text, entry.mask, newLocal)) {
      // Any existing CODE occurrence of the new local name (even in another
      // import binding) would collide; a property access `.name` is fine.
      const previous = occurrence > 0 ? entry.text[occurrence - 1] : '';
      if (previous === '.') continue;
      return false;
    }
    return true;
  };

  const applyLocalRename = (entry, oldLocal, newLocal) => {
    let renamedExport = false;
    for (const group of (entry.module && entry.module.localExports) || []) {
      for (const binding of group.bindings || []) {
        if (binding.local !== oldLocal) continue;
        markChange(entry.uid, group.start, group.end, group.line, 'localExport');
        addEdit(entry.uid, binding.localStart, binding.localEnd, newLocal);
        if (!binding.aliased) {
          // Shorthand `export { foo }`: the single token is both local and
          // exported, so the public name follows the rename too.
          if (binding.exported !== 'default') {
            addTransition(entry.uid, oldLocal, newLocal);
            renamedExport = true;
          }
        } else if (binding.exported === oldLocal && binding.exported !== 'default') {
          // `export { foo as foo }` explicitly repeats the old name; keep the
          // public name in sync just like the active module's rename does.
          addEdit(entry.uid, binding.exportedStart, binding.exportedEnd, newLocal);
          addTransition(entry.uid, oldLocal, newLocal);
          renamedExport = true;
        }
      }
    }
    return renamedExport || false;
  };

  const processed = new Set();
  let guard = 0;
  while (queue.length > 0 && guard++ < 10000) {
    const item = queue.shift();
    queued.delete(item.uid);
    const targetUid = item.uid;
    const targetMap = transitionsByFile.get(targetUid);
    if (!targetMap || targetMap.size === 0) continue;
    const references = reverse.get(targetUid) || [];
    for (const { uid, ref } of references) {
      if (uid === activeUid) continue;
      const entry = files.get(uid);
      if (!entry || !entry.module) continue;
      const result = resultFor(uid);
      if (ref.typeOnly) continue;
      if (ref.kind === 'exportAll') {
        for (const [from, to] of targetMap) {
          addTransition(uid, from, to);
        }
        result.paired = true;
        related.add(uid);
        continue;
      }
      if (ref.kind === 'exportNamespace') continue;
      if (ref.kind === 'import') {
        for (const binding of ref.bindings || []) {
          if (binding.typeOnly) continue;
          if (binding.kind === 'default') {
            if (binding.local === oldName && targetUid === activeUid) {
              // Default-export local names are arbitrary; never rename calls.
              if (!result._preserveLocal) result._preserveLocal = binding.local;
            }
            continue;
          }
          if (binding.kind !== 'named') continue;
          if (!targetMap.has(binding.imported)) continue;
          const newImported = targetMap.get(binding.imported);
          const key = `${uid}:${ref.start}:${binding.importedStart}:${newImported}`;
          if (processed.has(key)) continue;
          processed.add(key);
          result.paired = true;
          related.add(uid);
          if (newImported === binding.imported) {
            if (identity) {
              markChange(uid, ref.start, ref.end, ref.line, 'import');
              if (!binding.aliased) {
                const oldLocal = binding.local;
                for (const group of entry.module.localExports || []) {
                  for (const localBinding of group.bindings || []) {
                    if (localBinding.local !== oldLocal) continue;
                    if (localBinding.exported !== oldLocal || localBinding.exported === 'default') {
                      continue;
                    }
                    markChange(uid, group.start, group.end, group.line, 'localExport');
                    addTransition(uid, oldLocal, oldLocal);
                  }
                }
              }
            }
            continue;
          }
          markChange(uid, ref.start, ref.end, ref.line, 'import');
          if (binding.aliased) {
            addEdit(uid, binding.importedStart, binding.importedEnd, newImported);
            if (binding.local === oldName && !result._preserveLocal) {
              result._preserveLocal = binding.local;
            }
            continue;
          }
          const oldLocal = binding.local;
          const desiredLocal = newImported;
          const safe =
            oldLocal !== desiredLocal &&
            canRenameLocal(entry, oldLocal, desiredLocal);
          if (safe) {
            addEdit(uid, binding.importedStart, binding.importedEnd, desiredLocal);
            result._localRenames.set(oldLocal, desiredLocal);
            applyLocalRename(entry, oldLocal, desiredLocal);
          } else {
            addEdit(
              uid,
              binding.importedStart,
              binding.importedEnd,
              `${desiredLocal} as ${oldLocal}`,
            );
            if (!result._preserveLocal) result._preserveLocal = oldLocal;
          }
        }
        continue;
      }
      if (ref.kind === 'reexport') {
        for (const binding of ref.bindings || []) {
          if (!targetMap.has(binding.imported)) continue;
          const newImported = targetMap.get(binding.imported);
          const key = `${uid}:${ref.start}:${binding.importedStart}:${newImported}`;
          if (processed.has(key)) continue;
          processed.add(key);
          result.paired = true;
          related.add(uid);
          if (newImported === binding.imported) {
            if (identity) {
              markChange(uid, ref.start, ref.end, ref.line, 'reexport');
              if (!binding.aliased) addTransition(uid, binding.imported, newImported);
            }
            continue;
          }
          markChange(uid, ref.start, ref.end, ref.line, 'reexport');
          addEdit(uid, binding.importedStart, binding.importedEnd, newImported);
          if (!binding.aliased && binding.exported !== 'default') {
            addTransition(uid, binding.imported, newImported);
          }
        }
        continue;
      }
    }
  }

  // Fill in the file who default-imports the active function: its calls keep
  // the local name.
  const finalize = () => {
    for (const result of byFile.values()) {
      const entry = files.get(result.uid);
      const edits = [];
      for (const [span, newText] of result.editMap) {
        const [startStr, endStr] = span.split(':');
        edits.push({ start: Number(startStr), end: Number(endStr), newText });
      }
      edits.sort((a, b) => a.start - b.start || a.end - b.end);
      result.edits = edits;
      const text = entry && typeof entry.text === 'string' ? entry.text : '';
      const mask = entry && entry.mask ? entry.mask : null;
      if (edits.length > 0 && (!text || !mask)) {
        result.conflict = true;
      }
      /** @type {any[]} */
      const rows = [];
      const groups = Array.from(result.changes.values()).sort(
        (a, b) => a.line - b.line || a.start - b.start,
      );
      for (const change of groups) {
        let before = '';
        let after = '';
        if (text) {
          const raw = text.slice(change.start, change.end);
          before = collapse(raw);
          const inside = edits.filter((edit) => edit.start >= change.start && edit.end <= change.end);
          let rendered = raw;
          for (const edit of [...inside].sort((a, b) => b.start - a.start)) {
            const start = edit.start - change.start;
            const end = edit.end - change.start;
            rendered = rendered.slice(0, start) + edit.newText + rendered.slice(end);
          }
          after = collapse(rendered);
        }
        rows.push({
          kind: 'binding',
          bindingKind: change.kind,
          line: change.line,
          status: before !== '' && before === after ? 'unchanged' : 'changed',
          before,
          after,
          detail: '',
        });
      }
      result.rows = rows;
      result.changed = rows.filter((row) => row.status === 'changed').length;
      result.localName = result._preserveLocal || null;
      result.paired = Boolean(result.paired) || rows.length > 0;
    }
  };
  finalize();

  return { byFile, related, transitions: transitionsByFile };
}

/**
 * Is this a usable parsed module syntax object?
 * @param {any} value
 */
export function isModuleSyntax(value) {
  return Boolean(value && Array.isArray(value.references) && Array.isArray(value.localExports));
}

export { defaultBindingLocal };
