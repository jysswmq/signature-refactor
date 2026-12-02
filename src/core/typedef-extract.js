/**
 * Safe extraction of a nested parameter declarator into a top-level typedef.
 *
 * The function is intentionally source-token based: the typedef keeps the
 * original declarator (including inner comments) and only swaps the outer
 * parameter name for the alias. The parameter itself is then replaced by
 * `<Alias> <name>`. Both edits are returned in original-document coordinates.
 */

import { KIND } from './lex.js';
import { isValidIdentifier } from './lang.js';
import { applyEdits, assertDisjoint, lineAt, lineStarts, isWordChar } from './text.js';
import { verifyRendered } from './plan.js';
import { t as m } from '../i18n.js';

/** @typedef {{start:number,end:number,newText:string}} Edit */

function failure(code, message) {
  return {
    ok: false,
    edits: [],
    errors: [{ code, message }],
    stats: { changed: false, editCount: 0, insertedTypedef: false },
  };
}

function invalidParam(analysis, paramIndex) {
  if (
    !analysis ||
    !analysis.model ||
    !Array.isArray(analysis.model.params) ||
    !analysis.text ||
    !analysis.mask ||
    !analysis.info
  ) {
    return failure('context', m('core.extract.context'));
  }
  if (analysis.info.family !== 'cpp' || analysis.model.style !== 'cpp') {
    return failure('language', m('core.extract.language'));
  }
  if (!Number.isInteger(paramIndex) || paramIndex < 0 || paramIndex >= analysis.model.params.length) {
    return failure('param', m('core.extract.param'));
  }
  const param = analysis.model.params[paramIndex];
  if (!param || param.typeSynthetic !== true || !param.typeNode) {
    return failure('notNested', m('core.extract.notNested'));
  }
  if (!param.name || !Number.isInteger(param.nameStart) || !Number.isInteger(param.nameEnd)) {
    return failure('unnamed', m('core.extract.unnamed'));
  }
  const { text } = analysis;
  if (
    param.nameStart < 0 ||
    param.nameEnd <= param.nameStart ||
    text.slice(param.nameStart, param.nameEnd) !== param.name
  ) {
    return failure('span', m('core.extract.span'));
  }
  if (
    !Number.isInteger(param.declaratorStart) ||
    !Number.isInteger(param.declaratorEnd) ||
    param.declaratorStart < 0 ||
    param.declaratorEnd <= param.declaratorStart ||
    param.declaratorStart > param.nameStart ||
    param.declaratorEnd < param.nameEnd
  ) {
    return failure('span', m('core.extract.span'));
  }
  if (param.variadic) return failure('notNested', m('core.extract.notNested'));

  const depth = braceDepthAt(text, analysis.mask, analysis.model.headStart);
  if (depth !== 0) return failure('notTopLevel', m('core.extract.notTopLevel'));
  if (hasCodeWord(text, analysis.mask, analysis.model.headStart, analysis.model.nameStart, 'template')) {
    return failure('template', m('core.extract.template'));
  }
  return { ok: true, param };
}

/**
 * Is the parameter structurally extractable, including dependency order?
 * @param {Object} analysis
 * @param {number} paramIndex
 * @param {{placement?:'top'|'declaration'}} [options]
 */
export function canExtractTypedef(analysis, paramIndex, options = {}) {
  const inspected = inspect(analysis, paramIndex, options);
  return inspected.ok;
}

/**
 * Default alias name:
 * - exactly one current-file typedef referenced by the type: `<Alias>Type`;
 * - otherwise PascalCase(parameter name) + `Type`;
 * - `2`, `3`, ... when the result is already used.
 */
export function suggestTypedefName(analysis, paramIndex) {
  const inspected = inspect(analysis, paramIndex);
  if (!inspected.ok) return '';
  const { info, typedefs, param } = inspected;
  const aliases = referencedAliases(param.typeNode, typedefs);
  let base = '';
  if (aliases.length === 1) base = `${aliases[0]}Type`;
  else base = `${pascalCase(param.name)}Type`;
  if (!isValidIdentifier(base, info)) base = 'ExtractedType';

  let candidate = base;
  for (let suffix = 2; nameTaken(analysis, candidate); suffix += 1) {
    candidate = `${base}${suffix}`;
  }
  return candidate;
}

