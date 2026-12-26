/** Webview client module: remote. */
import { ctx, state, REMOTE_SEP, remoteKey } from './context.js';
import { h, $, L } from './dom.js';

  /* ---------------------------------------------------------------- */
  /* project layer: calls in other files                              */
  /* ---------------------------------------------------------------- */

  function remoteConfidenceBadge(uid, id) {
    if (state.semanticCheck === 'off') return null;
    const level = state.remoteConfidence.get(remoteKey(uid, id));
    if (level !== 'semantic' && level !== 'unverified' && level !== 'mismatch') return null;
    return h('span', {
      class: `row-confidence is-${level}`,
      text: L(`impact.confidence.${level}`),
      title: L(`impact.confidence.${level}.title`),
    });
  }

  function remoteRowEl(file, row) {
    const isSync = row.kind === 'declaration' || row.kind === 'binding';
    const id = Number(row.id);
    const selectable = !isSync && row.selectable === true && Number.isInteger(id);
    const key = isSync
      ? `${file.uid}${REMOTE_SEP}sync:${row.kind}:${row.line}`
      : remoteKey(file.uid, id);
    const autoExcluded =
      selectable && state.semanticCheck === 'filter' && state.autoExcludedRemote.has(key);
    const manuallyExcluded = selectable && state.excludedRemote.has(key);
    const excluded = manuallyExcluded || autoExcluded;
    const status = excluded ? 'excluded' : row.status;
    const statusClass =
      status === 'reordered' || status === 'changed'
        ? isSync
          ? ' is-changed'
          : ''
        : status === 'skipped'
          ? ' is-skipped'
          : status === 'renamed'
            ? ' is-renamed'
            : status === 'excluded'
              ? ' is-excluded'
              : ' is-unchanged';

    const lineCell = h('div', { class: 'row-line' });
    if (selectable) {
      const callAria = autoExcluded
        ? L('impact.confidence.autoExcludedAria', { call: row.before, line: row.line })
        : L('impact.remote.selectCallAria', { file: file.file, line: row.line });
      const checkbox = h('input', {
        type: 'checkbox',
        class: 'row-check',
        'data-remote-file': file.uid,
        'data-remote-id': String(id),
        'aria-label': callAria,
        title: callAria,
      });
      checkbox.checked = !excluded;
      if (autoExcluded) checkbox.disabled = true;
      checkbox.addEventListener('change', () => toggleRemoteRow(file, row, checkbox.checked));
      lineCell.append(checkbox);
    }
    lineCell.append(h('span', { class: 'row-line-label', text: `L${row.line}` }));

    const bodyCell = h('div', { class: 'row-body' });
    if (isSync) {
      bodyCell.append(
        h('span', {
          class: `row-kind is-${row.kind}`,
          text: L(`impact.remote.kind.${row.kind}`),
        }),
      );
    }
    const badge = isSync ? null : remoteConfidenceBadge(file.uid, id);
    if (badge) bodyCell.append(badge);
    if (status === 'reordered' || status === 'renamed' || status === 'changed') {
      bodyCell.append(
        h('span', { class: 'row-before', text: row.before }),
        h('span', { class: 'row-arrow', text: '→' }),
        h('span', { class: 'row-after', text: row.after }),
      );
      if (status === 'renamed' && row.detail) {
        bodyCell.append(h('span', { class: 'row-note', text: row.detail }));
      }
    } else if (status === 'skipped' || status === 'excluded') {
      const detail = autoExcluded
        ? L('impact.confidence.autoExcluded')
        : row.detail ||
          L(status === 'excluded' ? 'impact.excludedFallback' : 'impact.skippedFallback');
      bodyCell.append(
        h('span', { class: 'row-before', text: row.before }),
        h('span', {
          class: 'row-note',
          text: `⚠ ${detail}`,
        }),
      );
    } else {
      bodyCell.append(h('span', { class: 'row-before', text: row.before }));
    }

    return h(
      'div',
      {
        class: `row${statusClass}${isSync ? ' row-sync' : ''}`,
        role: 'listitem',
        'data-remote-row': key,
      },
      lineCell,
      bodyCell,
    );
  }

  function isRemoteRowSelectable(file, row) {
    if (row.kind === 'declaration' || row.kind === 'binding') return false;
    if (row.selectable !== true) return false;
    const id = Number(row.id);
    if (!Number.isInteger(id)) return false;
    const key = remoteKey(file.uid, id);
    return !(state.semanticCheck === 'filter' && state.autoExcludedRemote.has(key));
  }

  function remoteFileEl(file) {
    const rows = Array.isArray(file.rows) ? file.rows : [];
    const syncRows = Array.isArray(file.sync) ? file.sync : [];
    // Select-all boxes only count selectable rows that are not auto-excluded.
    const selectable = rows.filter((row) => isRemoteRowSelectable(file, row));
    const head = h('div', { class: 'remote-file-head' });
    if (selectable.length > 0) {
      const chosen = selectable.filter(
        (row) => !state.excludedRemote.has(remoteKey(file.uid, row.id)),
      ).length;
      const aria = L('impact.remote.selectFileAria', { file: file.file });
      const check = h('input', {
        type: 'checkbox',
        class: 'row-check remote-file-check',
        'data-remote-file': file.uid,
        'aria-label': aria,
        title: aria,
      });
      check.checked = chosen === selectable.length;
      check.indeterminate = chosen > 0 && chosen < selectable.length;
      check.addEventListener('change', () => toggleRemoteFile(file, check.checked));
      head.append(check);
    }
    head.append(h('span', { class: 'remote-file-name', title: file.file, text: file.file }));
    const callCount = L('impact.remote.fileCount', { count: rows.length });
    head.append(
      h('span', {
        class: 'remote-file-count',
        text:
          syncRows.length > 0
            ? `${L('impact.remote.syncFileCount', { count: syncRows.length })} · ${callCount}`
            : callCount,
      }),
    );

    const wrap = h('div', { class: 'remote-file', 'data-remote-uid': file.uid }, head);
    syncRows.forEach((row) => wrap.append(remoteRowEl(file, row)));
    rows.forEach((row) => wrap.append(remoteRowEl(file, row)));
    return wrap;
  }

  function restoreRemoteFocus(focus) {
    if (!focus || !focus.uid) return;
    const body = $('remote-body');
    const selector = focus.kind === 'file' ? '.remote-file-check' : '.row-check';
    const target = Array.from(body.querySelectorAll(selector)).find(
      (box) =>
        box.dataset.remoteFile === focus.uid &&
        (focus.kind === 'file' || box.dataset.remoteId === String(focus.id)),
    );
    if (target) target.focus();
  }

  function renderRemote() {
    const section = $('remote');
    const remote = state.remote || { status: 'off' };
    const visible = remote.status !== 'off';
    section.hidden = !visible;
    if (!visible) return;

    const open = state.remoteOpen !== false;
    section.dataset.open = String(open);
    $('remote-head').setAttribute('aria-expanded', String(open));
    const body = $('remote-body');
    body.hidden = !open;

    // Keep keyboard focus on the checkbox the user just toggled, even when a
    // validation round-trip re-renders the section.
    const active = document.activeElement;
    let focus = state.remoteFocus;
    if (
      !focus &&
      active &&
      body.contains(active) &&
      active.classList &&
      active.classList.contains('row-check')
    ) {
      focus = {
        kind: active.classList.contains('remote-file-check') ? 'file' : 'row',
        uid: active.dataset.remoteFile,
        id: active.dataset.remoteId,
      };
    }
    state.remoteFocus = null;

    const status = remote.status || 'off';
    const files = Array.isArray(state.remoteFiles) ? state.remoteFiles : [];
    const stats = state.remoteStats || {};
    const sites =
      typeof stats.sites === 'number'
        ? stats.sites
        : files.reduce((sum, file) => sum + (Array.isArray(file.rows) ? file.rows.length : 0), 0);
    const ready = status === 'ready';
    const syncTotal = files.reduce(
      (sum, file) => sum + (Array.isArray(file.sync) ? file.sync.length : 0),
      0,
    );

    $('remote-count').textContent =
      ready && files.length > 0
        ? syncTotal > 0
          ? `${L('impact.remote.count', { files: files.length, sites })} · ${L(
              'impact.remote.syncCount',
              { count: syncTotal },
            )}`
          : L('impact.remote.count', { files: files.length, sites })
        : '';
    const banner = $('remote-banner');
    banner.hidden = !(ready && files.length > 0);
    if (!banner.hidden) banner.textContent = L('impact.remote.banner');

    section.classList.toggle('is-scanning', status === 'scanning');
    body.textContent = '';

    if (status === 'scanning') {
      body.append(
        h(
          'div',
          { class: 'empty' },
          h('span', { class: 'spinner', 'aria-hidden': 'true' }),
          L('impact.remote.scanning'),
        ),
      );
      return;
    }
    if (status === 'unsupported') {
      body.append(h('div', { class: 'empty', text: L('impact.remote.unsupported') }));
      return;
    }
    if (status === 'error') {
      body.append(h('div', { class: 'empty', text: L('impact.remote.error') }));
      return;
    }
    if (files.length === 0) {
      body.append(h('div', { class: 'empty', text: L('impact.remote.empty') }));
      return;
    }

    const hasSelectable = files.some((file) =>
      (Array.isArray(file.rows) ? file.rows : []).some(
        (row) => row.selectable === true && Number.isInteger(Number(row.id)),
      ),
    );
    if (hasSelectable && ctx.semanticUnverifiedNotice()) {
      body.append(
        h('div', {
          class: 'impact-note',
          'data-sr-note': 'semantic-unverified',
          role: 'note',
          text: L('impact.confidence.noServer'),
        }),
      );
    }
    if (remote.truncated === true) {
      body.append(h('div', { class: 'impact-note', text: L('impact.remote.truncated') }));
    }
    for (const file of files) body.append(remoteFileEl(file));
    restoreRemoteFocus(focus);
  }

  function toggleRemoteRow(file, row, checked) {
    if (row.selectable !== true) return;
    const id = Number(row.id);
    if (!Number.isInteger(id)) return;
    const key = remoteKey(file.uid, id);
    if (state.semanticCheck === 'filter' && state.autoExcludedRemote.has(key)) {
      state.remoteFocus = { kind: 'row', uid: file.uid, id };
      renderRemote();
      return;
    }
    if (checked) state.excludedRemote.delete(key);
    else state.excludedRemote.add(key);
    row.selected = checked;
    state.remoteFocus = { kind: 'row', uid: file.uid, id };
    renderRemote();
    ctx.schedulePreview(0);
  }

  function toggleRemoteFile(file, checked) {
    const rows = Array.isArray(file.rows) ? file.rows : [];
    for (const row of rows) {
      if (!isRemoteRowSelectable(file, row)) continue;
      const key = remoteKey(file.uid, Number(row.id));
      if (checked) state.excludedRemote.delete(key);
      else state.excludedRemote.add(key);
      row.selected = checked;
    }
    state.remoteFocus = { kind: 'file', uid: file.uid };
    renderRemote();
    ctx.schedulePreview(0);
  }

  /**
   * The validation payload is authoritative for which remote rows exist. Keep
   * the manual exclusion set in sync without absorbing auto-excluded rows, and
   * drop ids that are no longer present.
   */
  function maintainRemoteExclusions() {
    const known = new Set();
    for (const file of state.remoteFiles) {
      for (const row of Array.isArray(file.rows) ? file.rows : []) {
        if (row.selectable !== true || !Number.isInteger(Number(row.id))) continue;
        const key = remoteKey(file.uid, row.id);
        known.add(key);
        const auto = state.autoExcludedRemote.has(key);
        if (row.selected === false) {
          if (!auto) state.excludedRemote.add(key);
        } else if (!auto) {
          state.excludedRemote.delete(key);
        }
      }
    }
    for (const key of Array.from(state.excludedRemote)) {
      if (!known.has(key)) state.excludedRemote.delete(key);
    }
  }

  function summaryParts(stats) {
    const parts = [];
    if (stats.nameChanged) parts.push(L('host.summary.name'));
    if (stats.returnTypeChanged) parts.push(L('host.summary.returnType'));
    if (stats.renamedParams) parts.push(L('host.summary.paramsRenamed', { count: stats.renamedParams }));
    if (stats.retypedParams) parts.push(L('host.summary.paramsRetyped', { count: stats.retypedParams }));
    if (stats.paramsRemoved) parts.push(L('host.summary.paramsRemoved', { count: stats.paramsRemoved }));
    if (stats.paramsAdded) parts.push(L('host.summary.paramsAdded', { count: stats.paramsAdded }));
    if (stats.paramOrderChanged) parts.push(L('host.summary.paramOrder'));
    if (stats.syncedDeclarations) parts.push(L('host.summary.syncedDeclarations', { count: stats.syncedDeclarations }));
    if (stats.reorderedCalls) parts.push(L('host.summary.callsReordered', { count: stats.reorderedCalls }));
    return parts;
  }

  function remoteChanged() {
    return Boolean(state.remoteStats && state.remoteStats.changed);
  }

  function renderSummary() {
    const stats = state.stats;
    const summary = $('summary');
    if (state.structureOnly) {
      summary.textContent = L('summary.structureOnly');
      return;
    }
    if (!stats) {
      summary.textContent = L('summary.hint');
      return;
    }
    if (!stats.changed && !remoteChanged()) {
      summary.textContent = L('summary.none');
      return;
    }
    const parts = summaryParts(stats);
    if (state.remoteStats && state.remoteStats.syncedDeclarations > 0) {
      parts.push(
        L('host.summary.remoteDeclarations', {
          count: state.remoteStats.syncedDeclarations,
        }),
      );
    }
    if (state.remoteStats && state.remoteStats.syncedBindings > 0) {
      parts.push(
        L('host.summary.remoteBindings', { count: state.remoteStats.syncedBindings }),
      );
    }
    if (state.remoteStats && state.remoteStats.filesWithEdits > 0) {
      parts.push(L('summary.remoteFiles', { files: state.remoteStats.filesWithEdits }));
    }
    summary.textContent = parts.length
      ? L('summary.prefix', { parts: parts.join(' · ') })
      : L('summary.none');
  }

Object.assign(ctx, { remoteConfidenceBadge, remoteRowEl, remoteFileEl, restoreRemoteFocus, renderRemote, toggleRemoteRow, toggleRemoteFile, maintainRemoteExclusions, summaryParts, remoteChanged, renderSummary });
