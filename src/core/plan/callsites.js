/**
 * Call-site argument mapping and call-site-only edit plans.
 * Split out of plan.js.
 */

import { t as m } from '../../i18n.js';
import { assertDisjoint, lineStarts, lineTextAt } from '../text.js';
import { IDENTITY, collapse, isMonotonicOrder } from './editable.js';
import {
  emptyListInsertionText,
  makeListRegion,
  previewSiteText,
  renderTree,
} from './render.js';
import {
  classifyPyChunks,
  mapPyCallArguments,
  pyEffectiveChunks,
} from '../pyargs.js';

/* ------------------------------------------------------------------ */
/* call-site argument mapping                                          */
/* ------------------------------------------------------------------ */

/**
 * How would this call's arguments have to move? Removed parameters lose their
 * supplied argument; appended parameters receive explicit literal expressions
 * from `addedArgs` (never generated here) inserted before variadic extras;
 * extra variadic arguments survive unless `...` itself is removed.
 *
 * @param {string[]} [addedArgs] literal call arguments for appended parameters
 * @returns {{kind:'none'}|{kind:'skip',reason:string,detail:string}|{kind:'reorder',order:number[]}}
 */
export function mapCallArguments(model, site, permutation, removedParamIds = [], addedArgs = []) {
  const extras = Array.isArray(addedArgs)
    ? addedArgs
        .map((value) => String(value === undefined || value === null ? '' : value).trim())
        .filter((value) => value !== '')
    : [];
  const extraCount = extras.length;
  const paramCount = model.params.length;
  const argCount = site.args.length;
  const removed = new Set();
  if (Array.isArray(removedParamIds)) {
    for (const raw of removedParamIds) {
      const id = Number(raw);
      if (Number.isInteger(id) && id >= 0 && id < paramCount) removed.add(id);
    }
  }
  const variadicIndex = model.params.findIndex(
    (param) => param.variadic || param.type === '...' || /\.\.\.\s*$/.test(param.type),
  );
  const variadicRemoved = variadicIndex >= 0 && removed.has(variadicIndex);
  const variadic = variadicIndex >= 0 && !variadicRemoved;
  const fixedCount = variadic ? paramCount - 1 : paramCount;
  const newCount = Array.isArray(permutation) ? permutation.length : -1;

  if (paramCount === 0) {
    if (argCount > 0) {
      return { kind: 'skip', reason: 'no-params', detail: m('core.call.noParams') };
    }
    if (extraCount === 0) return { kind: 'none' };
    return { kind: 'reorder', order: extras.map((_, index) => index) };
  }
  if (!variadic && !variadicRemoved && argCount > paramCount) {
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
  if (newCount !== paramCount - removed.size) {
    return {
      kind: 'skip',
      reason: 'partial-args',
      detail: m('core.call.partialArgs', { provided: Math.min(argCount, paramCount) }),
    };
  }
  if (extraCount > 0) {
    // A call that still relies on default arguments cannot receive appended
    // arguments: the literal would bind to the first missing parameter.
    const required = variadic ? fixedCount : paramCount;
    if (argCount < required) {
      return {
        kind: 'skip',
        reason: 'partial-args',
        detail: m('core.call.addBlocked', { provided: argCount }),
      };
    }
  }
  if (newCount === 0) {
    // Every fixed survivor is gone. Literals replace the old list entirely.
    if (extraCount > 0) {
      return { kind: 'reorder', order: extras.map((_, index) => argCount + index) };
    }
    if (argCount === 0) return { kind: 'none' };
    return { kind: 'reorder', order: [] };
  }

  const provided = Math.min(argCount, paramCount);
  /** @type {number[]} */
  const order = [];
  if (variadic) {
    // Fixed survivors keep their positional arguments, the appended literals
    // go right after them, then the variadic's own argument (if supplied) and
    // finally the extra pack arguments.
    for (const source of permutation) {
      if (!Number.isInteger(source) || source < 0 || source >= paramCount) {
        return {
          kind: 'skip',
          reason: 'partial-args',
          detail: m('core.call.partialArgs', { provided }),
        };
      }
      if (source === variadicIndex) continue;
      order.push(source);
    }
    for (let index = 0; index < extraCount; index++) order.push(argCount + index);
    if (argCount > fixedCount) {
      order.push(fixedCount);
      for (let position = paramCount; position < argCount; position++) order.push(position);
    }
    return IDENTITY(order) && order.length === argCount && extraCount === 0
      ? { kind: 'none' }
      : { kind: 'reorder', order };
  }

  for (let position = 0; position < newCount; position++) {
    const source = permutation[position];
    if (!Number.isInteger(source) || source < 0 || source >= paramCount) {
      return {
        kind: 'skip',
        reason: 'partial-args',
        detail: m('core.call.partialArgs', { provided }),
      };
    }
    if (source < provided) {
      order.push(source);
      continue;
    }
    // A parameter without a supplied argument may only trail the call. If a
    // later survivor still has an argument, the call cannot be mapped.
    for (let rest = position + 1; rest < newCount; rest++) {
      if (permutation[rest] < provided) {
        return {
          kind: 'skip',
          reason: 'partial-args',
          detail: m('core.call.partialArgs', { provided }),
        };
      }
    }
    break;
  }
  for (let index = 0; index < extraCount; index++) order.push(argCount + index);
  if (!variadicRemoved) {
    for (let position = paramCount; position < argCount; position++) order.push(position);
  }

  return order.length === argCount && IDENTITY(order)
    ? { kind: 'none' }
    : { kind: 'reorder', order };
}

/* ------------------------------------------------------------------ */
/* call-site-only planner (project layer)                              */
/* ------------------------------------------------------------------ */

/**
 * Build the edits for a file that only *calls* the edited function.
 *
 * `buildPlan` owns the declaration and therefore rebuilds + verifies it. A
 * remote file has no declaration to touch: this helper reuses the same
 * `mapCallArguments` / `makeListRegion` / `renderTree` machinery and rewrites
 * only the call sites. It deliberately never renames arbitrary occurrences of
 * the function name in the remote file (no `&name`, no other declarations);
 * only the `name(...)` sites listed in `sites` are renamed.
 *
 * The caller is expected to have run `buildPlan` for the declaration first.
 * This function only guards the shape of `edited`, not parameter names/types.
 *
 * @param {Object} input
 * @param {string} input.text
 * @param {Uint8Array} input.mask
 * @param {any} input.info
 * @param {import('../signature.js').FunctionModel} input.model
 * @param {{name:string, returnType:string, params:{id:number,name:string,type:string,defaultValue?:string,callArg?:string}[], removed?:number[]}} input.edited
 * @param {import('../callsites.js').CallSite[]} input.sites
 * @param {{applyRecursivelyToCalls?:boolean, excludedCallSites?:number[]}} [input.options]
 * @returns {{ok:boolean, errors:{message:string}[], edits:{start:number,end:number,newText:string}[], previews:any[], renderedText:string, stats:any}}
 */
export function buildCallSitePlan(input) {
  const { text, mask, model, edited, sites } = input;
  const options = input.options || {};
  const originalParams = model.params;
  const paramCount = originalParams.length;

  /** @type {{message:string}[]} */
  const errors = [];
  const failure = () => ({
    ok: false,
    errors,
    edits: [],
    previews: [],
    renderedText: text,
    stats: {
      nameChanged: false,
      paramOrderChanged: false,
      totalCalls: sites.length,
      reorderedCalls: 0,
      renamedCalls: 0,
      skippedCalls: 0,
      excludedCalls: 0,
      editCount: 0,
      changed: false,
    },
  });
  const inconsistent = () => {
    errors.push({ message: m('core.plan.inconsistentParams') });
    return failure();
  };

  const removedParams = new Set();
  if (Array.isArray(edited.removed)) {
    for (const raw of edited.removed) {
      const id = Number(raw);
      if (!Number.isInteger(id) || id < 0 || id >= paramCount) return inconsistent();
      removedParams.add(id);
    }
  }

  const permutation = [];
  /** @type {any[]} */
  const addedParams = [];
  const seenIds = new Set();
  for (const param of Array.isArray(edited.params) ? edited.params : []) {
    const id = param ? param.id : undefined;
    if (!Number.isInteger(id)) return inconsistent();
    if (id < 0) {
      addedParams.push(param);
      continue;
    }
    if (id >= paramCount || seenIds.has(id) || removedParams.has(id)) return inconsistent();
    seenIds.add(id);
    permutation.push(id);
  }
  if (permutation.length + removedParams.size !== paramCount) return inconsistent();

  const nameChanged = edited.name !== model.name;
  const pyStyle = model.style === 'py';
  const applyToCalls = options.applyRecursivelyToCalls !== false;
  const excludedSites = new Set();
  if (Array.isArray(options.excludedCallSites)) {
    for (const raw of options.excludedCallSites) {
      const id = Number(raw);
      if (Number.isInteger(id) && id >= 0 && id < sites.length) excludedSites.add(id);
    }
  }

  const previews = [];
  /** @type {any[]} */
  const nodes = [];
  const atomKeys = new Set();
  const addAtom = (start, end, newText) => {
    const key = `${start}:${end}`;
    if (atomKeys.has(key)) return;
    atomKeys.add(key);
    nodes.push({ kind: 'atom', start, end, newText });
  };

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

  const stats = {
    nameChanged,
    paramOrderChanged: !isMonotonicOrder(permutation),
    totalCalls: sites.length,
    reorderedCalls: 0,
    renamedCalls: 0,
    skippedCalls: 0,
    excludedCalls: 0,
    editCount: 0,
    changed: false,
  };

  const removedParamNames = new Set();
  for (const id of removedParams) {
    const param = originalParams[id];
    if (param && param.name) removedParamNames.add(param.name);
  }
  const pyParamRenames = new Map();
  if (pyStyle) {
    for (const param of Array.isArray(edited.params) ? edited.params : []) {
      if (!param || !Number.isInteger(param.id) || param.id < 0) continue;
      const original = originalParams[param.id];
      if (!original) continue;
      const oldName = original.name;
      const newName = String(param.name === undefined || param.name === null ? '' : param.name).trim();
      if (oldName && newName && newName !== oldName) pyParamRenames.set(oldName, newName);
    }
  }

  const starts = lineStarts(text);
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
    const nameNode = nameChanged
      ? { kind: 'atom', start: site.nameStart, end: site.nameEnd, newText: edited.name }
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
    const renameEffect = nameChanged || labelNodes.length > 0;
    const basePreviewNodes = [];
    if (nameNode) basePreviewNodes.push(nameNode);
    for (const node of labelNodes) basePreviewNodes.push(node);
    const renamedText =
      basePreviewNodes.length > 0 ? previewSiteText(text, site, basePreviewNodes) : before;

    let region = null;
    let regionReason = null;
    const callChunks = pyStyle ? pyEffectiveChunks(text, site.chunks) : site.chunks;
    if (mapped.kind === 'reorder' && applyToCalls) {
      if (site.args.length === 0 && callArgsForAdditions.length > 0) {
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
        region = { kind: 'atom', start: site.openParen + 1, end: site.closeParen, newText: '' };
      } else if (callChunks.length !== site.args.length) {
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

    const selectable = nameChanged || labelNodes.length > 0 || Boolean(region);
    const row = { id, line: line.line + 1, selected: true, selectable };

    if (selectable && excludedSites.has(id)) {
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
      const detail = commentUnsafe ? m('core.plan.reorderCommentUnsafe') : m('core.plan.reorderUnsafe');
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

  const rendered = renderTree(text, nodes);
  assertDisjoint(rendered.edits);
  stats.editCount = rendered.edits.length;
  stats.changed = rendered.edits.length > 0;
  return {
    ok: true,
    errors: [],
    edits: rendered.edits,
    previews,
    renderedText: rendered.rendered,
    stats,
  };
}
