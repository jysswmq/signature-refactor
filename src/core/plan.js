/**
 * Edit planner.
 *
 * Turns a *desired* signature (name / return type / ordered parameter list) into
 * a set of non-overlapping text edits on the original document. The hard part is
 * that the same document region can be affected several times at once:
 *
 *   - the parameter list is rebuilt when parameters are reordered,
 *   - a nested call like `f(f(1, 2), 3)` must be rewritten inside-out,
 *   - parameter renames and type changes live *inside* both of the above.
 *
 * To stay correct, edits are expressed as a tree: `atom` nodes (small
 * replacements) and `list` nodes (a rebuilt comma separated list with a
 * permutation). Rendering the tree yields one flat edit per top-level node, so
 * the result is guaranteed to be disjoint and can be applied in a single
 * `WorkspaceEdit` / single undo step.
 */

import { validateTypeText, isValidIdentifier } from './lang.js';
import { KIND } from './lex.js';
import { spellType } from './ctype.js';
import { t as m } from '../i18n.js';
import { assertDisjoint, lineStarts, lineTextAt, splitTopLevel, trimRange } from './text.js';

const IDENTITY = (order) => order.every((value, index) => value === index);

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Is the last parameter a variadic pack? */
export function isVariadic(model) {
  const last = model.params[model.params.length - 1];
  if (!last) return false;
  return last.variadic || last.type === '...' || /\.\.\.\s*$/.test(last.type);
}

/* ------------------------------------------------------------------ */
/* list nodes                                                          */
/* ------------------------------------------------------------------ */

/**
 * Build the entries of a comma separated list (parameter list or argument list).
 * `leads`/`trails` keep the whitespace of each *position*, so a reordered
 * multi-line list keeps its indentation exactly.
 */
function makeListRegion(text, open, close, chunks, order) {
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
  if (items.length === 0 || items.length !== order.length) return null;
  if (IDENTITY(order)) return null;
  return { kind: 'list', start: open + 1, end: close, items, leads, trails, order };
}

/* ------------------------------------------------------------------ */
/* rendering                                                           */
/* ------------------------------------------------------------------ */

/**
 * @param {string} text
 * @param {{kind:string,start:number,end:number,newText?:string,items?:any[],order?:number[]}[]} nodes
 */
