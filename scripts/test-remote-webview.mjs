/**
 * Headless UI test for the project layer (calls in other workspace files).
 *
 *   node scripts/test-remote-webview.mjs
 *
 * Boots `media/panel.js` in a headless Chromium browser and drives the `remote` /
 * `remoteConfidence` / `validation` messages directly: scan states, per-file
 * select-all checkboxes, per-call checkboxes, remote confidence badges, the
 * diff/apply payloads and the summary. Skips (exit 0) locally when no browser
 * is found; fails on CI.
 */

import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { renderHtml } from '../src/webview/html.js';
import { getStrings } from '../src/i18n.js';
import { analyzeAt } from '../src/core/signature.js';
import { createUiProfile, createUiWorkdir, headlessBrowserArgs, requireUiBrowser } from './ui-browser.mjs';

const root = resolve(import.meta.dirname, '..');
const outDir = createUiWorkdir('remote-ui');

const browser = requireUiBrowser('remote-ui');
const profile = createUiProfile('remote-ui');

const nonce = 'remoteuitest-nonce-0123456789';
const source = 'int combine(int a, int b) {\n  return a;\n}\n';
const analysis = analyzeAt(source, source.indexOf('combine') + 3, 'cpp');
if (!analysis.ok) throw new Error('remote UI fixture must parse');

const state = {
  langLabel: 'C++',
  style: analysis.model.style,
  returnTypePosition: analysis.model.returnTypePosition,
  syntax: analysis.model.syntax,
  canEditName: true,
  hasReturnType: true,
  returnTypeReadonly: false,
  reorderEnabled: true,
  name: analysis.model.name,
  returnType: analysis.model.returnType.text,
  params: analysis.model.params.map((param) => ({
    id: param.index,
    name: param.name,
    type: param.type,
    mode: param.mode,
    variadic: param.variadic,
    optional: param.optional,
    defaultValue: param.defaultValue,
    nameEditable: true,
    typeEditable: true,
    canExtractTypedef: false,
    canDelete: false,
  })),
  longPressMs: 120,
  maxImpactItems: 20,
  fileLine: 'src/remote-demo.cpp:1',
  subtitle: 'src/remote-demo.cpp:1 · int combine(int a, int b)',
  previews: [],
  warnings: [],
  structure: null,
  structureEnabled: false,
  structureOpen: false,
  structureForced: false,
  structureOnly: false,
  structuredSignature: '',
  remote: { status: 'scanning' },
  ui: {
    locale: 'en',
    strings: getStrings('en'),
    fontFamily: '',
    fontSize: 13,
    codeFontFamily: '',
    codeFontSize: 0,
    colorTheme: 'auto',
    accentColor: '',
    groupBorderColor: '',
    longPressMs: 120,
    maxImpactItems: 20,
  },
};

const html = renderHtml({
  cspSource: pathToFileURL(root).toString(),
  nonce,
  cssUri: pathToFileURL(resolve(root, 'media/panel.css')).toString(),
  jsUri: pathToFileURL(resolve(root, 'media/panel.js')).toString(),
  state,
});

