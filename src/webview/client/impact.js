/** Webview client module: impact. */
import { ctx, state, limitOf, remoteKey } from './context.js';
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

  function isSelectableCallRow(row) {
    return Boolean(row && row.selectable === true && Number.isInteger(Number(row.id)));
  }

  function confidenceBadge(id) {
    if (state.semanticCheck === 'off') return null;
    const level = state.callConfidence.get(Number(id));
    if (level !== 'semantic' && level !== 'unverified' && level !== 'mismatch') return null;
    return h('span', {
      class: `row-confidence is-${level}`,
      text: L(`impact.confidence.${level}`),
      title: L(`impact.confidence.${level}.title`),
    });
  }

  function sameSet(left, right) {
    if (left.size !== right.size) return false;
    for (const value of left) if (!right.has(value)) return false;
    return true;
  }

  /**
   * Recompute the auto-excluded sets from the stored confidence maps and the
   * active semantic mode. Manual exclusions live in separate sets, so leaving
   * `filter` releases only automatic exclusions.
   * @returns {boolean} whether the effective auto-exclusion sets changed
   */
  function refreshAutoExclusions() {
    const nextLocal = new Set();
    const nextRemote = new Set();
    if (state.semanticCheck === 'filter') {
      for (const [id, level] of state.callConfidence) {
        const numeric = Number(id);
        if (level === 'mismatch' && Number.isInteger(numeric)) nextLocal.add(numeric);
      }
      for (const [key, level] of state.remoteConfidence) {
        if (level === 'mismatch') nextRemote.add(key);
      }
    }
    const changed =
      !sameSet(state.autoExcludedCallIds, nextLocal) ||
      !sameSet(state.autoExcludedRemote, nextRemote);
    state.autoExcludedCallIds = nextLocal;
    state.autoExcludedRemote = nextRemote;
    return changed;
  }

  /**
   * Every selectable call site (local + remote) came back `unverified` from the
   * language server. Returns false while results are missing or while a remote
   * scan is still running.
   */
  function semanticUnverifiedNotice() {
    if (state.semanticCheck !== 'filter') return false;
    if (state.remote && state.remote.status === 'scanning') return false;
    const localSelectable = (state.previews || []).some((row) => isSelectableCallRow(row));
    for (const row of state.previews || []) {
      if (!isSelectableCallRow(row)) continue;
      if (!state.callConfidence.has(Number(row.id))) return false;
    }
    let remoteSelectable = false;
    for (const file of state.remoteFiles || []) {
      for (const row of Array.isArray(file.rows) ? file.rows : []) {
        if (row.kind === 'declaration' || row.kind === 'binding') continue;
        if (!isSelectableCallRow(row)) continue;
        remoteSelectable = true;
        if (!state.remoteConfidence.has(remoteKey(file.uid, row.id))) return false;
      }
    }
    if (!localSelectable && !remoteSelectable) return false;
    const totalCalls =
      state.stats && typeof state.stats.totalCalls === 'number' ? state.stats.totalCalls : 0;
    if (totalCalls > 0 && state.callConfidence.size === 0) return false;
    if (totalCalls > 0 && state.callConfidence.size < totalCalls) return false;
    const levels = [];
    for (const level of state.callConfidence.values()) levels.push(level);
    for (const level of state.remoteConfidence.values()) levels.push(level);
    if (levels.length === 0) return false;
    return levels.every((level) => level === 'unverified');
  }

  function hasLocalSelectableRow(rows) {
    return rows.some((row) => isSelectableCallRow(row));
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

    if (hasLocalSelectableRow(rows) && semanticUnverifiedNotice()) {
      body.append(
        h('div', {
          class: 'impact-note',
          'data-sr-note': 'semantic-unverified',
          role: 'note',
          text: L('impact.confidence.noServer'),
        }),
      );
    }

    const limit = limitOf(state.maxImpactItems);
    for (const row of rows.slice(0, limit)) {
      const selectable = isSelectableCallRow(row);
      const id = selectable ? Number(row.id) : -1;
      const autoExcluded =
        selectable && state.semanticCheck === 'filter' && state.autoExcludedCallIds.has(id);
      const manuallyExcluded = selectable && state.excludedCallIds.has(id);
      const effectiveStatus =
        autoExcluded || manuallyExcluded ? 'excluded' : row.status;
      const statusClass =
        effectiveStatus === 'reordered'
          ? ''
          : effectiveStatus === 'skipped'
            ? ' is-skipped'
            : effectiveStatus === 'renamed'
              ? ' is-renamed'
              : effectiveStatus === 'excluded'
                ? ' is-excluded'
                : ' is-unchanged';
      const bodyCell = h('div', { class: 'row-body' });
      const badge = confidenceBadge(row.id);
      if (badge) bodyCell.append(badge);
      if (effectiveStatus === 'reordered' || effectiveStatus === 'renamed') {
        bodyCell.append(
          h('span', { class: 'row-before', text: row.before }),
          h('span', { class: 'row-arrow', text: '→' }),
          h('span', { class: 'row-after', text: row.after }),
        );
        if (effectiveStatus === 'renamed' && row.detail) {
          bodyCell.append(h('span', { class: 'row-note', text: row.detail }));
        }
      } else if (effectiveStatus === 'skipped' || effectiveStatus === 'excluded') {
        const detail = autoExcluded
          ? L('impact.confidence.autoExcluded')
          : row.detail ||
            L(
              effectiveStatus === 'excluded'
                ? 'impact.excludedFallback'
                : 'impact.skippedFallback',
            );
        bodyCell.append(
          h('span', { class: 'row-before', text: row.before }),
          h('span', { class: 'row-note', text: `⚠ ${detail}` }),
        );
      } else {
        bodyCell.append(h('span', { class: 'row-before', text: row.before }));
      }

      const lineCell = h('div', { class: 'row-line' });
      if (selectable) {
        const aria = autoExcluded
          ? L('impact.confidence.autoExcludedAria', { call: row.before, line: row.line })
          : L('impact.selectCallAria', { call: row.before, line: row.line });
        const checkbox = h('input', {
          type: 'checkbox',
          class: 'row-check',
          'data-call-id': String(row.id),
          'aria-label': aria,
          title: aria,
        });
        checkbox.checked = !autoExcluded && !manuallyExcluded;
        if (autoExcluded) checkbox.disabled = true;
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
    if (!row || row.selectable !== true) return;
    const id = Number(row.id);
    if (!Number.isInteger(id)) return;
    if (state.semanticCheck === 'filter' && state.autoExcludedCallIds.has(id)) {
      checkbox.checked = false;
      return;
    }
    if (checkbox.checked) state.excludedCallIds.delete(id);
    else state.excludedCallIds.add(id);
    row.selected = checkbox.checked;
    const rowEl = checkbox.closest('.row');
    if (rowEl) rowEl.classList.toggle('is-excluded', !checkbox.checked);
    ctx.schedulePreview(0);
  }

Object.assign(ctx, {
  renderMessages,
  confidenceBadge,
  renderImpact,
  toggleCallSite,
  refreshAutoExclusions,
  semanticUnverifiedNotice,
});