/**
 * Build the two atomic edits that extract one nested parameter into a typedef.
 *
 * @param {Object} analysis result of `analyzeText` / `analyzeAt`
 * @param {number} paramIndex
 * @param {string} [newName] user name; omitted/empty uses the suggestion
 * @param {{placement?:'top'|'declaration'}} [options]
 * @returns {Object}
 */
export function extractTypedef(analysis, paramIndex, newName, options = {}) {
  const inspected = inspect(analysis, paramIndex, options);
  if (!inspected.ok) return inspected.error;

  const { text, mask, model, info, typedefs, param, insertion } = inspected;
  let name = typeof newName === 'string' ? newName.trim() : '';
  if (name === '') name = suggestTypedefName(analysis, paramIndex);
  if (!name || !isValidIdentifier(name, info)) {
    return failure('invalidName', m('core.extract.invalidName', { name }));
  }
  if (nameTaken(analysis, name)) {
    return failure('nameTaken', m('core.extract.nameTaken', { name }));
  }

  const typedefText = buildTypedefText(text, mask, param, name);
  if (!typedefText) return failure('span', m('core.extract.span'));

  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const starts = lineStarts(text);
  const anchorLine = lineAt(starts, insertion.offset);
  const previousIsBlank =
    anchorLine === 0 || text.slice(starts[anchorLine - 1], starts[anchorLine] - 1).trim() === '';
  const prefix = previousIsBlank ? '' : eol;
  const insertText = `${prefix}${typedefText}${eol}${eol}`;
  const typedefStart = insertion.offset + prefix.length;

  const edits = [
    { start: insertion.offset, end: insertion.offset, newText: insertText },
    {
      start: param.declaratorStart,
      end: param.declaratorEnd,
      newText: `${name} ${param.name}`,
    },
  ];
  try {
    assertDisjoint(edits);
  } catch {
    return failure('overlap', m('core.extract.overlap'));
  }

  const newText = applyEdits(text, edits);
  const edited = {
    name: model.name,
    returnType: model.returnType.text,
    params: model.params.map((p, index) => ({
      id: index,
      name: p.name,
      type: index === paramIndex ? name : p.type,
    })),
  };

  const verdict = verifyRendered({
    originalText: text,
    newText,
    edits,
    model,
    edited,
    info,
    langId: analysis.langId,
    mask,
    extraction: { name, paramIndex, typedefStart },
  });
  if (!verdict.ok) {
    const reason = verdict.reason || 'unknown';
    return failure(
      'verify',
      m('core.extract.verifyFailed', {
        reason: m(`core.plan.verify.${reason}`),
      }),
    );
  }

  return {
    ok: true,
    edits,
    typedefName: name,
    typedefText,
    insertPos: insertion.offset,
    typedefStart,
    newText,
    stats: {
      changed: true,
      editCount: edits.length,
      insertedTypedef: true,
      paramIndex,
      typedefName: name,
    },
    errors: [],
    warnings: [],
  };
}

/* ------------------------------------------------------------------ */
/* validation + placement                                              */
/* ------------------------------------------------------------------ */

function inspect(analysis, paramIndex, options = {}) {
  const basic = invalidParam(analysis, paramIndex);
  if (!basic.ok) return { ok: false, error: basic };

  const { text, mask, model } = analysis;
  const { param } = basic;
  const typedefs = analysis.typedefs instanceof Map ? analysis.typedefs : new Map();
  const starts = lineStarts(text);
  const baseAnchor = declarationAnchor(text, mask, starts, model);
  const nameLineStart = starts[lineAt(starts, model.nameStart)];

  const aliases = referencedAliases(param.typeNode, typedefs);
  const dependencies = [...new Set(aliases)]
    .map((name) => typedefs.get(name))
    .filter(Boolean);
  for (const dependency of dependencies) {
    // A local typedef first used before its declaration would produce invalid
    // source even if the parser can still read a type tree.
    if (dependency.end > nameLineStart) {
      return { ok: false, error: failure('dependency', m('core.extract.dependency')) };
    }
  }

  const placement = options && options.placement === 'top' ? 'top' : 'declaration';
  const insertion =
    placement === 'top'
      ? findTopInsertion(text, mask, starts, model, typedefs, dependencies)
      : findInsertion(text, mask, starts, baseAnchor, nameLineStart, dependencies);
  if (!insertion) {
    return { ok: false, error: failure('insertion', m('core.extract.insertion')) };
  }

  return { ok: true, text, mask, model, info: analysis.info, typedefs, param, insertion };
}

