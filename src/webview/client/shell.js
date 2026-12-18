/** Webview client module: shell. */
import { ctx, state } from './context.js';
import { h, $, L } from './dom.js';

  function renderStatus() {
    const status = $('status');
    status.textContent = '';
    status.classList.toggle('is-visible', state.busy);
    status.classList.toggle('is-busy', state.busy);
    $('panel-card').setAttribute('aria-busy', state.busy ? 'true' : 'false');
    if (!state.busy) return;
    status.append(h('span', { class: 'spinner', 'aria-hidden': 'true' }), L('panel.applying'));
  }

  function renderButtons() {
    const apply = $('apply');
    const diff = $('diff');
    const hasErrors = state.errors.length > 0;
    const changed = Boolean((state.stats && state.stats.changed) || ctx.remoteChanged());
    apply.disabled = state.busy || hasErrors || !changed || state.structureOnly;
    apply.title = state.structureOnly
      ? L('summary.structureOnly')
      : state.busy
        ? L('panel.applying')
        : hasErrors
          ? L('apply.errors')
          : changed
            ? L('apply.ready')
            : L('apply.none');

    diff.disabled = state.busy || hasErrors || !changed || state.structureOnly;
    diff.title = state.structureOnly
      ? L('summary.structureOnly')
      : state.busy
        ? L('panel.applying')
        : hasErrors
          ? L('apply.errors')
          : changed
            ? L('panel.diffTitle')
            : L('apply.none');
  }

  function setBusy(value) {
    state.busy = Boolean(value);
    renderButtons();
    renderStatus();
  }

  function render() {
    ctx.renderProto();
    const note = $('proto-note');
    if (state.structureOnly) {
      note.hidden = false;
      note.textContent = L('panel.readonlyNote');
    } else if (state.returnTypeReadonly) {
      note.hidden = false;
      note.textContent = L('panel.returnTypeReadonlyNote');
    } else {
      note.hidden = true;
      note.textContent = '';
    }
    $('hints').hidden = state.structureOnly;
    $('legend').hidden = state.structureOnly;
    ctx.renderStructure();
    ctx.renderMessages();
    ctx.renderImpact();
    ctx.renderRemote();
    ctx.renderSummary();
    renderButtons();
    renderStatus();
    if (state.focusKey) {
      const key = state.focusKey;
      state.focusKey = null;
      ctx.focusKey(key);
    }
  }

Object.assign(ctx, { renderStatus, renderButtons, setBusy, render });
