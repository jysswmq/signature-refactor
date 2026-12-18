/**
 * Main declaration planner: validates the requested signature and builds the
 * edit tree for the declaration plus every call site.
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
} from './editable.js';
import {
  emptyListInsertionText,
  formatAddedParameter,
  makeListRegion,
  renderTree,
} from './render.js';
import { mapCallArguments } from './callsites.js';
import {
  emptyStats,
  previewSignature,
  verifyRendered,
} from './verify.js';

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
 * @param {string} [input.langId] language id used to re-parse the rendered text
 * @param {ReturnType<typeof describeEditable>} [input.editable]
 * @param {{applyRecursivelyToCalls?:boolean, maxImpactItems?:number, excludedCallSites?:number[]}} [input.options]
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
      // variadic. That variadic is the only survivor allowed after one.
      if (!variadicTail || param !== edited.params[edited.params.length - 1]) {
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

  const variadicParam = originalParams.findIndex((param) => param.variadic || param.type === '...');
  if (
    variadicParam >= 0 &&
    !removedParams.has(variadicParam) &&
    permutation[permutation.length - 1] !== variadicParam
  ) {
    errors.push({ message: m('core.plan.variadicLast') });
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

  if (stats.nameChanged) {
    if (editable.name) {
      addAtom(model.nameStart, model.nameEnd, edited.name.trim());
    }
    const pattern = new RegExp(`\\b${escapeRegExp(model.name)}\\b`, 'g');
    let match;
    while ((match = pattern.exec(text)) !== null) {
      if (mask[match.index] !== KIND.CODE) continue;
      if (excludedCallNameStarts.has(match.index)) continue;
      addAtom(match.index, match.index + model.name.length, edited.name);
    }
  }

  /* ----- parameter renames --------------------------------------- */

  const scanStart = Math.min(model.headStart, model.nameStart);
  const scanEnd = model.bodyEnd > 0 ? model.bodyEnd : model.headEnd;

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
    if (param.id < 0) continue; // additions are written by the list rebuild
    const original = originalParams[param.id];
    const newType = param.type.trim();
    if (newType === original.type.trim()) continue;
    if (newType === '') continue; // removing a type is not supported
    if (!editable.paramTypes[param.id]) continue; // reported above; never guess spans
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

  if (stats.returnTypeChanged && editable.returnType) {
    const newReturnType = edited.returnType.trim();
    if (model.returnType.text !== '') {
      addAtom(model.returnType.start, model.returnType.end, newReturnType);
    } else if (model.syntax !== 'constructor' && model.style === 'ts') {
      addAtom(model.returnType.start, model.returnType.start, `: ${newReturnType}`);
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

  /* ----- call sites ---------------------------------------------- */

  const applyToCalls = options.applyRecursivelyToCalls !== false;
  const starts = lineStarts(text);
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

  for (const site of sites) {
    const id = site.index;
    const mapped = mapCallArguments(model, site, permutation, [...removedParams], callArgsForAdditions);
    const line = lineTextAt(text, starts, site.nameStart);
    const before = collapse(text.slice(site.nameStart, site.closeParen + 1));
    const renamedText = stats.nameChanged
      ? collapse(`${edited.name}${before.slice(model.name.length)}`)
      : before;

    // Build the rebuilt argument region up-front: whether it can be built
    // also determines if this row is worth showing a checkbox for.
    let region = null;
    let regionReason = null;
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
      } else if (site.chunks.length !== site.args.length) {
        // Empty/trailing chunks cannot be addressed by argument index.
        regionReason = 'chunks';
      } else {
        const totalSources = site.chunks.length + callArgsForAdditions.length;
        const listResult = makeListRegion(
          text,
          mask,
          site.openParen,
          site.closeParen,
          site.chunks,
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

    const selectable = stats.nameChanged || Boolean(region);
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

    if (mapped.kind === 'skip') {
      if (stats.nameChanged) {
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
      if (stats.nameChanged) {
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
      if (stats.nameChanged) {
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
      if (stats.nameChanged) {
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
      if (stats.nameChanged) {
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
      after: collapse(`${edited.name}(${renderTree(text, [region]).edits[0].newText})`),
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
