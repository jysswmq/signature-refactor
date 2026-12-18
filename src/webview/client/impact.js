/** Webview client module: impact. */
import { ctx, state, limitOf } from './context.js';
import { h, $, L } from './dom.js';

  /* ---------------------------------------------------------------- */
  /* messages / impact / summary                                      */
  /* ---------------------------------------------------------------- */

  function renderMessages() {
    const host = $('messages');
    host.textContent = '';
    for (const error of state.errors) {
      host.append(
        h(
          'div',
          { class: 'msg msg-error' },
          h('span', { class: 'msg-icon', text: '✕' }),
          h('span', { text: error.message || String(error) }),
        ),
      );
    }
    for (const warning of state.warnings) {
      const text = warning.message || (warning.key ? L(warning.key, warning.params) : String(warning));
      host.append(
        h(
          'div',
          { class: 'msg msg-warn' },
          h('span', { class: 'msg-icon', text: '!' }),
          h('span', { text }),
        ),
      );
    }
  }

  function confidenceBadge(id) {
    const level = state.callConfidence.get(Number(id));
    if (level !== 'semantic' && level !== 'unverified' && level !== 'mismatch') return null;
    return h('span', {
      class: `row-confidence is-${level}`,
      text: L(`impact.confidence.${level}`),
      title: L(`impact.confidence.${level}.title`),
    });
  }

  function renderImpact() {
    const body = $('impact-body');
    const focused = document.activeElement;
    const focusId =
      focused && focused.classList && focused.classList.contains('row-check')
        ? focused.dataset.callId
        : null;
    body.textContent = '';

    const rows = state.previews || [];
    const count = (key, status) =>
      state.stats && typeof state.stats[key] === 'number'
        ? state.stats[key]
        : rows.filter((row) => row.status === status).length;
    const changed = count('reorderedCalls', 'reordered');
    const renamed = count('renamedCalls', 'renamed');
    const skipped = count('skippedCalls', 'skipped');
    const excluded = count('excludedCalls', 'excluded');
    const total =
      state.stats && typeof state.stats.totalCalls === 'number'
        ? state.stats.totalCalls
        : rows.length;

    $('impact-count').textContent =
      total === 0
        ? L('impact.noCalls')
        : L('impact.countTotal', { total }) +
          (changed ? L('impact.countChanged', { changed }) : '') +
          (renamed ? L('impact.countRenamed', { renamed }) : '') +
          (excluded ? L('impact.countExcluded', { excluded }) : '') +
          (skipped ? L('impact.countSkipped', { skipped }) : '');

    if (rows.length === 0) {
      body.append(h('div', { class: 'empty', text: L('impact.empty') }));
      return;
    }

    const limit = limitOf(state.maxImpactItems);
    for (const row of rows.slice(0, limit)) {
      const statusClass =
        row.status === 'reordered'
          ? ''
          : row.status === 'skipped'
            ? ' is-skipped'
            : row.status === 'renamed'
              ? ' is-renamed'
              : row.status === 'excluded'
                ? ' is-excluded'
                : ' is-unchanged';
      const bodyCell = h('div', { class: 'row-body' });
      const badge = confidenceBadge(row.id);
      if (badge) bodyCell.append(badge);
      if (row.status === 'reordered' || row.status === 'renamed') {
        bodyCell.append(
          h('span', { class: 'row-before', text: row.before }),
          h('span', { class: 'row-arrow', text: '→' }),
          h('span', { class: 'row-after', text: row.after }),
        );
        if (row.status === 'renamed' && row.detail) {
          bodyCell.append(h('span', { class: 'row-note', text: row.detail }));
        }
      } else if (row.status === 'skipped' || row.status === 'excluded') {
        bodyCell.append(
          h('span', { class: 'row-before', text: row.before }),
          h('span', {
            class: 'row-note',
            text: `⚠ ${
              row.detail ||
              L(row.status === 'excluded' ? 'impact.excludedFallback' : 'impact.skippedFallback')
            }`,
          }),
        );
      } else {
        bodyCell.append(h('span', { class: 'row-before', text: row.before }));
      }

      const lineCell = h('div', { class: 'row-line' });
      const rowSelectable = row.selectable === true && Number.isInteger(Number(row.id));
      if (rowSelectable) {
        const checkbox = h('input', {
          type: 'checkbox',
          class: 'row-check',
          'data-call-id': String(row.id),
          'aria-label': L('impact.selectCallAria', {
            call: row.before,
            line: row.line,
          }),
          title: L('impact.selectCallAria', {
            call: row.before,
            line: row.line,
          }),
        });
        checkbox.checked = row.selected !== false;
        checkbox.addEventListener('change', () => toggleCallSite(row, checkbox));
        lineCell.append(checkbox);
      }
      lineCell.append(h('span', { class: 'row-line-label', text: `L${row.line}` }));

      body.append(
        h(
          'div',
          { class: `row${statusClass}`, role: 'listitem' },
          lineCell,
          bodyCell,
        ),
      );
    }

    if (rows.length > limit) {
      body.append(h('div', { class: 'empty', text: L('impact.more', { count: rows.length - limit }) }));
    }

    if (focusId !== null) {
      const next = body.querySelector(`.row-check[data-call-id="${focusId}"]`);
      if (next) next.focus();
    }
  }

  function toggleCallSite(row, checkbox) {
    if (!row.selectable) return;
    const id = Number(row.id);
    if (checkbox.checked) state.excludedCallIds.delete(id);
    else state.excludedCallIds.add(id);
    row.selected = checkbox.checked;
    const rowEl = checkbox.closest('.row');
    if (rowEl) rowEl.classList.toggle('is-excluded', !checkbox.checked);
    ctx.schedulePreview(0);
  }

Object.assign(ctx, { renderMessages, confidenceBadge, renderImpact, toggleCallSite });