const harness = `<script nonce="${nonce}">
window.__sent = [];
window.acquireVsCodeApi = function () {
  return {
    postMessage: function (message) {
      window.__sent.push(message);
    },
  };
};
window.__checks = [];
function check(name, condition, detail) {
  window.__checks.push({ name: name, ok: !!condition, detail: detail === undefined ? '' : String(detail) });
}
function wait(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }
function send(message) { window.postMessage(message, '*'); }
function text(id) { var el = document.getElementById(id); return el ? el.textContent : ''; }
function lastSent(type) {
  var list = window.__sent.filter(function (message) { return message.type === type; });
  return list.length ? list[list.length - 1] : null;
}

var READY_FILES = [
  {
    uid: 'file:///ws/use.cpp',
    file: '/ws/use.cpp',
    rows: [
      { id: 0, line: 2, selected: true, selectable: false, status: 'unchanged', before: 'combine(5, 6)' },
      { id: 1, line: 3, selected: true, selectable: false, status: 'unchanged', before: 'combine(7, 8)' },
    ],
  },
  {
    uid: 'file:///ws/other.cpp',
    file: '/ws/other.cpp',
    rows: [{ id: 0, line: 9, selected: true, selectable: false, status: 'unchanged', before: 'combine(1, 1)' }],
  },
];

var VALIDATION = {
  errors: [],
  warnings: [],
  previews: [{ id: 0, line: 6, selected: true, selectable: true, status: 'reordered', before: 'combine(1, 2)', after: 'combine(2, 1)' }],
  stats: { changed: true, totalCalls: 1, reorderedCalls: 1, renamedCalls: 0, skippedCalls: 0, excludedCalls: 0 },
  remoteFiles: [
    {
      uid: 'file:///ws/use.cpp',
      file: '/ws/use.cpp',
      sync: [
        {
          kind: 'binding',
          bindingKind: 'import',
          line: 1,
          status: 'changed',
          before: "import { combine } from './math'",
          after: "import { add } from './math'",
          detail: '',
        },
        {
          kind: 'declaration',
          line: 2,
          status: 'changed',
          before: 'combine(int a, int b)',
          after: 'combine(int b, int a)',
          detail: '',
        },
        {
          kind: 'declaration',
          line: 3,
          status: 'skipped',
          before: 'combine(int a)',
          after: 'combine(int a)',
          detail: 'signature differs from the active declaration',
        },
      ],
      rows: [
        { id: 0, line: 5, selected: true, selectable: true, status: 'reordered', before: 'combine(5, 6)', after: 'combine(6, 5)' },
        { id: 1, line: 6, selected: true, selectable: true, status: 'reordered', before: 'combine(7, 8)', after: 'combine(8, 7)' },
      ],
    },
    {
      uid: 'file:///ws/other.cpp',
      file: '/ws/other.cpp',
      rows: [
        { id: 0, line: 9, selected: true, selectable: false, status: 'skipped', before: 'combine(1, 1)', detail: 'function pointer callback' },
      ],
    },
  ],
  remoteStats: {
    files: 2,
    filesWithEdits: 1,
    sites: 3,
    reorderedCalls: 2,
    renamedCalls: 0,
    skippedCalls: 1,
    excludedCalls: 0,
    syncedDeclarations: 1,
    syncedBindings: 1,
    changed: true,
  },
};

window.addEventListener('load', async function () {
  try {
    const sent = window.__sent;
    const section = document.getElementById('remote');

    check('the remote section exists', !!section);
    check('the remote section is visible while scanning', section && section.hidden === false);
    check('boot reports the scanning state', section && section.classList.contains('is-scanning'));
    check('scanning text is shown', text('remote-body').includes('Scanning the workspace'), text('remote-body'));

    send({
      type: 'remote',
      payload: {
        status: 'ready',
        files: READY_FILES,
        stats: { files: 2, filesWithEdits: 0, sites: 3, reorderedCalls: 0, renamedCalls: 0, skippedCalls: 0, excludedCalls: 0, changed: false },
        scannedFiles: 12,
        candidateFiles: 3,
        totalSites: 3,
        truncated: false,
      },
    });
    await wait(40);

    check('one group per remote file', document.querySelectorAll('#remote-body .remote-file').length === 2, document.querySelectorAll('#remote-body .remote-file').length);
    check('the file label is shown', text('remote-body').includes('/ws/use.cpp'), text('remote-body'));
    check('the head count includes files and calls', text('remote-count') === '2 file(s) · 3 call(s)', text('remote-count'));
    check('identity rows expose no checkboxes', document.querySelectorAll('#remote-body .row-check').length === 0, document.querySelectorAll('#remote-body .row-check').length);
    check('the heuristic banner is visible', document.getElementById('remote-banner').hidden === false);
    check('the banner explains name + arity matching', text('remote-banner').includes('name and argument count'), text('remote-banner'));

    send({ type: 'validation', payload: VALIDATION });
    await wait(40);

    check('reordered remote rows show before → after', text('remote-body').includes('combine(6, 5)') && text('remote-body').includes('combine(8, 7)'), text('remote-body'));
    check('a skipped remote row keeps its note', text('remote-body').includes('function pointer callback'), text('remote-body'));
    check('sync rows render for declarations and import/export bindings', document.querySelectorAll('#remote-body .row-sync').length === 3, document.querySelectorAll('#remote-body .row-sync').length);
    check('sync rows show kind pills', !!document.querySelector('#remote-body .row-kind.is-binding') && !!document.querySelector('#remote-body .row-kind.is-declaration'));
    check('a changed binding row shows before → after', text('remote-body').includes("import { combine } from './math'") && text('remote-body').includes("import { add } from './math'"), text('remote-body'));
    check('a changed declaration row shows before → after', text('remote-body').includes('combine(int a, int b)') && text('remote-body').includes('combine(int b, int a)'), text('remote-body'));
    check('a skipped sync row keeps its detail', text('remote-body').includes('signature differs from the active declaration'), text('remote-body'));
    check('sync rows expose no checkboxes', document.querySelector('#remote-body .row-sync .row-check') === null, 'sync rows must stay non-selectable');
    check('file headers combine linked items and calls', text('remote-body').includes('3 linked item(s) · 2 call(s)'), text('remote-body'));
    check('the remote count includes linked items', text('remote-count') === '2 file(s) · 3 call(s) · 3 linked', text('remote-count'));
    check('selectable rows get checkboxes plus one select-all per file', document.querySelectorAll('#remote-body .row-check').length === 3, document.querySelectorAll('#remote-body .row-check').length);
    var fileCheck = document.querySelector('#remote-body .remote-file-check');
    check('the select-all box starts checked', !!fileCheck && fileCheck.checked === true);
    check('the select-all box names its file', !!fileCheck && fileCheck.getAttribute('aria-label').includes('/ws/use.cpp'), fileCheck && fileCheck.getAttribute('aria-label'));
    check('row checkboxes carry line context', !!document.querySelector('#remote-body .row-check[data-remote-id="0"]') && document.querySelector('#remote-body .row-check[data-remote-id="0"]').title.includes('line 5'), document.querySelector('#remote-body .row-check[data-remote-id="0"]') && document.querySelector('#remote-body .row-check[data-remote-id="0"]').title);
    check('the summary mentions the other file', text('summary').includes('edits in 1 other file'), text('summary'));
    check('the summary mentions synced declarations and bindings', text('summary').includes('1 cross-file declaration(s)') && text('summary').includes('1 cross-file import/export binding(s)'), text('summary'));
    check('apply becomes available with our validation', document.getElementById('apply').disabled === false);

    fileCheck.click();
    await wait(60);
    check('unchecking the file unchecks both rows', document.querySelectorAll('#remote-body .row.is-excluded').length === 2, document.querySelectorAll('#remote-body .row.is-excluded').length);
    check('the select-all box is unchecked', document.querySelector('#remote-body .remote-file-check').checked === false);
    var firstPreview = lastSent('preview');
    check('the preview carries both remote exclusions', firstPreview && firstPreview.excludedRemote.length === 2, firstPreview && JSON.stringify(firstPreview.excludedRemote));
    check('exclusions use the {file,id} shape', firstPreview && firstPreview.excludedRemote.every(function (entry) { return typeof entry.file === 'string' && typeof entry.id === 'number'; }), firstPreview && JSON.stringify(firstPreview.excludedRemote));

    var rowCheck = document.querySelector('#remote-body .row-check[data-remote-id="0"]');
    rowCheck.click();
    await wait(60);
    check('re-checking one row leaves one exclusion', lastSent('preview').excludedRemote.length === 1, JSON.stringify(lastSent('preview').excludedRemote));
    check('the file box becomes indeterminate', document.querySelector('#remote-body .remote-file-check').indeterminate === true);
    check('the re-checked row is no longer marked excluded', document.querySelectorAll('#remote-body .row.is-excluded').length === 1, document.querySelectorAll('#remote-body .row.is-excluded').length);

    // The host echoes the selection back in the next validation.
    var echoed = JSON.parse(JSON.stringify(VALIDATION));
    echoed.remoteFiles[0].rows[0].selected = true;
    echoed.remoteFiles[0].rows[1].selected = false;
    echoed.remoteFiles[0].rows[1].status = 'excluded';
    echoed.remoteFiles[0].rows[1].after = 'combine(7, 8)';
    echoed.remoteStats.excludedCalls = 1;
    echoed.remoteStats.reorderedCalls = 1;
    send({ type: 'validation', payload: echoed });
    await wait(40);
    check('the echoed exclusion survives the next validation', document.querySelectorAll('#remote-body .row.is-excluded').length === 1, document.querySelectorAll('#remote-body .row.is-excluded').length);
    check('the file box stays indeterminate after the echo', document.querySelector('#remote-body .remote-file-check').indeterminate === true);

    send({
      type: 'remoteConfidence',
      payload: {
        items: [
          { file: 'file:///ws/use.cpp', id: 0, level: 'semantic' },
          { file: 'file:///ws/use.cpp', id: 1, level: 'mismatch' },
        ],
      },
    });
    await wait(40);
    check('semantic confidence reaches the remote row', !!document.querySelector('#remote-body .row-confidence.is-semantic'));
    check('mismatch confidence reaches the remote row', !!document.querySelector('#remote-body .row-confidence.is-mismatch'));
    check('remote badges do not leak into the local list', document.querySelectorAll('#impact-body .row-confidence').length === 0);

    var diffBefore = sent.length;
    document.getElementById('diff').click();
    await wait(40);
    var diffMessage = lastSent('diff');
    check('diff carries the remote exclusions', diffMessage && diffMessage.excludedRemote.length === 1, diffMessage && JSON.stringify(diffMessage.excludedRemote));
    check('diff was actually posted', sent.length === diffBefore + 1);

    document.getElementById('apply').click();
    await wait(40);
    var applyMessage = lastSent('apply');
    check('apply carries the remote exclusions', applyMessage && JSON.stringify(applyMessage.excludedRemote) === JSON.stringify([{ file: 'file:///ws/use.cpp', id: 1 }]), applyMessage && JSON.stringify(applyMessage.excludedRemote));
    check('apply enters the busy state', document.getElementById('status').classList.contains('is-busy'));

    document.getElementById('remote-head').click();
    check('the remote section can collapse', document.getElementById('remote-body').hidden === true);
    document.getElementById('remote-head').click();
    check('the remote section can expand again', document.getElementById('remote-body').hidden === false);

    send({ type: 'remote', payload: { status: 'unsupported', files: [], stats: null } });
    await wait(40);
    check('unsupported keeps the section visible', section.hidden === false);
    check('unsupported explains how to enable the scan', text('remote-body').includes('Open a folder or workspace'), text('remote-body'));
    check('unsupported clears the scan count', text('remote-count') === '', text('remote-count'));

    send({ type: 'remote', payload: { status: 'off', files: [], stats: null } });
    await wait(40);
    check('disabling the setting hides the section', section.hidden === true);

    var pre = document.createElement('pre');
    pre.id = 'out';
    pre.textContent = JSON.stringify({ checks: window.__checks, sent: sent });
    document.body.appendChild(pre);
  } catch (error) {
    var pre = document.createElement('pre');
    pre.id = 'out';
    pre.textContent = JSON.stringify({ error: String((error && error.stack) || error), checks: window.__checks, sent: window.__sent });
    document.body.appendChild(pre);
  }
});
</script>`;