/**
 * Start of the declaration proper: after the last top-level preprocessor
 * directive (so includes stay above the new typedef) while comments directly
 * above the function remain attached to it.
 */
function declarationAnchor(text, mask, starts, model) {
  const headLine = lineAt(starts, model.headStart);
  const nameLine = lineAt(starts, model.nameStart);
  let lastDirective = -1;

  for (let line = headLine; line <= nameLine; line += 1) {
    const start = starts[line];
    const end = line + 1 < starts.length ? starts[line + 1] - 1 : text.length;
    const source = text.slice(start, end);
    const trimmed = source.trimStart();
    if (!trimmed) continue;
    const lead = source.length - trimmed.length;
    if (trimmed[0] !== '#') continue;
    if (mask[start + lead] !== KIND.DIRECTIVE) continue;
    if (braceDepthAt(text, mask, start) !== 0) continue;
    lastDirective = line;
  }

  if (lastDirective >= 0) {
    const after = nextNonBlankLineStart(text, starts, lastDirective);
    if (after < text.length) return after;
  }
  return starts[headLine];
}

/** Prefer the safe declaration area, then immediately after dependencies. */
function findInsertion(text, mask, starts, baseAnchor, nameLineStart, dependencies) {
  let afterDependencies = -1;
  if (dependencies.length > 0) {
    const lastEnd = Math.max(...dependencies.map((entry) => entry.end));
    const line = lineAt(starts, lastEnd);
    afterDependencies = nextNonBlankLineStart(text, starts, line);
  }

  let offset = afterDependencies > baseAnchor ? afterDependencies : baseAnchor;
  if (offset < 0 || offset > nameLineStart) offset = baseAnchor;
  if (offset < 0 || offset >= text.length) return null;
  if (braceDepthAt(text, mask, offset) !== 0) {
    offset = baseAnchor;
  }
  if (braceDepthAt(text, mask, offset) !== 0) return null;
  return { offset };
}

/**
 * File-top placement: after leading directives, after the leading typedef
 * block, and never before a typedef referenced by the extracted type.
 */
function findTopInsertion(text, mask, starts, model, typedefs, dependencies) {
  let offset = topHeaderAnchor(text, mask, starts);
  const nameLineStart = starts[lineAt(starts, model.nameStart)];
  const ordered = [...typedefs.values()].sort((a, b) => a.start - b.start);

  for (const entry of ordered) {
    if (entry.start < offset) continue;
    if (entry.start >= nameLineStart) break;
    // A struct/function before the typedef means the "leading typedef block"
    // has already ended; do not jump over unrelated declarations.
    if (hasCodeBetween(text, mask, offset, entry.start)) break;
    offset = nextNonBlankLineStart(text, starts, lineAt(starts, entry.end));
  }

  if (dependencies.length > 0) {
    const lastEnd = Math.max(...dependencies.map((entry) => entry.end));
    const after = nextNonBlankLineStart(text, starts, lineAt(starts, lastEnd));
    if (after > offset) offset = after;
  }

  if (offset > nameLineStart) offset = nameLineStart;
  if (offset < 0 || offset > text.length) return null;
  if (braceDepthAt(text, mask, offset) !== 0) return null;
  return { offset };
}

/** First line after the leading directive block, or the first code line. */
function topHeaderAnchor(text, mask, starts) {
  let lastDirective = -1;
  let firstCode = -1;

  for (let line = 0; line < starts.length; line += 1) {
    const start = starts[line];
    const end = line + 1 < starts.length ? starts[line + 1] - 1 : text.length;
    let hasCode = false;
    for (let i = start; i < end; i += 1) {
      if (mask[i] !== KIND.CODE || /\s/.test(text[i])) continue;
      hasCode = true;
      break;
    }
    if (hasCode) {
      firstCode = start;
      break;
    }
    const source = text.slice(start, end);
    const trimmed = source.trimStart();
    if (!trimmed || trimmed[0] !== '#') continue;
    if (mask[start + (source.length - trimmed.length)] === KIND.DIRECTIVE) {
      lastDirective = line;
    }
  }

  if (lastDirective >= 0) return nextNonBlankLineStart(text, starts, lastDirective);
  if (firstCode >= 0) return firstCode;
  return text.length;
}

