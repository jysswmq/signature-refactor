/**
 * Main declaration planner: validates the requested signature and builds the
 * edit tree for the declaration, its same-file linked declarations, and every
 * call site.
 * Split out of plan.js.
 */

import {
  supportsParameterDefaults,
  validateExpressionText,
  validateTypeText,
  isValidIdentifier,
} from '../lang.js';
import { KIND } from '../lex.js';
import { t as m } from '../../i18n.js';
import {
  assertDisjoint,
  lineStarts,
  lineTextAt,
  splitParamListChunks,
} from '../text.js';
import {
  canAddParameter,
  collapse,
  describeEditable,
  escapeRegExp,
  isMonotonicOrder,
  paramChunkOptions,
} from './editable.js';
import {
  emptyListInsertionText,
  formatAddedParameter,
  makeListRegion,
  previewSiteText,
  renderTree,
} from './render.js';
import { mapCallArguments } from './callsites.js';
import {
  classifyPyChunks,
  findFStringCallMatch,
  findFStringCallWithIdentifier,
  findFStringInterpolationMatches,
  findUnclosedFStringInterpolation,
  keywordLabelAt,
  mapPyCallArguments,
  pyEffectiveChunks,
} from '../pyargs.js';
import { findDeclarations } from '../signature.js';
import {
  emptyStats,
  previewSignature,
  verifyRendered,
} from './verify.js';

/**
 * Are two declarations the same function signature (not overloads)?
 *
 * Parameter names and default arguments may differ between a prototype and a
 * definition, so they are deliberately ignored here. Parameter types, return
 * type, qualifiers and variadic shape must match; anything ambiguous stays
 * unsynchronized.
 *
 * @param {import('../signature.js').FunctionModel} a
 * @param {import('../signature.js').FunctionModel} b
 */
export function declarationsHaveSameSignature(a, b) {
  if (!a || !b || a === b) return false;
  if (a.name !== b.name) return false;
  if (a.syntax !== b.syntax || a.style !== b.style) return false;
  if (collapse(a.qualifier || '') !== collapse(b.qualifier || '')) return false;
  if (a.style === 'py' && String(a.scopeKey || '') !== String(b.scopeKey || '')) return false;
  const returnA = /** @type {any} */ (a.returnType || {});
  const returnB = /** @type {any} */ (b.returnType || {});
  if (Boolean(returnA.synthetic) !== Boolean(returnB.synthetic)) return false;
  if (collapse(returnA.text || '') !== collapse(returnB.text || '')) return false;
  if (!Array.isArray(a.params) || !Array.isArray(b.params)) return false;
  if (a.params.length !== b.params.length) return false;
  for (let index = 0; index < a.params.length; index++) {
    const left = a.params[index];
    const right = b.params[index];
    if (Boolean(left.variadic) !== Boolean(right.variadic)) return false;
    if (String(left.star || '') !== String(right.star || '')) return false;
    if (Boolean(left.optional) !== Boolean(right.optional)) return false;
    if (Boolean(left.typeSynthetic) !== Boolean(right.typeSynthetic)) return false;
    if ((left.mode === 'pattern') !== (right.mode === 'pattern')) return false;
    if (collapse(left.type || '') !== collapse(right.type || '')) return false;
  }
  return true;
}

/**
 * Split same-name declarations in one file into declarations that can be
 * synchronized with `model` and same-name overloads that must stay untouched.
 *
 * @param {import('../signature.js').FunctionModel} model
 * @param {import('../signature.js').FunctionModel[]} declarations
 */
export function findLinkedDeclarations(model, declarations) {
  /** @type {import('../signature.js').FunctionModel[]} */
  const linked = [];
  /** @type {import('../signature.js').FunctionModel[]} */
  const unsynced = [];
  if (!model || !Array.isArray(declarations)) return { linked, unsynced };
  for (const decl of declarations) {
    if (!decl || decl === model) continue;
    if (decl.nameStart === model.nameStart && decl.paramListClose === model.paramListClose) {
      continue;
    }
    if (decl.name !== model.name) continue;
    if (declarationsHaveSameSignature(model, decl)) linked.push(decl);
    else unsynced.push(decl);
  }
  const byStart = (left, right) => left.nameStart - right.nameStart;
  linked.sort(byStart);
  unsynced.sort(byStart);
  return { linked, unsynced };
}

/* ------------------------------------------------------------------ */
/* main planner                                                        */
/* ------------------------------------------------------------------ */

/**
 * @param {Object} input
 * @param {string} input.text
 * @param {Uint8Array} input.mask
 * @param {import('../lang.js').langInfo extends never ? never : any} input.info
 * @param {import('../signature.js').FunctionModel} input.model
 * @param {{name:string, returnType:string, params:{id:number,name:string,type:string,defaultValue?:string,callArg?:string}[], removed?:number[]}} input.edited
 *   Negative `id`s mark parameters appended to the fixed list; they may carry
 *   `defaultValue` (languages with default arguments) and `callArg` (the exact
 *   expression inserted at every call site; required without a default).
 * @param {import('../callsites.js').CallSite[]} input.sites
 * @param {import('../signature.js').FunctionModel[]} [input.declarations]
 *   all same-name declarations in the file; when omitted they are located from
 *   the text. Declarations with the same signature as the edited model are
 *   synchronized with it, while different-signature overloads stay untouched.
 * @param {string} [input.langId] language id used to re-parse the rendered text
 * @param {ReturnType<typeof describeEditable>} [input.editable]
 * @param {{applyRecursivelyToCalls?:boolean, excludedCallSites?:number[], renameOccurrences?:boolean}} [input.options]
 */
