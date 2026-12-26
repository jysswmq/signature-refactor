/** Webview client module: params. */
import { ctx, state, vscode } from './context.js';
import { h, L } from './dom.js';

  /**
   * Compact extraction affordance for nested declarators. It is a real button
   * so Tab / Enter / Space work, and it stops pointer events before the group's
   * long-press drag handler can see them.
   */
  function typedefButton(param) {
    if (param.canExtractTypedef !== true) return null;
    const name = param.name || L('param.unnamed');
    const type = param.type || L('param.typePlaceholder');
    return h('button', {
      type: 'button',
      class: 'typedef-btn',
      'data-typedef-id': String(param.id),
      title: L('param.typedefButtonTitle', { type }),
      'aria-label': L('param.typedefButtonAria', { name }),
      text: L('param.typedefButton'),
      on: {
        pointerdown: (event) => event.stopPropagation(),
        click: (event) => {
          event.preventDefault();
          event.stopPropagation();
          vscode.postMessage({ type: 'extractTypedef', paramId: param.id });
        },
        keydown: (event) => {
          if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            event.stopPropagation();
          }
        },
      },
    });
  }

  /**
   * Per-parameter delete affordance. The host asks before removing a parameter
   * that is still referenced, then replies with `removeParam`.
   */
  function deleteParamButton(param) {
    if (param.canDelete !== true) return null;
    const name = param.name || L('param.unnamed');
    return h('button', {
      type: 'button',
      class: 'delete-btn',
      'data-delete-id': String(param.id),
      title: L('param.deleteTitle', { name }),
      'aria-label': L('param.deleteAria', { name }),
      text: '×',
      on: {
        pointerdown: (event) => event.stopPropagation(),
        click: (event) => {
          event.preventDefault();
          event.stopPropagation();
          vscode.postMessage({ type: 'deleteParam', paramId: param.id });
        },
        keydown: (event) => {
          if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            event.stopPropagation();
          }
        },
      },
    });
  }

  function isPinnedParam(param) {
    return Boolean(param && param.pinned === true);
  }

  /** Inclusive index range of reorderable (non-pinned) parameters. */
  function movableBounds() {
    let lo = 0;
    while (lo < state.params.length && isPinnedParam(state.params[lo])) lo++;
    let hi = state.params.length - 1;
    while (hi >= 0 && isPinnedParam(state.params[hi])) hi--;
    return { lo, hi };
  }

  function groupEl(param, index) {
    const canRename = param.nameEditable !== false && param.mode !== 'pattern';
    const canRetype = param.typeEditable !== false;
    const reorderLocked = state.drafts.length > 0;
    const pinned = isPinnedParam(param);
    const canReorder = state.reorderEnabled !== false && !reorderLocked && !pinned;
    const group = h('span', {
      class: pinned ? 'group is-pinned' : 'group',
      'data-param-id': String(param.id),
      'data-pinned': pinned ? '1' : undefined,
      tabindex: canReorder ? '0' : '-1',
      role: 'group',
      'aria-label': L('group.aria', {
        index: index + 1,
        name: param.name || L('param.unnamed'),
        type: param.type || L('param.typePlaceholder'),
      }),
      'aria-keyshortcuts': canReorder ? 'Alt+ArrowLeft Alt+ArrowRight' : undefined,
      title: pinned
        ? L('group.pinnedTitle')
        : canReorder
          ? L('group.dragTitle')
          : reorderLocked
            ? L('group.reorderLockedTitle')
            : L('group.reorderDisabledTitle'),
    });

    group.append(h('span', { class: 'grip', 'aria-hidden': 'true' }));

    const star = typeof param.star === 'string' ? param.star : '';
    const displayName =
      param.name && (star || param.variadic)
        ? `${star || '...'}${param.name}`
        : param.name;
    const nameChip = ctx.chip({
      key: `p${param.id}-name`,
      cls: 'chip-name',
      text: displayName,
      rawText: param.name,
      placeholder: star || (param.variadic ? '...' : L('param.unnamed')),
      empty: !param.name,
      editable: canRename,
      title:
        param.mode === 'pattern'
          ? L('param.patternTitle')
          : !canRename
            ? L('param.nameReadonlyTitle')
            : param.name
              ? L('param.nameTitle')
              : L('param.nameMissingTitle'),
      aria: L('param.nameAria', { name: param.name || L('param.unnamed') }),
      commit: (value) => {
        param.name = value;
        ctx.pushEdit();
      },
    });

    const typeChip = ctx.chip({
      key: `p${param.id}-type`,
      cls: 'chip-type',
      text: param.type,
      placeholder: L('param.typePlaceholder'),
      empty: !param.type,
      editable: canRetype,
      title: canRetype ? L('param.typeTitle') : L('param.typeReadonlyTitle'),
      aria: L('param.typeAria', { type: param.type || L('param.typePlaceholder') }),
      commit: (value) => {
        param.type = value;
        ctx.pushEdit();
      },
    });

    if (param.optional) nameChip.classList.add('chip-optional');

    // C-style varargs (`...`) have no name to show.
    const showName = !(param.variadic && !param.name);
    if (state.style === 'ts' || state.style === 'py') {
      group.append(nameChip, h('span', { class: 'paren', text: ':' }), typeChip);
    } else if (showName) {
      group.append(typeChip, nameChip);
    } else {
      group.append(typeChip);
    }

    const extractButton = typedefButton(param);
    if (extractButton) group.append(extractButton);
    const removeButton = deleteParamButton(param);
    if (removeButton) group.append(removeButton);

    if (canReorder) attachGroupInteractions(group, param);
    return group;
  }

  /* ---------------------------------------------------------------- */
  /* adding parameters                                                */
  /* ---------------------------------------------------------------- */

  /**
   * Fixed parameters plus pending drafts, with drafts inserted before a
   * trailing variadic parameter (which must stay last).
   */
  function displayEntries() {
    const entries = state.params.map((param) => ({ kind: 'param', param }));
    const drafts = state.drafts.map((draft) => ({ kind: 'draft', draft }));
    if (drafts.length === 0) return entries;
    const variadicIndex = state.params.findIndex((param) => param.variadic);
    const insertAt = variadicIndex >= 0 ? variadicIndex : entries.length;
    entries.splice(insertAt, 0, ...drafts);
    return entries;
  }

  function addParamButton() {
    if (!state.canAddParam) return null;
    return h('button', {
      type: 'button',
      class: 'add-param-btn',
      'data-add-param': '1',
      title: L('param.addTitle'),
      'aria-label': L('param.addAria'),
      text: '+',
      on: {
        pointerdown: (event) => event.stopPropagation(),
        click: (event) => {
          event.preventDefault();
          event.stopPropagation();
          addDraft();
        },
        keydown: (event) => {
          if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            event.stopPropagation();
          }
        },
      },
    });
  }

  function addDraft() {
    if (!state.canAddParam) return;
    let id = -1;
    while (state.drafts.some((draft) => draft.id === id)) id -= 1;
    const draft = { id, name: '', type: '', defaultValue: '', callArg: '' };
    state.drafts.push(draft);
    state.focusKey = `p${draft.id}-name`;
    ctx.render();
    ctx.schedulePreview(0);
  }

  function removeDraft(id) {
    const index = state.drafts.findIndex((draft) => draft.id === id);
    if (index < 0) return;
    state.drafts.splice(index, 1);
    const neighbor = state.drafts[index] || state.drafts[index - 1] || null;
    state.focusKey = neighbor ? `p${neighbor.id}-name` : 'name';
    ctx.render();
    ctx.schedulePreview(0);
  }

  /**
   * Draft row: editable name / type chips, an optional default value
   * (languages with default arguments) and the expression to pass at call
   * sites. Drafts never take part in drag reorder.
   */
  function draftGroupEl(draft, index) {
    const group = h('span', {
      class: 'group is-new',
      'data-param-id': String(draft.id),
      'data-draft': '1',
      role: 'group',
      'aria-label': L('param.newGroupAria', { index: index + 1 }),
      title: L('param.newGroupAria', { index: index + 1 }),
    });

    const nameChip = ctx.chip({
      key: `p${draft.id}-name`,
      cls: 'chip-name',
      text: draft.name,
      placeholder: L('param.unnamed'),
      empty: !draft.name,
      title: L('param.nameTitle'),
      aria: L('param.nameAria', { name: draft.name || L('param.unnamed') }),
      commit: (value) => {
        draft.name = value;
        ctx.pushEdit();
      },
    });

    const typeChip = ctx.chip({
      key: `p${draft.id}-type`,
      cls: 'chip-type',
      text: draft.type,
      placeholder: L('param.typePlaceholder'),
      empty: !draft.type,
      title: L('param.typeTitle'),
      aria: L('param.typeAria', { type: draft.type || L('param.typePlaceholder') }),
      commit: (value) => {
        draft.type = value;
        ctx.pushEdit();
      },
    });

    if (state.style === 'ts' || state.style === 'py') {
      group.append(nameChip, h('span', { class: 'paren', text: ':' }), typeChip);
    } else {
      group.append(typeChip, nameChip);
    }

    if (state.defaultsEnabled) {
      group.append(h('span', { class: 'paren', text: '=' }));
      group.append(
        ctx.chip({
          key: `p${draft.id}-default`,
          cls: 'chip-type chip-default',
          text: draft.defaultValue,
          placeholder: L('param.defaultPlaceholder'),
          empty: !draft.defaultValue,
          title: L('param.defaultTitle'),
          aria: L('param.defaultAria', {
            value: draft.defaultValue || L('param.defaultPlaceholder'),
          }),
          commit: (value) => {
            draft.defaultValue = value;
            ctx.pushEdit();
          },
        }),
      );
    }

    group.append(h('span', { class: 'paren', text: '→' }));
    group.append(
      ctx.chip({
        key: `p${draft.id}-call`,
        cls: 'chip-type chip-call',
        text: draft.callArg,
        placeholder: L('param.callPlaceholder'),
        empty: !draft.callArg,
        title: L('param.callTitle'),
        aria: L('param.callAria', { value: draft.callArg || L('param.callPlaceholder') }),
        commit: (value) => {
          draft.callArg = value;
          ctx.pushEdit();
        },
      }),
    );

    group.append(
      h('button', {
        type: 'button',
        class: 'delete-btn draft-delete',
        'data-delete-id': String(draft.id),
        title: L('param.draftDeleteTitle'),
        'aria-label': L('param.draftDeleteAria', { name: draft.name || L('param.unnamed') }),
        text: '×',
        on: {
          pointerdown: (event) => event.stopPropagation(),
          click: (event) => {
            event.preventDefault();
            event.stopPropagation();
            removeDraft(draft.id);
          },
          keydown: (event) => {
            if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
              event.stopPropagation();
            }
          },
        },
      }),
    );

    return group;
  }

  /* ---------------------------------------------------------------- */
  /* long-press drag                                                  */
  /* ---------------------------------------------------------------- */

  function attachGroupInteractions(group, param) {
    let holdTimer = null;
    let holdOrigin = null;

    const cancelHold = () => {
      if (holdTimer) {
        clearTimeout(holdTimer);
        holdTimer = null;
      }
      holdOrigin = null;
      group.classList.remove('is-holding');
    };

    group.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || state.dragging) return;
      if (
        event.target.closest('.chip') ||
        event.target.closest('input') ||
        event.target.closest('.typedef-btn') ||
        event.target.closest('.delete-btn')
      ) {
        return;
      }
      holdOrigin = { x: event.clientX, y: event.clientY, pointerId: event.pointerId };
      group.classList.add('is-holding');
      holdTimer = setTimeout(() => {
        holdTimer = null;
        startDrag(group, param, holdOrigin);
      }, state.longPressMs);
    });

    group.addEventListener('pointermove', (event) => {
      if (!holdOrigin || !holdTimer) return;
      if (Math.hypot(event.clientX - holdOrigin.x, event.clientY - holdOrigin.y) > 8) cancelHold();
    });

    for (const type of ['pointerup', 'pointercancel', 'pointerleave']) {
      group.addEventListener(type, cancelHold);
    }

    group.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      if (!event.altKey) return;
      event.preventDefault();
      moveParamBy(param.id, event.key === 'ArrowLeft' ? -1 : 1);
      ctx.focusKey(`p${param.id}-name`);
    });
  }

  function clearDropMarkers() {
    for (const el of document.querySelectorAll('.group.drop-before, .group.drop-after')) {
      el.classList.remove('drop-before', 'drop-after');
    }
  }

  function startDrag(group, param, origin) {
    state.dragging = true;
    group.classList.add('is-dragging');
    document.body.classList.add('is-dragging');

    let targetId = null;
    let after = false;
    let lastX = origin ? origin.x : 0;
    let lastY = origin ? origin.y : 0;

    const onMove = (event) => {
      lastX = event.clientX;
      lastY = event.clientY;
      clearDropMarkers();
      const hit = document.elementFromPoint(event.clientX, event.clientY);
      const over = hit && hit.closest ? hit.closest('.group') : null;
      if (!over || over === group || over.dataset.pinned === '1') {
        targetId = null;
        return;
      }
      const overId = over.dataset.paramId;
      const targetIndex = state.params.findIndex((item) => String(item.id) === String(overId));
      const fromIndex = state.params.findIndex((item) => String(item.id) === String(param.id));
      const bounds = movableBounds();
      if (targetIndex < bounds.lo || targetIndex > bounds.hi || fromIndex < bounds.lo || fromIndex > bounds.hi) {
        targetId = null;
        return;
      }
      const rect = over.getBoundingClientRect();
      after = event.clientX > rect.left + rect.width / 2;
      // Never allow dropping past the movable range (before a leading pinned
      // parameter or after a trailing *args / **kwargs).
      let insertion = targetIndex + (after ? 1 : 0);
      if (insertion > fromIndex) insertion -= 1;
      if (insertion < bounds.lo || insertion > bounds.hi) {
        targetId = null;
        return;
      }
      over.classList.add(after ? 'drop-after' : 'drop-before');
      targetId = overId;
    };

    const finish = () => {
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', finish);
      document.removeEventListener('pointercancel', finish);
      window.removeEventListener('blur', finish);
      clearDropMarkers();
      group.classList.remove('is-dragging');
      document.body.classList.remove('is-dragging');
      state.dragging = false;

      if (targetId !== null) {
        const from = state.params.findIndex((item) => String(item.id) === String(param.id));
        let to = state.params.findIndex((item) => String(item.id) === String(targetId));
        if (from >= 0 && to >= 0) {
          if (after) to += 1;
          if (to > from) to -= 1;
          if (to !== from) {
            const [moved] = state.params.splice(from, 1);
            state.params.splice(to, 0, moved);
            ctx.pushEdit();
            return;
          }
        }
      }
      ctx.render();
    };

    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', finish);
    document.addEventListener('pointercancel', finish);
    window.addEventListener('blur', finish);
    onMove({ clientX: lastX, clientY: lastY });
  }

  function moveParamBy(id, delta) {
    const from = state.params.findIndex((item) => item.id === id);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= state.params.length) return;
    if (isPinnedParam(state.params[from]) || isPinnedParam(state.params[to])) return;
    const bounds = movableBounds();
    if (from < bounds.lo || from > bounds.hi || to < bounds.lo || to > bounds.hi) return;
    const [moved] = state.params.splice(from, 1);
    state.params.splice(to, 0, moved);
    ctx.pushEdit();
  }

Object.assign(ctx, { typedefButton, deleteParamButton, groupEl, displayEntries, addParamButton, addDraft, removeDraft, draftGroupEl, attachGroupInteractions, clearDropMarkers, startDrag, moveParamBy });