function renderTree(text, nodes) {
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
    stack.push(node);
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

  const renderNode = (node) => {
    if (node.kind === 'atom') return node.newText;
    const parts = [];
    for (let position = 0; position < node.items.length; position++) {
      const item = node.items[node.order[position]];
      const inner = (node.children || []).filter(
        (child) => child.start >= item.start && child.end <= item.end,
      );
      parts.push(
        (position > 0 ? ',' : '') +
          node.leads[position] +
          renderSpan(item.start, item.end, inner) +
          node.trails[position],
      );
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

/* ------------------------------------------------------------------ */
/* call-site argument mapping                                          */
/* ------------------------------------------------------------------ */

/**
 * How would this call's arguments have to move?
 * @returns {{kind:'none'}|{kind:'skip',reason:string,detail:string}|{kind:'reorder',order:number[]}}
 */
export function mapCallArguments(model, site, permutation) {
  const paramCount = model.params.length;
  const argCount = site.args.length;
  const variadic = isVariadic(model);
  const fixedCount = variadic ? paramCount - 1 : paramCount;

  if (paramCount === 0) {
    return argCount === 0
      ? { kind: 'none' }
      : { kind: 'skip', reason: 'no-params', detail: m('core.call.noParams') };
  }
  if (!variadic && argCount > paramCount) {
    return {
      kind: 'skip',
      reason: 'arg-count',
      detail: m('core.call.tooManyArgs', { argCount, paramCount }),
    };
  }
  if (variadic && argCount < fixedCount) {
    return {
      kind: 'skip',
      reason: 'arg-count',
      detail: m('core.call.tooFewArgs', { argCount, fixedCount }),
    };
  }

  const provided = Math.min(argCount, paramCount);
  /** @type {number[]} */
  const order = [];
  for (let position = 0; position < provided; position++) {
    const source = permutation[position];
    if (source >= provided) {
      return {
        kind: 'skip',
        reason: 'partial-args',
        detail: m('core.call.partialArgs', { provided }),
      };
    }
    order.push(source);
  }
  for (let position = provided; position < argCount; position++) order.push(position);

  return IDENTITY(order) ? { kind: 'none' } : { kind: 'reorder', order };
}

/* ------------------------------------------------------------------ */
/* main planner                                                        */
/* ------------------------------------------------------------------ */

/**
 * @param {Object} input
 * @param {string} input.text
 * @param {Uint8Array} input.mask
 * @param {import('./lang.js').langInfo extends never ? never : any} input.info
 * @param {import('./signature.js').FunctionModel} input.model
 * @param {{name:string, returnType:string, params:{id:number,name:string,type:string}[]}} input.edited
 * @param {import('./callsites.js').CallSite[]} input.sites
 * @param {{applyRecursivelyToCalls?:boolean, maxImpactItems?:number}} [input.options]
 */
export function buildPlan(input) {
  const { text, mask, info, model, edited, sites } = input;
  const options = input.options || {};

  /** @type {{message:string, field?:string}[]} */
  const errors = [];
  /** @type {{message:string}[]} */
  const warnings = [];

  const originalParams = model.params;
  const paramCount = originalParams.length;

  /* ----- validate the requested shape ---------------------------- */

  if (model.syntax === 'constructor' && edited.name !== model.name) {
    errors.push({ message: m('core.plan.constructorRename'), field: 'name' });
  }

  if (!isValidIdentifier(edited.name, info)) {
    errors.push({
      message: m('core.plan.invalidName', {
        name: edited.name,
        lang: info.label,
        reserved: info.reserved.has(edited.name) ? m('core.plan.reservedSuffix') : '',
      }),
      field: 'name',
    });
  }

  if (model.syntax !== 'constructor' && edited.returnType.trim() === '' && model.returnType.text.trim() !== '') {
    errors.push({ message: m('core.plan.returnTypeEmpty'), field: 'returnType' });
  }
  if (edited.returnType.trim() !== '' && edited.returnType.trim() !== model.returnType.text.trim()) {
    const typeError = validateTypeText(edited.returnType);
    if (typeError) errors.push({ message: m('core.plan.returnTypePrefix', { message: typeError }), field: 'returnType' });
  }

  const seenIds = new Set();
  const permutation = [];
  for (const param of edited.params) {
    const id = param.id;
    if (!Number.isInteger(id) || id < 0 || id >= paramCount || seenIds.has(id)) {
      errors.push({ message: m('core.plan.inconsistentParams') });
      return { ok: false, errors, warnings, edits: [], previews: [], stats: emptyStats() };
    }
    seenIds.add(id);
    permutation.push(id);
  }
  if (permutation.length !== paramCount) {
    errors.push({ message: m('core.plan.paramCountMismatch') });
    return { ok: false, errors, warnings, edits: [], previews: [], stats: emptyStats() };
  }

  // A declaration whose return type is a function pointer cannot be rendered
  // from flat text fields; the panel shows it in read-only structure mode.
  if (model.structureOnly) {
    const requestedChange =
      edited.name !== model.name ||
      edited.returnType.trim() !== model.returnType.text.trim() ||
      !IDENTITY(permutation) ||
      edited.params.some((param) => {
        const original = originalParams[param.id];
        return (
          param.name.trim() !== original.name.trim() ||
          param.type.trim() !== original.type.trim()
        );
      });
    if (requestedChange) {
      errors.push({ message: m('core.plan.structuredReadOnly') });
      return { ok: false, errors, warnings, edits: [], previews: [], stats: emptyStats() };
    }
  }

  /** final names, used for duplicate detection */
  const finalNames = new Map();
  for (const param of edited.params) {
    const original = originalParams[param.id];
    const name = param.name.trim();
    const type = param.type.trim();
    if (name !== '' && !isValidIdentifier(name, info)) {
      errors.push({
        message: m('core.plan.invalidParamName', {
          name,
          lang: info.label,
          reserved: info.reserved.has(name) ? m('core.plan.reservedSuffix') : '',
        }),
      });
    }
    if (name !== '' && name === edited.name) {
      errors.push({ message: m('core.plan.paramSameAsFunction', { name }) });
    }
    if (name !== '' && finalNames.has(name)) {
      errors.push({ message: m('core.plan.duplicateParam', { name }) });
    }
    finalNames.set(name, true);

    if (type !== original.type.trim() && original.typeSynthetic) {
      errors.push({
        message: m('core.plan.nestedTypeEdit', { param: original.name || original.index + 1 }),
      });
    } else if (type !== original.type.trim()) {
      if (type === '' && original.type.trim() !== '') {
        errors.push({
          message: m('core.plan.paramTypeEmpty', { param: original.name || original.index + 1 }),
        });
      } else if (type !== '') {
        const typeError = validateTypeText(type);
        if (typeError) {
          errors.push({
            message: m('core.plan.paramTypeError', {
              param: name || original.name || original.index + 1,
              message: typeError,
            }),
          });
        }
      }
    }
  }

  const variadicParam = originalParams.findIndex((param) => param.variadic || param.type === '...');
  if (variadicParam >= 0 && permutation[permutation.length - 1] !== variadicParam) {
    errors.push({ message: m('core.plan.variadicLast') });
  }

  const stats = emptyStats();
  stats.paramOrderChanged = !IDENTITY(permutation);
  stats.nameChanged = edited.name !== model.name;
  stats.returnTypeChanged = edited.returnType.trim() !== model.returnType.text.trim();

  /** @type {any[]} */
  const nodes = [];
  const atomKeys = new Set();
  const addAtom = (start, end, newText) => {
    const key = `${start}:${end}`;
    if (atomKeys.has(key)) return;
    atomKeys.add(key);
    nodes.push({ kind: 'atom', start, end, newText });
  };

  /* ----- function name ------------------------------------------- */

  if (stats.nameChanged) {
    const pattern = new RegExp(`\\b${escapeRegExp(model.name)}\\b`, 'g');
    let match;
    while ((match = pattern.exec(text)) !== null) {
      if (mask[match.index] !== KIND.CODE) continue;
      addAtom(match.index, match.index + model.name.length, edited.name);
    }
  }

  /* ----- parameter renames --------------------------------------- */

  const scanStart = Math.min(model.headStart, model.nameStart);
  const scanEnd = model.bodyEnd > 0 ? model.bodyEnd : model.headEnd;

  for (const param of edited.params) {
    const original = originalParams[param.id];
    const oldName = original.name;
    const newName = param.name.trim();
    if (oldName === newName || oldName === '') {
      if (newName !== '' && oldName === '') {
        // give a previously unnamed parameter a name
        const needsSpace = original.nameInsertPos > 0 && !/\s/.test(text[original.nameInsertPos - 1]);
        addAtom(original.nameInsertPos, original.nameInsertPos, `${needsSpace ? ' ' : ''}${newName}`);
        stats.renamedParams++;
      }
      continue;
    }
    if (newName === '') continue; // clearing a name is ignored on purpose

    const pattern = new RegExp(`\\b${escapeRegExp(oldName)}\\b`, 'g');
    pattern.lastIndex = scanStart;
    let match;
    let did = 0;
    while ((match = pattern.exec(text)) !== null && match.index < scanEnd) {
      if (mask[match.index] !== KIND.CODE) continue;
      if (match.index >= model.nameStart && match.index < model.nameEnd) continue;
      const before = text[match.index - 1];
      const before2 = text[match.index - 2];
      if (before === '.' || before === ':') continue; // member access / qualification
      if (before === '>' && before2 === '-') continue; // ->
      addAtom(match.index, match.index + oldName.length, newName);
      did++;
    }
    if (did > 0) stats.renamedParams++;
  }

  /* ----- parameter types ----------------------------------------- */

  for (const param of edited.params) {
    const original = originalParams[param.id];
    const newType = param.type.trim();
    if (newType === original.type.trim()) continue;
    if (newType === '') continue; // removing a type is not supported
    if (original.type !== '') {
      addAtom(original.typeStart, original.typeEnd, newType);
    } else if (model.style === 'ts' && original.nameStart >= 0) {
      // JS parameter without an annotation: add `: T` after the name
      addAtom(original.nameEnd, original.nameEnd, `: ${newType}`);
    } else {
      addAtom(original.nameInsertPos, original.nameInsertPos, `${newType} `);
    }
    stats.retypedParams++;
  }

  /* ----- return type --------------------------------------------- */

  if (stats.returnTypeChanged) {
    const newReturnType = edited.returnType.trim();
    if (model.returnType.text !== '') {
      addAtom(model.returnType.start, model.returnType.end, newReturnType);
    } else if (model.syntax !== 'constructor' && model.style === 'ts') {
      addAtom(model.returnType.start, model.returnType.start, `: ${newReturnType}`);
    } else if (model.syntax !== 'constructor') {
      addAtom(model.nameStart, model.nameStart, `${newReturnType} `);
    }
  }

  /* ----- parameter list reorder ---------------------------------- */

  if (stats.paramOrderChanged && model.paramListOpen >= 0) {
    const region = makeListRegion(
      text,
      model.paramListOpen,
      model.paramListClose,
      splitTopLevel(text, model.paramListOpen + 1, model.paramListClose, mask, {
        angles: model.style === 'cpp',
      }),
      permutation,
    );
    if (region) nodes.push(region);
    else warnings.push({ message: m('core.plan.reorderUnsafe') });
  }

  /* ----- call sites ---------------------------------------------- */

  const applyToCalls = options.applyRecursivelyToCalls !== false;
  const starts = lineStarts(text);
  const previews = [];
  stats.totalCalls = sites.length;

  for (const site of sites) {
    const mapped = mapCallArguments(model, site, permutation);
    const line = lineTextAt(text, starts, site.nameStart);
    const before = collapse(text.slice(site.nameStart, site.closeParen + 1));

    if (mapped.kind === 'skip') {
      stats.skippedCalls++;
      previews.push({
        line: line.line + 1,
        status: 'skipped',
        before,
        after: before,
        detail: mapped.detail,
        code: mapped.reason,
      });
      continue;
    }
    if (mapped.kind === 'none') {
      previews.push({ line: line.line + 1, status: 'unchanged', before, after: before, detail: '', code: 'none' });
      continue;
    }

    const region = makeListRegion(text, site.openParen, site.closeParen, site.chunks, mapped.order);
    if (region && applyToCalls) {
      nodes.push(region);
      stats.reorderedCalls++;
    } else if (region) {
      stats.skippedCalls++;
      previews.push({
        line: line.line + 1,
        status: 'skipped',
        before,
        after: before,
        detail: m('core.plan.callsDisabled'),
        code: 'disabled',
      });
      continue;
    }
    previews.push({
      line: line.line + 1,
      status: region ? 'reordered' : 'unchanged',
      before,
      after: region
        ? collapse(`${edited.name}(${renderTree(text, [region]).edits[0].newText})`)
        : before,
      detail: '',
      code: region ? 'reorder' : 'none',
    });
  }

  if (stats.skippedCalls > 0) {
    warnings.push({
      message: m('core.plan.skippedCalls', { count: stats.skippedCalls }),
    });
  }

  if (errors.length > 0) {
    return { ok: false, errors, warnings, edits: [], previews, stats };
  }

  /* ----- render --------------------------------------------------- */

  let edits;
  let newText;
  try {
    const rendered = renderTree(text, nodes);
    edits = rendered.edits;
    newText = rendered.rendered;
    assertDisjoint(edits);
  } catch (error) {
    return {
      ok: false,
      errors: [{ message: m('core.plan.internalError', { message: error.message }) }],
      warnings,
      edits: [],
      previews,
      stats,
    };
  }

  stats.editCount = edits.length;
  stats.changed = edits.length > 0;

  return {
    ok: true,
    errors,
    warnings,
    edits,
    newText,
    previews,
    stats,
    signaturePreview: previewSignature(model, edited),
  };
}

function collapse(value) {
  return value.replace(/\s+/g, ' ').trim();
}

function emptyStats() {
  return {
    totalCalls: 0,
    reorderedCalls: 0,
    skippedCalls: 0,
    renamedParams: 0,
    retypedParams: 0,
    paramOrderChanged: false,
    nameChanged: false,
    returnTypeChanged: false,
    editCount: 0,
    changed: false,
  };
}

/** Human readable one-line signature, used in the panel subtitle and toasts. */
export function previewSignature(model, edited) {
  if (model.style === 'ts') {
    const params = edited.params.map((param) => {
      const name = param.name.trim();
      const type = param.type.trim();
      return type ? `${name}: ${type}` : name;
    });
    const returnType = edited.returnType.trim();
    return `${edited.name}(${params.join(', ')})${returnType ? `: ${returnType}` : ''}`;
  }

  if (model.structured) {
    // Spell the whole declaration from types so nested declarators such as
    // `int (*f(int (*cb)(int)))(int)` stay grammatical.
    const returnsNode =
      model.structured.returns && model.structured.returns.kind !== 'base'
        ? model.structured.returns
        : { kind: 'base', text: edited.returnType.trim() };
    const params = edited.params.map((param) => {
      const original = model.params[param.id];
      const name = param.name.trim();
      const type = param.type.trim();
      if (original && original.typeSynthetic && original.typeNode) {
        return { name, typeNode: original.typeNode, variadic: original.variadic };
      }
      return { name, typeNode: { kind: 'base', text: type }, variadic: original?.variadic };
    });
    return spellType({ kind: 'function', returns: returnsNode, params }, edited.name.trim());
  }

  const params = edited.params.map((param) => {
    const original = model.params[param.id];
    const name = param.name.trim();
    const type = param.type.trim();
    if (!name && !type) return original.text;
    if (!name) return type;
    return `${type} ${name}`.trim();
  });
  const returnType = edited.returnType.trim();
  return `${returnType ? `${returnType} ` : ''}${edited.name}(${params.join(', ')})`;
}