function hasCodeBetween(text, mask, start, end) {
  for (let i = start; i < end; i += 1) {
    if (mask[i] === KIND.CODE && !/\s/.test(text[i])) return true;
  }
  return false;
}

function nextNonBlankLineStart(text, starts, line) {
  for (let i = line + 1; i < starts.length; i += 1) {
    const start = starts[i];
    const end = i + 1 < starts.length ? starts[i + 1] - 1 : text.length;
    if (text.slice(start, end).trim() !== '') return start;
  }
  return text.length;
}

function braceDepthAt(text, mask, offset) {
  let depth = 0;
  for (let i = 0; i < offset && i < text.length; i += 1) {
    if (mask[i] !== KIND.CODE) continue;
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}' && depth > 0) depth -= 1;
  }
  return depth;
}

function hasCodeWord(text, mask, start, end, word) {
  for (let i = start; i + word.length <= end; i += 1) {
    if (mask[i] !== KIND.CODE || !text.startsWith(word, i)) continue;
    if (isWordChar(text[i - 1] || '') || isWordChar(text[i + word.length] || '')) continue;
    return true;
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* typedef text + names                                                */
/* ------------------------------------------------------------------ */

function buildTypedefText(text, mask, param, name) {
  if (
    param.declaratorStart < 0 ||
    param.declaratorEnd > text.length ||
    param.nameStart < param.declaratorStart ||
    param.nameEnd > param.declaratorEnd
  ) {
    return '';
  }
  const slice = text.slice(param.declaratorStart, param.declaratorEnd);
  const from = param.nameStart - param.declaratorStart;
  const to = param.nameEnd - param.declaratorStart;
  const named = slice.slice(0, from) + name + slice.slice(to);
  const hasComments = rangeHasKind(mask, param.declaratorStart, param.declaratorEnd, KIND.COMMENT);
  const hasStrings = rangeHasKind(mask, param.declaratorStart, param.declaratorEnd, KIND.STRING);
  const declarator = hasComments || hasStrings ? named : named.replace(/\s+/g, ' ').trim();
  return `typedef ${declarator};`;
}

function rangeHasKind(mask, start, end, kind) {
  for (let i = start; i < end; i += 1) {
    if (mask[i] === kind) return true;
  }
  return false;
}

/** Unique current-file typedef names referenced by a type tree. */
function referencedAliases(node, typedefs, out = [], seen = new Set()) {
  if (!node || seen.has(node)) return out;
  seen.add(node);
  switch (node.kind) {
    case 'base':
    case 'named':
    case 'alias': {
      const name = typeof node.text === 'string' ? node.text.trim() : '';
      if (name && typedefs.has(name) && !out.includes(name)) out.push(name);
      if (node.kind === 'alias') referencedAliases(node.to, typedefs, out, seen);
      return out;
    }
    case 'pointer':
      return referencedAliases(node.to, typedefs, out, seen);
    case 'array':
      return referencedAliases(node.of, typedefs, out, seen);
    case 'function':
      referencedAliases(node.returns, typedefs, out, seen);
      for (const param of node.params || []) {
        referencedAliases(param.typeNode || null, typedefs, out, seen);
      }
      return out;
    default:
      return out;
  }
}

function nameTaken(analysis, name) {
  for (const existing of analysis.typedefs?.values() || []) {
    if (existing.name === name) return true;
  }
  const pattern = new RegExp(`\\b${escapeRegExp(name)}\\b`, 'g');
  let match;
  while ((match = pattern.exec(analysis.text)) !== null) {
    if (analysis.mask[match.index] === KIND.CODE) return true;
  }
  return false;
}

function pascalCase(value) {
  const parts = String(value)
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
  const text = parts.map((part) => part[0].toUpperCase() + part.slice(1)).join('');
  return text || 'Extracted';
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
