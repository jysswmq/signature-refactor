/**
 * Webview HTML shell. Everything dynamic is passed as JSON in a nonce-protected
 * bootstrap script and rendered client side with `textContent` only.
 *
 * Static labels carry `data-i18n*` attributes. The host renders them in the
 * current language, and `media/panel.js` can re-apply them in place when the
 * `signatureRefactor.language` setting changes while the panel is open.
 */

import { translate } from '../i18n.js';

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** JSON that is safe to inline inside a `<script>` tag. */
function safeJson(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * @param {Object} options
 * @param {string} options.cspSource
 * @param {string} options.nonce
 * @param {string} options.cssUri
 * @param {string} options.jsUri
 * @param {Object} options.state
 * @param {string} [options.title]
 */
export function renderHtml({ cspSource, nonce, cssUri, jsUri, state, title }) {
  const locale = state.ui && state.ui.locale === 'en' ? 'en' : 'zh-cn';
  const tr = (key, params) => translate(locale, key, params);
  const heading = tr('panel.heading');
  const htmlLang = locale === 'en' ? 'en' : 'zh-CN';

  return `<!doctype html>
<html lang="${htmlLang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${cspSource} data:; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; font-src ${cspSource};">
<title>${escapeHtml(title || tr('panel.htmlTitle'))}</title>
<link rel="stylesheet" href="${cssUri}">
</head>
<body>
<div class="app">
  <section class="card" id="panel-card" aria-labelledby="panel-heading">
    <div class="head">
      <div class="head-main">
        <h1 class="title" id="panel-heading"><span data-i18n="panel.heading">${escapeHtml(heading)}</span> <span class="badge">${escapeHtml(state.langLabel)}</span></h1>
        <div class="subtitle" id="subtitle">${escapeHtml(state.subtitle)}</div>
      </div>
      <button type="button" class="icon-btn" id="close" title="${escapeHtml(tr('panel.closeTitle'))}" aria-label="${escapeHtml(tr('panel.close'))}" aria-keyshortcuts="Escape" data-i18n-title="panel.closeTitle" data-i18n-aria-label="panel.close">×</button>
    </div>

    <div class="proto" id="proto" aria-label="${escapeHtml(tr('panel.prototypeAria'))}" data-i18n-aria-label="panel.prototypeAria"></div>
    <div class="proto-note" id="proto-note" hidden>${escapeHtml(tr('panel.readonlyNote'))}</div>

    <section class="tree" id="structure" hidden aria-labelledby="structure-head">
      <div class="tree-bar">
        <button type="button" class="tree-toggle" id="structure-head" aria-expanded="false" aria-controls="structure-body" aria-label="${escapeHtml(tr('tree.toggleAria'))}" data-i18n-aria-label="tree.toggleAria" aria-keyshortcuts="Enter Space">
          <span class="chev" aria-hidden="true">▾</span>
          <span class="tree-title" data-i18n="tree.title">${escapeHtml(tr('tree.title'))}</span>
          <span class="tree-count" id="structure-count"></span>
        </button>
        <button type="button" class="icon-btn tree-all" id="structure-all" title="${escapeHtml(tr('tree.expandAllAria'))}" aria-label="${escapeHtml(tr('tree.expandAllAria'))}" data-i18n-title="tree.expandAllAria" data-i18n-aria-label="tree.expandAllAria">⇕</button>
      </div>
      <div class="tree-body" id="structure-body" role="tree" aria-label="${escapeHtml(tr('tree.aria'))}" data-i18n-aria-label="tree.aria"></div>
    </section>

    <div class="hint" id="hints">
      <span><kbd data-i18n="panel.kbd.click">${escapeHtml(tr('panel.kbd.click'))}</kbd> <span data-i18n="panel.hint.editBox">${escapeHtml(tr('panel.hint.editBox'))}</span></span>
      <span><kbd data-i18n="panel.kbd.hold">${escapeHtml(tr('panel.kbd.hold'))}</kbd> <span data-i18n="panel.hint.dragGroup">${escapeHtml(tr('panel.hint.dragGroup'))}</span></span>
      <span><kbd data-i18n="panel.kbd.alt">${escapeHtml(tr('panel.kbd.alt'))}</kbd>+<kbd>←</kbd>/<kbd>→</kbd> <span data-i18n="panel.hint.moveGroup">${escapeHtml(tr('panel.hint.moveGroup'))}</span></span>
      <span><kbd data-i18n="panel.kbd.esc">${escapeHtml(tr('panel.kbd.esc'))}</kbd> <span data-i18n="panel.hint.cancel">${escapeHtml(tr('panel.hint.cancel'))}</span></span>
      <span><kbd data-i18n="panel.kbd.apply">${escapeHtml(tr('panel.kbd.apply'))}</kbd> <span data-i18n="panel.hint.apply">${escapeHtml(tr('panel.hint.apply'))}</span></span>
      <span id="hint-structure" hidden><kbd>Ctrl+Shift+R</kbd> <kbd>Ctrl+Shift+L</kbd> <span data-i18n="panel.hint.structure">${escapeHtml(tr('panel.hint.structure'))}</span></span>
    </div>

    <div class="legend" id="legend">
      <span class="legend-item"><span class="chip chip-type" data-i18n="panel.legend.type">${escapeHtml(tr('panel.legend.type'))}</span> <span data-i18n="panel.legend.typeHint">${escapeHtml(tr('panel.legend.typeHint'))}</span></span>
      <span class="legend-item"><span class="chip chip-name" data-i18n="panel.legend.name">${escapeHtml(tr('panel.legend.name'))}</span> <span data-i18n="panel.legend.nameHint">${escapeHtml(tr('panel.legend.nameHint'))}</span></span>
      <span class="legend-item"><span class="group"><span class="chip chip-type">int</span><span class="chip chip-name">a</span></span> <span data-i18n="panel.legend.dragHint">${escapeHtml(tr('panel.legend.dragHint'))}</span></span>
    </div>

    <div class="messages" id="messages" role="alert" aria-live="polite" aria-atomic="false"></div>

    <div class="impact" id="impact" data-open="true">
      <div class="impact-head" id="impact-head" role="button" tabindex="0" aria-expanded="true" aria-controls="impact-body" aria-label="${escapeHtml(tr('panel.impact.toggleAria'))}" data-i18n-aria-label="panel.impact.toggleAria" aria-keyshortcuts="Enter Space">
        <span class="chev" aria-hidden="true">▾</span>
        <span data-i18n="panel.impact.title">${escapeHtml(tr('panel.impact.title'))}</span>
        <span class="impact-count" id="impact-count"></span>
      </div>
      <div class="impact-body" id="impact-body" role="list"></div>
    </div>

    <section class="impact" id="remote" data-open="true" hidden aria-labelledby="remote-head">
      <div class="impact-head" id="remote-head" role="button" tabindex="0" aria-expanded="true" aria-controls="remote-body" aria-label="${escapeHtml(tr('impact.remote.toggleAria'))}" data-i18n-aria-label="impact.remote.toggleAria" aria-keyshortcuts="Enter Space">
        <span class="chev" aria-hidden="true">▾</span>
        <span data-i18n="impact.remote.title">${escapeHtml(tr('impact.remote.title'))}</span>
        <span class="impact-count" id="remote-count"></span>
      </div>
      <div class="impact-banner" id="remote-banner" hidden></div>
      <div class="impact-body" id="remote-body" role="list"></div>
    </section>

    <div class="summary" id="summary" role="status" aria-live="polite"></div>
    <div class="status" id="status" role="status" aria-live="polite"></div>

    <div class="foot">
      <button type="button" class="btn btn-secondary" id="diff" disabled title="${escapeHtml(tr('panel.diffTitle'))}" data-i18n="panel.diff" data-i18n-title="panel.diffTitle">${escapeHtml(tr('panel.diff'))}</button>
      <button type="button" class="btn btn-secondary" id="cancel" data-i18n="panel.cancel">${escapeHtml(tr('panel.cancel'))}</button>
      <button type="button" class="btn btn-primary" id="apply" disabled data-i18n="panel.apply" aria-describedby="summary">${escapeHtml(tr('panel.apply'))}</button>
    </div>

    <span class="sr-only" id="edit-help" data-i18n="panel.sr.editHelp">${escapeHtml(tr('panel.sr.editHelp'))}</span>
  </section>
</div>

<script nonce="${nonce}" id="bootstrap" type="application/json">${safeJson(state)}</script>
<script nonce="${nonce}" src="${jsUri}"></script>
</body>
</html>`;
}