const patched = html
  .replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, '')
  .replace('<script nonce="' + nonce + '" src=', harness + '\n<script nonce="' + nonce + '" src=');

const page = resolve(outDir, 'ui-remote-test.html');
writeFileSync(page, patched, 'utf8');

const result = spawnSync(
  browser,
  [...headlessBrowserArgs(profile), pathToFileURL(page).toString()],
  { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 120000 },
);

const dom = result.stdout || '';
const match = dom.match(/<pre id="out">([\s\S]*?)<\/pre>/);
if (!match) {
  console.error('[remote-ui] no result block found; browser output:');
  console.error((dom || result.stderr || '').slice(0, 2000));
  process.exit(1);
}

const decoded = match[1]
  .replace(/&quot;/g, '"')
  .replace(/&amp;/g, '&')
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&#39;/g, "'");
const payload = JSON.parse(decoded);

if (payload.error) {
  console.error(`[remote-ui] harness error: ${payload.error}`);
  for (const check of payload.checks || []) {
    console.error(`${check.ok ? '✔' : '✖'} ${check.name}`);
  }
  process.exit(1);
}

let failures = 0;
for (const check of payload.checks) {
  console.log(`${check.ok ? '✔' : '✖'} ${check.name}${check.ok ? '' : `  → ${check.detail}`}`);
  if (!check.ok) failures++;
}
console.log(`\n[remote-ui] ${payload.checks.length - failures}/${payload.checks.length} checks passed`);
if (failures > 0) process.exit(1);
