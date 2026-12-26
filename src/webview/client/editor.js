/** Webview client module: editor. */
import { ctx, state } from './context.js';
import { h, append, $, L } from './dom.js';

  /* ---------------------------------------------------------------- */
  /* editing                                                          */
  /* ---------------------------------------------------------------- */

  function beginEdit(chip, key, initial, commit) {
    if (chip.dataset.editing === '1') return;
    chip.dataset.editing = '1';
    chip.classList.add('is-editing');
    chip.textContent = '';

    const input = document.createElement('input');
    input.className = 'chip-input';
    input.type = 'text';
    input.value = initial;
    input.spellcheck = false;
    input.autocomplete = 'off';
    input.setAttribute('aria-label', chip.getAttribute('aria-label') || L('chip.editAria'));
    input.setAttribute('aria-describedby', 'edit-help');
    input.style.width = `${Math.max(3, Math.min(32, initial.length + 2))}ch`;
    chip.append(input);

    let finished = false;
    const finish = (value, restoreFocus) => {
      if (finished) return;
      finished = true;
      chip.dataset.editing = '0';
      chip.classList.remove('is-editing');
      if (value !== null && value !== initial) {
        state.focusKey = key;
        commit(value);
      } else {
        ctx.render();
        if (restoreFocus) focusKey(key);
      }
    };

    input.addEventListener('input', () => {
      input.style.width = `${Math.max(3, Math.min(32, input.value.length + 2))}ch`;
    });
    input.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.key === 'Enter') {
        event.preventDefault();
        finish(input.value.trim(), false);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        finish(null, true);
      } else if (event.key === 'Tab') {
        finish(input.value.trim(), false);
      }
    });
    input.addEventListener('blur', (event) => {
      const next = event.relatedTarget;
      const nextKey = next && next.closest ? (next.closest('.chip') || {}).dataset : null;
      finish(input.value.trim(), false);
      if (nextKey && nextKey.key) {
        // The click that moved focus was swallowed by the re-render; replay it.
        setTimeout(() => {
          const target = document.querySelector(`[data-key="${nextKey.key}"]`);
          if (target) target.click();
        }, 0);
      }
    });

    input.focus();
    input.select();
  }

  function focusKey(key) {
    const target = document.querySelector(`[data-key="${key}"]`);
    if (target) target.focus();
  }

  /* ---------------------------------------------------------------- */
  /* chips                                                            */
  /* ---------------------------------------------------------------- */

  function chip(spec) {
    const classes = ['chip'];
    if (spec.cls) classes.push(spec.cls);
    if (spec.editable === false) classes.push('chip-readonly');
    if (spec.empty) classes.push('chip-empty');
    const el = h('span', {
      class: classes.filter(Boolean).join(' '),
      'data-key': spec.key,
      tabindex: spec.editable === false ? '-1' : '0',
      role: spec.editable === false ? 'text' : 'button',
      title: spec.title || '',
      'aria-label': spec.aria || spec.title || spec.text || L('chip.unnamed'),
      'aria-keyshortcuts': spec.editable === false ? undefined : 'Enter F2 Space',
    });
    el.textContent = spec.text === '' ? spec.placeholder || L('chip.empty') : spec.text;

    if (spec.editable !== false) {
      el.addEventListener('click', (event) => {
        event.stopPropagation();
        beginEdit(el, spec.key, spec.rawText !== undefined ? spec.rawText : spec.text, spec.commit);
      });
      el.addEventListener('keydown', (event) => {
        // Native buttons accept both Enter and Space; keep the chip equivalent.
        if (event.key === 'Enter' || event.key === 'F2' || event.key === ' ' || event.key === 'Spacebar') {
          event.preventDefault();
          event.stopPropagation();
          beginEdit(el, spec.key, spec.rawText !== undefined ? spec.rawText : spec.text, spec.commit);
        }
      });
    }
    return el;
  }

  /* ---------------------------------------------------------------- */
  /* prototype rendering                                              */
  /* ---------------------------------------------------------------- */

  function renderProto() {
    const proto = $('proto');
    proto.textContent = '';
    proto.classList.toggle('is-static', state.structureOnly);
    proto.classList.toggle('is-structured', !state.structureOnly && state.returnTypeReadonly);

    // Only declarations that cannot be mapped to source tokens at all fall
    // back to the static structure view.
    if (state.structureOnly) {
      proto.append(
        h('code', {
          class: 'proto-static',
          dir: 'ltr',
          text: state.structuredSignature || state.subtitle || '',
        }),
      );
      return;
    }

    const nameChip = chip({
      key: 'name',
      cls: 'chip-name',
      text: state.name,
      editable: state.canEditName,
      title: state.canEditName ? L('chip.functionNameTitle') : L('chip.constructorNameTitle'),
      aria: L('chip.functionNameAria', { name: state.name }),
      commit: (value) => {
        state.name = value;
        ctx.pushEdit();
      },
    });

    const returnChip = chip({
      key: 'rtype',
      cls: `chip-type chip-return ${state.returnType ? '' : 'chip-empty'}`,
      text: state.returnType,
      placeholder:
        state.style === 'ts' || state.style === 'py'
          ? L('chip.returnUndeclared')
          : L('chip.returnNone'),
      empty: !state.returnType,
      editable: state.hasReturnType && !state.returnTypeReadonly,
      title: state.returnTypeReadonly ? L('chip.returnReadonlyTitle') : L('chip.returnTitle'),
      aria: L('chip.returnAria', { type: state.returnType || L('chip.returnUndeclared') }),
      commit: (value) => {
        state.returnType = value;
        ctx.pushEdit();
      },
    });

    const paramsEl = h('span', { class: 'params' });
    const entries = ctx.displayEntries();
    entries.forEach((entry, index) => {
      if (index > 0) paramsEl.append(h('span', { class: 'comma', text: ',' }));
      paramsEl.append(
        entry.kind === 'draft' ? ctx.draftGroupEl(entry.draft, index) : ctx.groupEl(entry.param, index),
      );
    });
    if (entries.length === 0) {
      paramsEl.append(h('span', { class: 'proto-empty', text: L('proto.noParams') }));
    }

    // A function-pointer return type is read-only, but the name and parameters
    // still map back to exact tokens. Show the whole declaration above the
    // editable part instead of a return-type chip.
    if (state.returnTypeReadonly) {
      proto.append(
        h('code', {
          class: 'proto-source',
          dir: 'ltr',
          text: state.signatureAfter || state.structuredSignature || state.subtitle || '',
        }),
      );
      const editor = h('span', { class: 'proto-editor' });
      editor.append(
        nameChip,
        h('span', { class: 'paren', text: '(' }),
        paramsEl,
        h('span', { class: 'paren', text: ')' }),
      );
      const addInEditor = ctx.addParamButton();
      if (addInEditor) editor.append(addInEditor);
      proto.append(editor);
      return;
    }

    if (state.style === 'ts' || state.style === 'py') {
      append(proto, [nameChip, h('span', { class: 'paren', text: '(' })]);
    } else if (state.hasReturnType) {
      append(proto, [returnChip, nameChip, h('span', { class: 'paren', text: '(' })]);
    } else {
      append(proto, [nameChip, h('span', { class: 'paren', text: '(' })]);
    }

    proto.append(paramsEl, h('span', { class: 'paren', text: ')' }));
    const addButton = ctx.addParamButton();
    if (addButton) proto.append(addButton);

    if (state.style === 'ts') {
      // keep `: ReturnType` together when the prototype wraps
      proto.append(
        h('span', { class: 'tail' }, h('span', { class: 'paren', text: ':' }), returnChip),
      );
    } else if (state.style === 'py') {
      // keep `-> ReturnType` together when the prototype wraps
      proto.append(
        h('span', { class: 'tail' }, h('span', { class: 'paren', text: '->' }), returnChip),
      );
    }
  }

Object.assign(ctx, { beginEdit, focusKey, chip, renderProto });