export function buildPlan(input) {
  const { text, mask, info, model, edited, sites } = input;
  const options = input.options || {};
  const editable = input.editable || describeEditable(model, text, mask);

  /** @type {{message:string, field?:string}[]} */
  const errors = [];
  /** @type {{message:string}[]} */
  const warnings = [];

  const originalParams = model.params;
  const paramCount = originalParams.length;
  const isPython = info.style === 'py' || model.style === 'py';
  const starts = lineStarts(text);
  const declarations = Array.isArray(input.declarations)
    ? input.declarations
    : findDeclarations(text, mask, info, model.name);
  const { linked: linkedDeclarations, unsynced: unsyncedDeclarations } =
    findLinkedDeclarations(model, declarations);
  if (unsyncedDeclarations.length > 0) {
    warnings.push({
      message: m('core.plan.unsyncedDeclarations', { count: unsyncedDeclarations.length }),
    });
  }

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

  const removedParams = new Set();
  if (Array.isArray(edited.removed)) {
    for (const raw of edited.removed) {
      const id = Number(raw);
      if (!Number.isInteger(id) || id < 0 || id >= paramCount || removedParams.has(id)) {
        errors.push({ message: m('core.plan.inconsistentParams') });
        return { ok: false, errors, warnings, edits: [], previews: [], stats: emptyStats() };
      }
      removedParams.add(id);
    }
  }

  const seenIds = new Set();
  const permutation = [];
  /** @type {any[]} */
  const addedParams = [];
  const addedIds = new Set();
  let additionsOpen = false;
  let variadicSeen = false;
  for (const param of edited.params) {
    const id = param.id;
    if (!Number.isInteger(id)) {
      errors.push({ message: m('core.plan.inconsistentParams') });
      return { ok: false, errors, warnings, edits: [], previews: [], stats: emptyStats() };
    }
    if (id < 0) {
      additionsOpen = true;
      if (variadicSeen) {
        // A variadic parameter is always last; nothing may be appended after it.
        errors.push({ message: m('core.plan.addOrder'), field: 'params' });
      }
      if (addedIds.has(id)) {
        errors.push({ message: m('core.plan.inconsistentParams') });
        return { ok: false, errors, warnings, edits: [], previews: [], stats: emptyStats() };
      }
      addedIds.add(id);
      addedParams.push(param);
      continue;
    }
    if (id >= paramCount || seenIds.has(id) || removedParams.has(id)) {
      errors.push({ message: m('core.plan.inconsistentParams') });
      return { ok: false, errors, warnings, edits: [], previews: [], stats: emptyStats() };
    }
    const original = originalParams[id];
    const variadicTail =
      original.variadic || original.type === '...' || /\.\.\.\s*$/.test(original.type);
    if (additionsOpen) {
      // A new parameter is appended to the fixed list, i.e. before a trailing
      // variadic. That variadic is the only survivor allowed after one. Python
      // keeps its contiguous `*args` + `**kwargs` tail after additions; the
      // exact tail order is validated below.
      if (isPython) {
        if (!variadicTail) {
          errors.push({ message: m('core.plan.addOrder'), field: 'params' });
        }
      } else if (!variadicTail || param !== edited.params[edited.params.length - 1]) {
        errors.push({ message: m('core.plan.addOrder'), field: 'params' });
      }
    }
    if (variadicTail) variadicSeen = true;
    seenIds.add(id);
    permutation.push(id);
  }
  if (permutation.length + removedParams.size !== paramCount) {
    errors.push({ message: m('core.plan.paramCountMismatch') });
    return { ok: false, errors, warnings, edits: [], previews: [], stats: emptyStats() };
  }

  if (isPython) {
    // Pinned receiver: a leading `self` / `cls` must stay first and survive.
    const head = originalParams[0];
    if (
      head &&
      !head.variadic &&
      !head.star &&
      (head.name === 'self' || head.name === 'cls')
    ) {
      const receiverBad =
        removedParams.has(0) ||
        edited.params.length === 0 ||
        edited.params[0].id !== 0;
      if (receiverBad) {
        errors.push({
          message: m('core.plan.pyReceiverPinned', { name: head.name }),
          field: 'params',
        });
      }
    }
    // Pinned variadic tail: contiguous trailing `*args` / `**kwargs` chain.
    const tailStart = originalParams.findIndex(
      (param) => param.variadic || param.star === '*' || param.star === '**',
    );
    if (tailStart >= 0) {
      const tailIds = [];
      for (let index = tailStart; index < paramCount; index++) tailIds.push(index);
      let tailBad = tailIds.some((id) => removedParams.has(id));
      if (!tailBad) {
        const suffix = edited.params.slice(edited.params.length - tailIds.length);
        tailBad =
          suffix.length !== tailIds.length ||
          suffix.some((param, index) => param.id !== tailIds[index]);
      }
      if (tailBad) {
        errors.push({ message: m('core.plan.pyVariadicPinned'), field: 'params' });
      }
    }
  }

  // Only declarations whose *name token* cannot be located stay fully
  // read-only. A function-pointer return type is handled per field instead.
  const requestedChange =
    edited.name !== model.name ||
    edited.returnType.trim() !== model.returnType.text.trim() ||
    removedParams.size > 0 ||
    addedParams.length > 0 ||
    !isMonotonicOrder(permutation) ||
    edited.params.some((param) => {
      if (param.id < 0) return true;
      const original = originalParams[param.id];
      return (
        param.name.trim() !== original.name.trim() ||
        param.type.trim() !== original.type.trim()
      );
    });
  if (editable.structureOnly && requestedChange) {
    errors.push({ message: m('core.plan.structuredReadOnly') });
    return { ok: false, errors, warnings, edits: [], previews: [], stats: emptyStats() };
  }

  /** final names, used for duplicate detection */
  const finalNames = new Map();
  for (const param of edited.params) {
    if (param.id < 0) continue;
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

  // Reordering must not move a required parameter behind a defaulted one:
  // C++ and TypeScript reject such a signature. The check only runs when the
  // order actually changed, so an already-unusual source file can still be
  // renamed or extended without unrelated errors. A trailing variadic pack is
  // exempt (defaults may precede `...` / `...rest`).
  if (!isMonotonicOrder(permutation) && supportsParameterDefaults(info)) {
    let defaulted = false;
    for (const id of permutation) {
      const original = originalParams[id];
      if (!original) continue;
      if (original.variadic || original.type === '...' || /\.\.\.\s*$/.test(original.type)) {
        continue;
      }
      const hasDefault =
        String(original.defaultValue || '').trim() !== '' || original.optional === true;
      if (hasDefault) {
        defaulted = true;
      } else if (defaulted) {
        errors.push({
          message: m('core.plan.defaultOrder', { name: original.name || original.index + 1 }),
          field: 'params',
        });
        break;
      }
    }
  }

  // Appended parameters never generate placeholder values: a parameter without
  // a default must bring its explicit call-site expression, and defaults must
  // stay trailing (they cannot be followed by a required parameter).
  let sawDefault = permutation.some((id) => {
    const original = originalParams[id];
    return String(original.defaultValue || '').trim() !== '' || original.optional === true;
  });
  for (const added of addedParams) {
    const name = String(added.name === undefined || added.name === null ? '' : added.name).trim();
    const type = String(added.type === undefined || added.type === null ? '' : added.type).trim();
    const defaultValue = String(
      added.defaultValue === undefined || added.defaultValue === null ? '' : added.defaultValue,
    ).trim();
    const callArg = String(
      added.callArg === undefined || added.callArg === null ? '' : added.callArg,
    ).trim();

    if (name === '') {
      errors.push({ message: m('core.plan.addNameEmpty'), field: 'params' });
    } else {
      if (!isValidIdentifier(name, info)) {
        errors.push({
          message: m('core.plan.invalidParamName', {
            name,
            lang: info.label,
            reserved: info.reserved.has(name) ? m('core.plan.reservedSuffix') : '',
          }),
          field: 'params',
        });
      }
      if (name === edited.name) {
        errors.push({ message: m('core.plan.paramSameAsFunction', { name }), field: 'params' });
      }
      if (finalNames.has(name)) {
        errors.push({ message: m('core.plan.duplicateParam', { name }), field: 'params' });
      }
    }
    finalNames.set(name, true);

    if (info.style === 'cpp' && type === '') {
      errors.push({ message: m('core.plan.addTypeEmpty', { param: name || '?' }), field: 'params' });
    }
    if (type !== '') {
      const typeError = validateTypeText(type);
      if (typeError) {
        errors.push({
          message: m('core.plan.paramTypeError', { param: name || '?', message: typeError }),
          field: 'params',
        });
      }
    }

    if (defaultValue !== '') {
      if (!supportsParameterDefaults(info)) {
        errors.push({
          message: m('core.plan.addDefaultUnsupported', { lang: info.label }),
          field: 'params',
        });
      } else {
        const exprError = validateExpressionText(defaultValue);
        if (exprError) {
          errors.push({ message: m('core.plan.addDefaultError', { message: exprError }), field: 'params' });
        }
      }
      sawDefault = true;
    } else if (sawDefault) {
      errors.push({ message: m('core.plan.addDefaultOrder', { name: name || '?' }), field: 'params' });
    }

    if (callArg !== '') {
      const exprError = validateExpressionText(callArg);
      if (exprError) {
        errors.push({
          message: m('core.plan.addCallArgError', { param: name || '?', message: exprError }),
          field: 'params',
        });
      }
    } else if (defaultValue === '') {
      errors.push({ message: m('core.plan.addCallArgRequired', { name: name || '?' }), field: 'params' });
    }
  }

  // A prototype and definition may place default arguments differently (C++
  // allows each parameter to have a default in only one declaration), so check
  // the final order of every linked declaration as well. New parameters are
  // inserted without a default into linked declarations.
  if (
    linkedDeclarations.length > 0 &&
    supportsParameterDefaults(info) &&
    (!isMonotonicOrder(permutation) || addedParams.length > 0)
  ) {
    for (const decl of linkedDeclarations) {
      let defaulted = false;
      /** @type {string|number} */
      let violation = '';
      for (const param of edited.params) {
        if (param.id < 0) {
          if (defaulted) {
            const addedName = String(param.name === undefined || param.name === null ? '' : param.name).trim();
            violation = addedName || '?';
            break;
          }
          continue;
        }
        const original = decl.params[param.id];
        if (!original) continue;
        if (original.variadic || original.type === '...' || /\.\.\.\s*$/.test(original.type)) {
          continue;
        }
        const hasDefault =
          String(original.defaultValue || '').trim() !== '' || original.optional === true;
        if (hasDefault) {
          defaulted = true;
        } else if (defaulted) {
          violation = original.name || original.index + 1;
          break;
        }
      }
      if (violation) {
        const line = lineTextAt(text, starts, decl.nameStart).line + 1;
        errors.push({
          message: m('core.plan.linkedDefaultOrder', { name: violation, line }),
          field: 'params',
        });
      }
    }
  }

  if (!isPython) {
    const variadicParam = originalParams.findIndex(
      (param) => param.variadic || param.type === '...',
    );
    if (
      variadicParam >= 0 &&
      !removedParams.has(variadicParam) &&
      permutation[permutation.length - 1] !== variadicParam
    ) {
      errors.push({ message: m('core.plan.variadicLast') });
    }
  }

  const stats = emptyStats();
  const orderChanged = !isMonotonicOrder(permutation);
  const listRebuilt = orderChanged || removedParams.size > 0 || addedParams.length > 0;
  stats.paramOrderChanged = orderChanged;
  stats.paramsRemoved = removedParams.size;
  stats.paramsAdded = addedParams.length;
  stats.nameChanged = edited.name !== model.name;
  stats.returnTypeChanged = edited.returnType.trim() !== model.returnType.text.trim();

  // Call sites the user explicitly unchecked. Ids are the stable `site.index`
  // values from `findCallSites`. An excluded site is left completely untouched:
  // both its argument order and its function-name token stay as written.
  const excludedCallSites = new Set();
  if (Array.isArray(options.excludedCallSites)) {
    for (const raw of options.excludedCallSites) {
      const id = Number(raw);
      if (Number.isInteger(id) && id >= 0 && id < sites.length) excludedCallSites.add(id);
    }
  }
  const excludedCallNameStarts = new Set();
  for (const site of sites) {
    if (excludedCallSites.has(site.index)) excludedCallNameStarts.add(site.nameStart);
  }

  /* ----- per-field safety ---------------------------------------- */

  if (stats.nameChanged && !editable.name) {
    errors.push({ message: m('core.plan.nameUnsafe'), field: 'name' });
  }
  if (stats.returnTypeChanged && !editable.returnType) {
    errors.push({ message: m('core.plan.returnTypeUnsafe'), field: 'returnType' });
  }
  for (const param of edited.params) {
    if (param.id < 0) continue;
    const original = originalParams[param.id];
    const nameUnsafe =
      param.name.trim() !== original.name.trim() && !editable.paramNames[param.id];
    const typeUnsafe =
      param.type.trim() !== original.type.trim() &&
      !original.typeSynthetic &&
      !editable.paramTypes[param.id];
    if (nameUnsafe || typeUnsafe) {
      errors.push({
        message: m('core.plan.paramUnsafe', {
          param: original.name || original.index + 1,
        }),
        field: 'params',
      });
    }
  }
  if (addedParams.length > 0 && !canAddParameter(model, text, mask, editable, info)) {
    errors.push({ message: m('core.plan.addUnsafe'), field: 'params' });
  }
  if (listRebuilt && !editable.reorder) {
    errors.push({
      message:
        removedParams.size > 0
          ? m('core.plan.deleteUnsafe')
          : addedParams.length > 0
            ? m('core.plan.addUnsafe')
            : m('core.plan.reorderUnsafe'),
      field: 'params',
    });
  }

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

  const headerScanStart = Math.min(model.headStart, model.nameStart);
  const scanEnd = model.bodyEnd > 0 ? model.bodyEnd : model.headEnd;
  // Python parameter references live in the body; annotations, defaults and
  // the return annotation evaluate in the enclosing scope and must not be
  // rewritten by a parameter rename.
  const scanStart =
    isPython && Number.isInteger(model.bodyStart) && model.bodyStart >= 0
      ? model.bodyStart
      : headerScanStart;

  if (isPython) {
    const lineOf = (offset) => lineTextAt(text, starts, offset).line + 1;
    const guardLines = new Set();
    const pushLineGuard = (offset, key, params, field) => {
      const line = lineOf(offset);
      if (guardLines.has(line)) return;
      guardLines.add(line);
      errors.push({ message: m(key, { ...params, line }), field });
    };

    // f-string interpolations are masked STRING as a whole. Renaming any
    // identifier while the file contains an f-string with an unsupported /
    // unclosed interpolation (e.g. Python 3.12 same-quote nesting) could
    // rewrite string content exposed as CODE, so fail closed first.
    const renamedOldNames = [];
    const removedOldNames = [];
    for (const param of edited.params) {
      if (param.id < 0) continue;
      const original = originalParams[param.id];
      if (!original) continue;
      const oldName = original.name;
      const newName = String(param.name === undefined || param.name === null ? '' : param.name).trim();
      if (oldName && newName && newName !== oldName) renamedOldNames.push(oldName);
    }
    for (const id of removedParams) {
      const original = originalParams[id];
      if (original && original.name) removedOldNames.push(original.name);
    }
    if (stats.nameChanged || renamedOldNames.length > 0) {
      const unsafeAt = findUnclosedFStringInterpolation(text, mask);
      if (unsafeAt >= 0) {
        errors.push({
          message: m('core.plan.pyFstringUnsafe', { line: lineOf(unsafeAt) }),
          field: stats.nameChanged ? 'name' : 'params',
        });
      }
    }

    // Function rename scans the whole file for interpolated references.
    if (stats.nameChanged && options.renameOccurrences !== false) {
      const matches = findFStringInterpolationMatches(text, mask, model.name, 0, text.length);
      if (matches.length > 0) {
        pushLineGuard(
          matches[0],
          'core.plan.pyFstringRename',
          { name: model.name },
          'name',
        );
      }
    }

    // Parameter rename body guard: interpolated references inside the body.
    for (const param of edited.params) {
      if (param.id < 0) continue;
      const original = originalParams[param.id];
      if (!original) continue;
      const oldName = original.name;
      const newName = String(param.name === undefined || param.name === null ? '' : param.name).trim();
      if (!oldName || !newName || newName === oldName) continue;
      const matches = findFStringInterpolationMatches(
        text,
        mask,
        oldName,
        scanStart,
        scanEnd,
      );
      if (matches.length > 0) {
        pushLineGuard(
          matches[0],
          'core.plan.pyFstringRename',
          { name: oldName },
          'params',
        );
      }
    }

    // Calls inside f-string interpolations cannot be rewritten by call-site
    // plans (they are masked STRING). Changing argument structure while such
    // a call exists must fail closed instead of leaving stale arguments.
    const addedCallsArgs = addedParams.some((param) => {
      const callArg = String(param.callArg === undefined || param.callArg === null ? '' : param.callArg).trim();
      const defaultValue = String(
        param.defaultValue === undefined || param.defaultValue === null ? '' : param.defaultValue,
      ).trim();
      return callArg !== '' || defaultValue === '';
    });
    const callArgsChanged =
      removedParams.size > 0 ||
      addedCallsArgs ||
      permutation.some((id, index) => id !== index);
    if (callArgsChanged) {
      const callAt = findFStringCallMatch(text, mask, model.name, 0, text.length);
      if (callAt >= 0) {
        pushLineGuard(callAt, 'core.plan.pyFstringCall', { name: model.name }, 'params');
      }
    }

    // Renaming or deleting a parameter can stale keyword arguments inside
    // any f-string call (e.g. module-level `f"{f(a=1)}"`).
    const affectedOldNames = new Set([...renamedOldNames, ...removedOldNames]);
    for (const oldName of affectedOldNames) {
      const callAt = findFStringCallWithIdentifier(
        text,
        mask,
        model.name,
        oldName,
        0,
        text.length,
      );
      if (callAt >= 0) {
        pushLineGuard(callAt, 'core.plan.pyFstringCall', { name: model.name }, 'params');
      }
    }
  }

  if (stats.nameChanged) {
    if (editable.name) {
      addAtom(model.nameStart, model.nameEnd, edited.name.trim());
    }
    // Remote paired files pass `renameOccurrences: false`: only the
    // declaration and explicit call-site tokens are renamed there, never
    // arbitrary local values that happen to share the old name.
    if (options.renameOccurrences !== false) {
      const pattern = new RegExp(`\\b${escapeRegExp(model.name)}\\b`, 'g');
      let match;
      while ((match = pattern.exec(text)) !== null) {
        if (mask[match.index] !== KIND.CODE) continue;
        if (excludedCallNameStarts.has(match.index)) continue;
        if (isPython && keywordLabelAt(text, mask, match.index)) continue;
        addAtom(match.index, match.index + model.name.length, edited.name);
      }
    }
  }

  /* ----- parameter renames --------------------------------------- */

  for (const param of edited.params) {
    if (param.id < 0) continue; // additions have no original spans to update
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

    if (editable.paramNames[param.id]) {
      addAtom(original.nameStart, original.nameEnd, newName);
    }

    const pattern = new RegExp(`\\b${escapeRegExp(oldName)}\\b`, 'g');
    pattern.lastIndex = scanStart;
    let match;
    let did = 0;
    while ((match = pattern.exec(text)) !== null && match.index < scanEnd) {
      if (mask[match.index] !== KIND.CODE) continue;
      if (match.index >= model.nameStart && match.index < model.nameEnd) continue;
      if (isPython && keywordLabelAt(text, mask, match.index)) continue;
      const before = text[match.index - 1];
      const before2 = text[match.index - 2];
      if (before === '.') continue; // member access / qualification
      if (!isPython && before === ':') continue;
      if (before === '>' && before2 === '-') continue; // ->
      addAtom(match.index, match.index + oldName.length, newName);
      did++;
    }
    if (did > 0 || (isPython && editable.paramNames[param.id])) stats.renamedParams++;
  }

  /* ----- parameter types ----------------------------------------- */

  for (const param of edited.params) {
    if (param.id < 0) continue; // additions are written by the list rebuild
    const original = originalParams[param.id];
    const newType = param.type.trim();
    if (newType === original.type.trim()) continue;
    if (newType === '') continue; // removing a type is not supported
    if (!editable.paramTypes[param.id]) continue; // reported above; never guess spans
    if (original.type !== '') {
      addAtom(original.typeStart, original.typeEnd, newType);
    } else if ((model.style === 'ts' || model.style === 'py') && original.nameStart >= 0) {
      // Parameter without an annotation: add `: T` after the name
      // (`*args` / `**kwargs` keep their star and gain `: T`).
      addAtom(original.nameEnd, original.nameEnd, `: ${newType}`);
    } else {
      addAtom(original.nameInsertPos, original.nameInsertPos, `${newType} `);
    }
    stats.retypedParams++;
  }

  /* ----- return type --------------------------------------------- */

  if (stats.returnTypeChanged && editable.returnType) {
    const newReturnType = edited.returnType.trim();
    if (model.returnType.text !== '') {
      addAtom(model.returnType.start, model.returnType.end, newReturnType);
    } else if (model.syntax !== 'constructor' && (model.style === 'ts' || model.style === 'py')) {
      addAtom(
        model.returnType.start,
        model.returnType.start,
        model.style === 'py' ? ` -> ${newReturnType}` : `: ${newReturnType}`,
      );
    } else if (model.syntax !== 'constructor') {
      addAtom(model.nameStart, model.nameStart, `${newReturnType} `);
    }
  }

  /* ----- parameter list rebuild (reorder / deletion) -------------- */

  const listUnsafeMessage = (commentUnsafe) => {
    if (removedParams.size > 0) {
      return commentUnsafe ? m('core.plan.deleteCommentUnsafe') : m('core.plan.deleteUnsafe');
    }
    if (addedParams.length > 0) {
      return commentUnsafe ? m('core.plan.addCommentUnsafe') : m('core.plan.addUnsafe');
    }
    return commentUnsafe ? m('core.plan.reorderCommentUnsafe') : m('core.plan.reorderUnsafe');
  };

  let listBlocked = false;
  if (listRebuilt) {
    listBlocked = true;
    if (editable.reorder && model.paramListOpen >= 0) {
      const addedText = addedParams.map((param) => formatAddedParameter(param, model));
      if (paramCount === 0) {
        // `()` and the C/C++ `(void)` sentinel have no chunks to reconcile.
        if (addedText.length > 0) {
          addAtom(
            model.paramListOpen + 1,
            model.paramListClose,
            emptyListInsertionText(text, model.paramListOpen, model.paramListClose, addedText.join(', ')),
          );
          listBlocked = false;
        }
      } else {
        const paramChunks = splitParamListChunks(
          text,
          mask,
          model.paramListOpen,
          model.paramListClose,
          paramChunkOptions(model),
        );
        if (paramChunks.length !== paramCount) {
          errors.push({ message: listUnsafeMessage(false), field: 'params' });
        } else {
          // Combined source indices: original chunks keep their parameter id,
          // literal entries follow them in the order the user added them.
          const combinedOrder = [];
          let addedOffset = 0;
          for (const param of edited.params) {
            combinedOrder.push(param.id >= 0 ? param.id : paramCount + addedOffset++);
          }
          if (permutation.length === 0 && addedText.length === 0) {
            addAtom(model.paramListOpen + 1, model.paramListClose, '');
            listBlocked = false;
          } else {
            const result = makeListRegion(
              text,
              mask,
              model.paramListOpen,
              model.paramListClose,
              paramChunks,
              combinedOrder,
              {
                partial: removedParams.size > 0,
                extras: addedText.map((value) => ({ text: value })),
              },
            );
            if (result && result.region) {
              nodes.push(result.region);
              listBlocked = false;
            } else {
              const reason = result ? result.reason : 'chunks';
              const commentUnsafe = reason === 'comments' || reason === 'comment-ambiguous';
              errors.push({ message: listUnsafeMessage(commentUnsafe), field: 'params' });
            }
          }
        }
      }
    }
  }

  /* ----- same-file linked declarations ----------------------------- */

  // Final name of a primary parameter after applying the "clearing a name is
  // ignored" rule shared with the edit builder above.
  const primaryFinalName = (param) => {
    if (param.id < 0) {
      return String(param.name === undefined || param.name === null ? '' : param.name).trim();
    }
    const original = originalParams[param.id];
    const raw = String(param.name === undefined || param.name === null ? '' : param.name).trim();
    if (raw === '' && original && original.name.trim() !== '') return original.name.trim();
    return raw;
  };

  /** @type {{decl:any, edited:any, line:number}[]} */
  const linkedPlans = [];
  for (const decl of linkedDeclarations) {
    const targetEditable = describeEditable(decl, text, mask);
    const targetLine = lineTextAt(text, starts, decl.nameStart).line + 1;
    const fail = (field = 'params') => {
      errors.push({ message: m('core.plan.linkedUnsafe', { line: targetLine }), field });
    };
    let touched = false;

    if (stats.nameChanged && !targetEditable.name) {
      fail('name');
      continue;
    }
    if (stats.nameChanged) {
      addAtom(decl.nameStart, decl.nameEnd, edited.name.trim());
      touched = true;
    }

    const newReturnType = edited.returnType.trim();
    const returnChangedHere =
      stats.returnTypeChanged &&
      collapse(newReturnType) !== collapse(decl.returnType.text || '');
    if (returnChangedHere) {
      if (!targetEditable.returnType) {
        fail('returnType');
        continue;
      }
      if (decl.returnType.text !== '') {
        addAtom(decl.returnType.start, decl.returnType.end, newReturnType);
      } else if (decl.syntax !== 'constructor' && (decl.style === 'ts' || decl.style === 'py')) {
        addAtom(
          decl.returnType.start,
          decl.returnType.start,
          decl.style === 'py' ? ` -> ${newReturnType}` : `: ${newReturnType}`,
        );
      } else if (decl.syntax !== 'constructor') {
        addAtom(decl.nameStart, decl.nameStart, `${newReturnType} `);
      }
      touched = true;
    }

    /** @type {any[]} */
    const targetParams = [];
    const targetNames = new Set();
    let unsafe = false;
    let conflictReported = false;
    let errorReported = false;
    const reportConflict = (name) => {
      conflictReported = true;
      errors.push({
        message: m('core.plan.linkedParamConflict', { line: targetLine, name }),
        field: 'params',
      });
    };
    for (const param of edited.params) {
      if (param.id < 0) {
        const addedName =
          String(param.name === undefined || param.name === null ? '' : param.name).trim();
        if (addedName !== '' && (targetNames.has(addedName) || addedName === edited.name)) {
          reportConflict(addedName);
          unsafe = true;
          break;
        }
        if (addedName !== '') targetNames.add(addedName);
        targetParams.push({
          id: param.id,
          name: param.name === undefined || param.name === null ? '' : param.name,
          type: param.type === undefined || param.type === null ? '' : param.type,
          defaultValue: '',
          callArg: param.callArg,
        });
        continue;
      }
      const targetParam = decl.params[param.id];
      const primaryOriginal = originalParams[param.id];
      if (!targetParam || !primaryOriginal) {
        unsafe = true;
        break;
      }

      const finalPrimaryName = primaryFinalName(param);
      const explicitName = finalPrimaryName !== primaryOriginal.name.trim();
      const finalName = explicitName ? finalPrimaryName : targetParam.name;
      const checkName = String(finalName || '').trim();
      if (checkName !== '' && (targetNames.has(checkName) || checkName === edited.name)) {
        reportConflict(checkName);
        unsafe = true;
        break;
      }
      if (checkName !== '') targetNames.add(checkName);
      targetParams.push({
        id: param.id,
        name: finalName,
        type: param.type === undefined || param.type === null ? '' : param.type,
      });

      const oldName = targetParam.name;
      if (finalName !== oldName && finalName !== '') {
        if (!targetEditable.paramNames[param.id]) {
          unsafe = true;
          break;
        }
        if (oldName === '') {
          const needsSpace =
            targetParam.nameInsertPos > 0 && !/\s/.test(text[targetParam.nameInsertPos - 1]);
          addAtom(
            targetParam.nameInsertPos,
            targetParam.nameInsertPos,
            `${needsSpace ? ' ' : ''}${finalName}`,
          );
        } else {
          if (isPython) {
            const linkedBodyStart = decl.bodyStart;
            const linkedBodyEnd = decl.bodyEnd > 0 ? decl.bodyEnd : decl.headEnd;
            if (Number.isInteger(linkedBodyStart) && linkedBodyStart >= 0) {
              const fstringHits = findFStringInterpolationMatches(
                text,
                mask,
                oldName,
                linkedBodyStart,
                linkedBodyEnd,
              );
              if (fstringHits.length > 0) {
                errors.push({
                  message: m('core.plan.pyFstringRename', {
                    name: oldName,
                    line: lineTextAt(text, starts, fstringHits[0]).line + 1,
                  }),
                  field: 'params',
                });
                errorReported = true;
                unsafe = true;
                break;
              }
            }
          }
          addAtom(targetParam.nameStart, targetParam.nameEnd, finalName);
          const scanStart =
            isPython && Number.isInteger(decl.bodyStart) && decl.bodyStart >= 0
              ? decl.bodyStart
              : Math.min(decl.headStart, decl.nameStart);
          const scanEnd = decl.bodyEnd > 0 ? decl.bodyEnd : decl.headEnd;
          const pattern = new RegExp(`\\b${escapeRegExp(oldName)}\\b`, 'g');
          pattern.lastIndex = scanStart;
          let match;
          while ((match = pattern.exec(text)) !== null && match.index < scanEnd) {
            if (mask[match.index] !== KIND.CODE) continue;
            if (match.index >= decl.nameStart && match.index < decl.nameEnd) continue;
            if (isPython && keywordLabelAt(text, mask, match.index)) continue;
            const before = text[match.index - 1];
            const before2 = text[match.index - 2];
            if (before === '.') continue;
            if (!isPython && before === ':') continue;
            if (before === '>' && before2 === '-') continue;
            addAtom(match.index, match.index + oldName.length, finalName);
          }
        }
        touched = true;
      }

      const newType = String(
        param.type === undefined || param.type === null ? '' : param.type,
      ).trim();
      if (newType !== '' && collapse(newType) !== collapse(targetParam.type)) {
        if (!targetEditable.paramTypes[param.id]) {
          unsafe = true;
          break;
        }
        if (targetParam.type !== '') {
          addAtom(targetParam.typeStart, targetParam.typeEnd, newType);
        } else if (
          (decl.style === 'ts' || decl.style === 'py') &&
          targetParam.nameStart >= 0
        ) {
          addAtom(targetParam.nameEnd, targetParam.nameEnd, `: ${newType}`);
        } else {
          addAtom(targetParam.nameInsertPos, targetParam.nameInsertPos, `${newType} `);
        }
        touched = true;
      }
    }
    if (unsafe) {
      if (!conflictReported && !errorReported) fail();
      continue;
    }

    if (listRebuilt) {
      if (
        !targetEditable.reorder ||
        !Number.isInteger(decl.paramListOpen) ||
        !Number.isInteger(decl.paramListClose) ||
        decl.paramListOpen < 0 ||
        decl.paramListClose <= decl.paramListOpen
      ) {
        fail();
        continue;
      }
      const addedText = addedParams.map((param) =>
        formatAddedParameter({ ...param, defaultValue: '' }, decl),
      );
      if (paramCount === 0) {
        if (addedText.length > 0) {
          addAtom(
            decl.paramListOpen + 1,
            decl.paramListClose,
            emptyListInsertionText(
              text,
              decl.paramListOpen,
              decl.paramListClose,
              addedText.join(', '),
            ),
          );
          touched = true;
        }
      } else {
        const chunks = splitParamListChunks(
          text,
          mask,
          decl.paramListOpen,
          decl.paramListClose,
          paramChunkOptions(decl),
        );
        if (chunks.length !== paramCount) {
          fail();
          continue;
        }
        const combinedOrder = [];
        let addedOffset = 0;
        for (const param of edited.params) {
          combinedOrder.push(param.id >= 0 ? param.id : paramCount + addedOffset++);
        }
        if (permutation.length === 0 && addedText.length === 0) {
          addAtom(decl.paramListOpen + 1, decl.paramListClose, '');
          touched = true;
        } else {
          const result = makeListRegion(
            text,
            mask,
            decl.paramListOpen,
            decl.paramListClose,
            chunks,
            combinedOrder,
            {
              partial: removedParams.size > 0,
              extras: addedText.map((value) => ({ text: value })),
            },
          );
          if (result && result.region) {
            nodes.push(result.region);
            touched = true;
          } else {
            fail();
            continue;
          }
        }
      }
    }

    if (touched) stats.syncedDeclarations++;
    linkedPlans.push({
      decl,
      line: targetLine,
      edited: {
        name: edited.name,
        returnType: edited.returnType,
        params: targetParams,
        removed: edited.removed,
      },
    });
  }

  /* ----- call sites ---------------------------------------------- */

  const applyToCalls = options.applyRecursivelyToCalls !== false;
  const previews = [];
  stats.totalCalls = sites.length;
  const listUnsafeDetail = listUnsafeMessage(false);
  const listCommentUnsafeDetail = listUnsafeMessage(true);

  // Literal call arguments for the appended parameters: everything up to the
  // last parameter that has an explicit call-site expression. A defaulted gap
  // is filled with its own default expression (passing it is equivalent).
  let callArgsForAdditions = [];
  {
    let lastProvided = -1;
    const values = addedParams.map((param, position) => {
      const callArg = String(param.callArg || '').trim();
      const defaultValue = String(param.defaultValue || '').trim();
      if (callArg !== '') {
        lastProvided = position;
        return callArg;
      }
      return defaultValue;
    });
    if (lastProvided >= 0 && values.slice(0, lastProvided + 1).every((value) => value !== '')) {
      callArgsForAdditions = values.slice(0, lastProvided + 1);
    }
  }

  const removedParamNames = new Set();
  for (const id of removedParams) {
    const param = originalParams[id];
    if (param && param.name) removedParamNames.add(param.name);
  }
  const pyParamRenames = new Map();
  if (isPython) {
    for (const param of edited.params) {
      if (param.id < 0) continue;
      const original = originalParams[param.id];
      if (!original) continue;
      const oldName = original.name;
      const newName = String(param.name === undefined || param.name === null ? '' : param.name).trim();
      if (oldName && newName && newName !== oldName) pyParamRenames.set(oldName, newName);
    }
  }
  const pyStyle = model.style === 'py';

  for (const site of sites) {
    const id = site.index;
    const mapped = pyStyle
      ? mapPyCallArguments(
          text,
          mask,
          model,
          site,
          permutation,
          [...removedParams],
          callArgsForAdditions,
        )
      : mapCallArguments(model, site, permutation, [...removedParams], callArgsForAdditions);
    const line = lineTextAt(text, starts, site.nameStart);
    const before = collapse(text.slice(site.nameStart, site.closeParen + 1));

    // Function-name, keyword-label and argument-list edits are previewed
    // together. Keyword labels only follow an explicit parameter rename.
    const nameNode = stats.nameChanged
      ? { kind: 'atom', start: site.nameStart, end: site.nameEnd, newText: edited.name.trim() }
      : null;
    /** @type {any[]} */
    const labelNodes = [];
    if (pyStyle) {
      for (const entry of classifyPyChunks(text, mask, site.chunks)) {
        if (entry.kind !== 'keyword') continue;
        if (removedParamNames.has(entry.label)) continue;
        const renamedLabel = pyParamRenames.get(entry.label);
        if (renamedLabel) {
          labelNodes.push({
            kind: 'atom',
            start: entry.labelStart,
            end: entry.labelEnd,
            newText: renamedLabel,
          });
        }
      }
    }
    const renameEffect = stats.nameChanged || labelNodes.length > 0;
    const basePreviewNodes = [];
    if (nameNode) basePreviewNodes.push(nameNode);
    for (const node of labelNodes) basePreviewNodes.push(node);
    const renamedText =
      basePreviewNodes.length > 0 ? previewSiteText(text, site, basePreviewNodes) : before;

    // Build the rebuilt argument region up-front: whether it can be built
    // also determines if this row is worth showing a checkbox for.
    let region = null;
    let regionReason = null;
    const callChunks = pyStyle ? pyEffectiveChunks(text, site.chunks) : site.chunks;
    if (mapped.kind === 'reorder' && !listBlocked && applyToCalls) {
      if (site.args.length === 0 && callArgsForAdditions.length > 0) {
        // `f()` gains its first arguments; comments inside the parentheses win.
        region = {
          kind: 'atom',
          start: site.openParen + 1,
          end: site.closeParen,
          newText: emptyListInsertionText(
            text,
            site.openParen,
            site.closeParen,
            callArgsForAdditions.join(', '),
          ),
        };
      } else if (mapped.order.length === 0) {
        region = {
          kind: 'atom',
          start: site.openParen + 1,
          end: site.closeParen,
          newText: '',
        };
      } else if (callChunks.length !== site.args.length) {
        // Empty/trailing chunks cannot be addressed by argument index.
        regionReason = 'chunks';
      } else {
        const totalSources = callChunks.length + callArgsForAdditions.length;
        const listResult = makeListRegion(
          text,
          mask,
          site.openParen,
          site.closeParen,
          callChunks,
          mapped.order,
          {
            partial: mapped.order.length < totalSources,
            extras: callArgsForAdditions.map((value) => ({ text: value })),
          },
        );
        region = listResult ? listResult.region : null;
        regionReason = listResult ? listResult.reason : 'chunks';
      }
    }

    const selectable = stats.nameChanged || labelNodes.length > 0 || Boolean(region);
    const row = {
      id,
      line: line.line + 1,
      selected: true,
      selectable,
    };

    if (selectable && excludedCallSites.has(id)) {
      stats.excludedCalls++;
      previews.push({
        ...row,
        status: 'excluded',
        selected: false,
        before,
        after: before,
        detail: m('core.plan.excludedCall'),
        code: 'excluded',
      });
      continue;
    }

    if (nameNode) addAtom(nameNode.start, nameNode.end, nameNode.newText);
    for (const node of labelNodes) addAtom(node.start, node.end, node.newText);

    if (mapped.kind === 'skip') {
      if (renameEffect) {
        stats.renamedCalls++;
        previews.push({
          ...row,
          status: 'renamed',
          before,
          after: renamedText,
          detail: mapped.detail,
          code: 'renamed',
        });
      } else {
        stats.skippedCalls++;
        previews.push({
          ...row,
          status: 'skipped',
          before,
          after: before,
          detail: mapped.detail,
          code: mapped.reason,
        });
      }
      continue;
    }
    if (mapped.kind === 'none') {
      if (renameEffect) {
        stats.renamedCalls++;
        previews.push({
          ...row,
          status: 'renamed',
          before,
          after: renamedText,
          detail: '',
          code: 'renamed',
        });
      } else {
        previews.push({
          ...row,
          status: 'unchanged',
          before,
          after: before,
          detail: '',
          code: 'none',
        });
      }
      continue;
    }

    if (listBlocked) {
      if (renameEffect) {
        stats.renamedCalls++;
        previews.push({
          ...row,
          status: 'renamed',
          before,
          after: renamedText,
          detail: listUnsafeDetail,
          code: 'renamed',
        });
      } else {
        stats.skippedCalls++;
        previews.push({
          ...row,
          status: 'skipped',
          before,
          after: before,
          detail: listUnsafeDetail,
          code: 'declaration-unsafe',
        });
      }
      continue;
    }

    if (!applyToCalls) {
      if (renameEffect) {
        stats.renamedCalls++;
        previews.push({
          ...row,
          status: 'renamed',
          before,
          after: renamedText,
          detail: m('core.plan.callsDisabled'),
          code: 'renamed',
        });
      } else {
        stats.skippedCalls++;
        previews.push({
          ...row,
          status: 'skipped',
          before,
          after: before,
          detail: m('core.plan.callsDisabled'),
          code: 'disabled',
        });
      }
      continue;
    }

    if (!region) {
      const commentUnsafe = regionReason === 'comments' || regionReason === 'comment-ambiguous';
      const detail = commentUnsafe ? listCommentUnsafeDetail : listUnsafeDetail;
      if (renameEffect) {
        stats.renamedCalls++;
        previews.push({
          ...row,
          status: 'renamed',
          before,
          after: renamedText,
          detail,
          code: 'renamed',
        });
      } else {
        stats.skippedCalls++;
        previews.push({
          ...row,
          status: 'unchanged',
          before,
          after: before,
          detail,
          code: regionReason,
        });
      }
      continue;
    }

    nodes.push(region);
    stats.reorderedCalls++;
    previews.push({
      ...row,
      status: 'reordered',
      before,
      after: previewSiteText(text, site, [...basePreviewNodes, region]),
      detail: '',
      code: 'reorder',
    });
  }

  if (stats.skippedCalls > 0) {
    warnings.push({
      message: m('core.plan.skippedCalls', { count: stats.skippedCalls }),
    });
  }
  if (stats.excludedCalls > 0) {
    warnings.push({
      message: m('core.plan.excludedCalls', { count: stats.excludedCalls }),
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

  const verification = verifyRendered({
    originalText: text,
    newText,
    edits,
    model,
    edited,
    info,
    langId: input.langId || (info && info.id),
    mask,
    paramReordered: stats.paramOrderChanged,
    removedParamIds: [...removedParams],
  });
  if (!verification.ok) {
    errors.push({
      message: m('core.plan.verifyFailed', {
        reason: m(`core.plan.verify.${verification.reason}`),
      }),
    });
    stats.editCount = 0;
    stats.changed = false;
    return {
      ok: false,
      errors,
      warnings,
      edits: [],
      previews,
      stats,
      signatureBefore: previewSignature(model, identityEdited(model)),
      signaturePreview: previewSignature(model, edited),
    };
  }

  for (const linked of linkedPlans) {
    const linkedVerification = verifyRendered({
      originalText: text,
      newText,
      edits,
      model: linked.decl,
      edited: linked.edited,
      info,
      langId: input.langId || (info && info.id),
      mask,
      paramReordered: stats.paramOrderChanged,
      removedParamIds: [...removedParams],
    });
    if (!linkedVerification.ok) {
      errors.push({
        message: m('core.plan.linkedVerifyFailed', {
          line: linked.line,
          reason: m(`core.plan.verify.${linkedVerification.reason}`),
        }),
      });
      stats.editCount = 0;
      stats.changed = false;
      return {
        ok: false,
        errors,
        warnings,
        edits: [],
        previews,
        stats,
        signatureBefore: previewSignature(model, identityEdited(model)),
        signaturePreview: previewSignature(model, edited),
      };
    }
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
    signatureBefore: previewSignature(model, identityEdited(model)),
    signaturePreview: previewSignature(model, edited),
  };
}

function identityEdited(model) {
  return {
    name: model.name,
    returnType: model.returnType.text,
    params: model.params.map((param) => ({
      id: param.index,
      name: param.name,
      type: param.type,
    })),
  };
}

/**
 * Adapt a primary declaration's `edited` shape to a same-signature declaration
 * in another file (or another declaration object). Parameter names only change
 * when the user explicitly renamed them; otherwise the target keeps its own
 * names. Added parameters carry no default in the target declaration (matching
 * same-file linked sync) but keep their call-site argument for remote calls.
 *
 * @param {import('../signature.js').FunctionModel} sourceModel
 * @param {import('../signature.js').FunctionModel} targetDecl
 * @param {{name:string, returnType:string, params:any[], removed?:number[]}} edited
 */
export function adaptedEditedForDeclaration(sourceModel, targetDecl, edited) {
  if (!sourceModel || !targetDecl || !edited) return edited;
  const sourceParams = sourceModel.params || [];
  const targetParams = targetDecl.params || [];
  const clean = (value) =>
    String(value === undefined || value === null ? '' : value).trim();
  /** @type {any[]} */
  const params = [];
  for (const param of edited.params || []) {
    if (!param || !Number.isInteger(param.id)) continue;
    if (param.id < 0) {
      params.push({
        id: param.id,
        name: param.name === undefined || param.name === null ? '' : param.name,
        type: param.type === undefined || param.type === null ? '' : param.type,
        defaultValue: '',
        callArg: clean(param.callArg || param.defaultValue || ''),
      });
      continue;
    }
    const sourceParam = sourceParams[param.id];
    const targetParam = targetParams[param.id];
    if (!sourceParam || !targetParam) continue;
    const requested = clean(param.name);
    const sourceName = clean(sourceParam.name);
    const finalPrimaryName = requested === '' && sourceName !== '' ? sourceName : requested;
    const explicitName = finalPrimaryName !== sourceName;
    const finalName = explicitName && finalPrimaryName !== '' ? finalPrimaryName : targetParam.name;
    params.push({
      id: param.id,
      name: finalName,
      type: param.type === undefined || param.type === null ? '' : param.type,
    });
  }
  return {
    name: edited.name === undefined || edited.name === null ? sourceModel.name : edited.name,
    returnType:
      edited.returnType === undefined || edited.returnType === null
        ? sourceModel.returnType.text
        : edited.returnType,
    params,
    removed: Array.isArray(edited.removed) ? edited.removed.slice() : [],
  };
}
