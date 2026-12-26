/**
 * Headless UI test for semantic-check modes (off / hint / filter).
 *
 *   node scripts/test-semantic-webview.mjs
 *
 * Boots `media/panel.js` in a headless Chromium browser and drives confidence,
 * validation, settings and checkbox interactions. Covers: hint never changes
 * selections, filter auto-unchecks/ locks mismatching call sites (local and
 * remote) with a visible reason and sends them in preview payloads, switching
 * back releases only automatic exclusions while manual exclusions survive, the
 * all-unverified notice, and `off` hiding every badge. Skips (exit 0) locally
 * when no browser is found; fails on CI.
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
const outDir = createUiWorkdir('semantic-ui');

const browser = requireUiBrowser('semantic-ui');
const profile = createUiProfile('semantic-ui');

const nonce = 'semanticuitest-nonce-0123456789';
const source = 'int combine(int a, int b) {\n  return a - b;\n}\n';
const analysis = analyzeAt(source, source.indexOf('combine') + 3, 'cpp');
if (!analysis.ok) throw new Error('semantic UI fixture must parse');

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
  semanticCheck: 'hint',
  fileLine: 'src/semantic-demo.cpp:1',
  subtitle: 'src/semantic-demo.cpp:1 · int combine(int a, int b)',
  previews: [],
  warnings: [],
  structure: null,
  structureEnabled: false,
  structureOpen: false,
  structureForced: false,
  structureOnly: false,
  structuredSignature: '',
  remote: { status: 'ready' },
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
    semanticCheck: 'hint',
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
function lastSent(type) {
  var list = window.__sent.filter(function (message) { return message.type === type; });
  return list.length ? list[list.length - 1] : null;
}
function countSent(type) {
  return window.__sent.filter(function (message) { return message.type === type; }).length;
}
function text(id) { var el = document.getElementById(id); return el ? el.textContent : ''; }
function localCheck(id) { return document.querySelector('#impact-body .row-check[data-call-id="' + id + '"]'); }
function remoteCheck(id) { return document.querySelector('#remote-body .row-check[data-remote-id="' + id + '"]'); }
function localRow(id) { var box = localCheck(id); return box ? box.closest('.row') : null; }
function remoteRow(id) { var box = remoteCheck(id); return box ? box.closest('.row') : null; }
function badges(scope) { return document.querySelectorAll(scope + ' .row-confidence'); }
function notice(scope) { return document.querySelector(scope + ' [data-sr-note="semantic-unverified"]'); }

function makeValidation() {
  return {
    errors: [],
    warnings: [],
    previews: [
      { id: 0, line: 6, selected: true, selectable: true, status: 'reordered', before: 'combine(1, 2)', after: 'combine(2, 1)' },
      { id: 1, line: 7, selected: true, selectable: true, status: 'reordered', before: 'combine(3, 4)', after: 'combine(4, 3)' },
    ],
    stats: {
      changed: true,
      totalCalls: 2,
      reorderedCalls: 2,
      renamedCalls: 0,
      skippedCalls: 0,
      excludedCalls: 0,
      nameChanged: false,
      returnTypeChanged: false,
      renamedParams: 0,
      retypedParams: 0,
      paramOrderChanged: true,
      editCount: 4,
    },
    remoteFiles: [
      {
        uid: 'file:///ws/use.ts',
        file: '/ws/use.ts',
        rows: [
          { id: 0, line: 5, selected: true, selectable: true, status: 'reordered', before: 'combine(5, 6)', after: 'combine(6, 5)' },
          { id: 1, line: 6, selected: true, selectable: true, status: 'reordered', before: 'combine(7, 8)', after: 'combine(8, 7)' },
          { id: 2, line: 8, selected: true, selectable: true, status: 'reordered', before: 'combine(9, 10)', after: 'combine(10, 9)' },
        ],
      },
    ],
    remoteStats: {
      files: 1,
      filesWithEdits: 1,
      sites: 3,
      reorderedCalls: 3,
      renamedCalls: 0,
      skippedCalls: 0,
      excludedCalls: 0,
      syncedDeclarations: 0,
      syncedBindings: 0,
      changed: true,
    },
  };
}

window.addEventListener('load', async function () {
  try {
    send({ type: 'validation', payload: makeValidation() });
    await wait(30);

    // ---------- hint: badges only, never changes selection ----------
    check('hint mode starts with both local checkboxes enabled and checked',
      localCheck(0) && !localCheck(0).disabled && localCheck(0).checked &&
      localCheck(1) && !localCheck(1).disabled && localCheck(1).checked);
    var previewsBeforeHint = countSent('preview');
    send({
      type: 'confidence',
      payload: { items: [{ id: 0, level: 'semantic' }, { id: 1, level: 'mismatch' }] },
    });
    send({
      type: 'remoteConfidence',
      payload: {
        items: [
          { file: 'file:///ws/use.ts', id: 0, level: 'semantic' },
          { file: 'file:///ws/use.ts', id: 1, level: 'mismatch' },
          { file: 'file:///ws/use.ts', id: 2, level: 'unverified' },
        ],
      },
    });
    await wait(40);
    check('hint shows local semantic and mismatch badges',
      !!localRow(0).querySelector('.row-confidence.is-semantic') &&
      !!localRow(1).querySelector('.row-confidence.is-mismatch'));
    check('hint shows remote semantic, mismatch and unverified badges',
      !!remoteRow(0).querySelector('.row-confidence.is-semantic') &&
      !!remoteRow(1).querySelector('.row-confidence.is-mismatch') &&
      !!remoteRow(2).querySelector('.row-confidence.is-unverified'));
    check('hint keeps every row selectable even when mismatch',
      !localCheck(1).disabled && localCheck(1).checked && !remoteCheck(1).disabled && remoteCheck(1).checked);
    check('hint does not auto-exclude or re-send preview', countSent('preview') === previewsBeforeHint, countSent('preview'));
    check('hint shows no all-unverified notice', !notice('#impact-body') && !notice('#remote-body'));

    // ---------- switch to filter: mismatches are unchecked and locked ----------
    send({ type: 'settings', payload: { semanticCheck: 'filter' } });
    await wait(40);
    var filterPreview = lastSent('preview');
    check('filter auto-unchecks and locks the local mismatch checkbox',
      localCheck(1).disabled === true && localCheck(1).checked === false, localCheck(1) && localCheck(1).outerHTML);
    check('filter leaves the local semantic row selectable',
      localCheck(0).disabled === false && localCheck(0).checked === true);
    check('filter marks the local mismatch row as excluded with a visible reason',
      localRow(1).classList.contains('is-excluded') &&
      localRow(1).textContent.includes('excluded by the semantic filter') &&
      !!localRow(1).querySelector('.row-confidence.is-mismatch'),
      localRow(1).textContent);
    check('locked local checkbox has a readable aria-label and title',
      localCheck(1).getAttribute('aria-label').includes('excluded and locked') &&
      localCheck(1).title.includes('line 7'),
      localCheck(1).getAttribute('aria-label'));
    check('filter auto-unchecks and locks the remote mismatch checkbox',
      remoteCheck(1).disabled === true && remoteCheck(1).checked === false &&
      remoteRow(1).classList.contains('is-excluded') &&
      remoteRow(1).textContent.includes('excluded by the semantic filter'),
      remoteRow(1).textContent);
    check('filter leaves remote semantic and unverified rows selectable',
      remoteCheck(0).disabled === false && remoteCheck(0).checked === true &&
      remoteCheck(2).disabled === false && remoteCheck(2).checked === true);
    check('filter preview payload contains the auto-excluded local call',
      !!filterPreview && JSON.stringify(filterPreview.excluded) === '[1]',
      filterPreview && JSON.stringify(filterPreview.excluded));
    check('filter preview payload contains the auto-excluded remote call',
      !!filterPreview && JSON.stringify(filterPreview.excludedRemote) === JSON.stringify([{ file: 'file:///ws/use.ts', id: 1 }]),
      filterPreview && JSON.stringify(filterPreview.excludedRemote));
    var fileCheck = document.querySelector('#remote-body .remote-file-check');
    check('file select-all counts only non-auto-excluded rows',
      !!fileCheck && fileCheck.checked === true && fileCheck.indeterminate === false,
      fileCheck && String(fileCheck.checked) + '/' + String(fileCheck.indeterminate));

    // manual exclusion stays manual; file checkbox becomes indeterminate over eligible rows
    remoteCheck(0).click();
    await wait(40);
    fileCheck = document.querySelector('#remote-body .remote-file-check');
    check('manually unchecking a remote row makes the file checkbox indeterminate',
      fileCheck.checked === false && fileCheck.indeterminate === true);
    var manualPreview = lastSent('preview');
    check('manual + auto remote exclusions are both sent',
      manualPreview && JSON.stringify(manualPreview.excludedRemote) === JSON.stringify([
        { file: 'file:///ws/use.ts', id: 0 },
        { file: 'file:///ws/use.ts', id: 1 },
      ]),
      manualPreview && JSON.stringify(manualPreview.excludedRemote));
    remoteCheck(0).click();
    await wait(40);
    check('re-checking the manual row restores the select-all box',
      document.querySelector('#remote-body .remote-file-check').checked === true &&
      document.querySelector('#remote-body .remote-file-check').indeterminate === false);

    // ---------- all unverified: release auto exclusions and show a notice ----------
    send({
      type: 'confidence',
      payload: { items: [{ id: 0, level: 'unverified' }, { id: 1, level: 'unverified' }] },
    });
    send({
      type: 'remoteConfidence',
      payload: {
        items: [
          { file: 'file:///ws/use.ts', id: 0, level: 'unverified' },
          { file: 'file:///ws/use.ts', id: 1, level: 'unverified' },
          { file: 'file:///ws/use.ts', id: 2, level: 'unverified' },
        ],
      },
    });
    await wait(50);
    check('all-unverified results release automatic exclusions',
      localCheck(1).disabled === false && localCheck(1).checked === true &&
      remoteCheck(1).disabled === false && remoteCheck(1).checked === true);
    var unverifiedPreview = lastSent('preview');
    check('released auto exclusions trigger a fresh preview without them',
      unverifiedPreview && JSON.stringify(unverifiedPreview.excluded) === '[]' &&
      JSON.stringify(unverifiedPreview.excludedRemote) === '[]',
      unverifiedPreview && JSON.stringify({ local: unverifiedPreview.excluded, remote: unverifiedPreview.excludedRemote }));
    check('all-unverified notice appears in the impact and remote sections',
      !!notice('#impact-body') &&
      notice('#impact-body').textContent.includes('language server returned no definitions') &&
      !!notice('#remote-body') &&
      notice('#remote-body').textContent.includes('language server returned no definitions'),
      text('impact-body') + ' || ' + text('remote-body'));

    // Any semantic or mismatch result hides the notice.
    send({
      type: 'remoteConfidence',
      payload: {
        items: [
          { file: 'file:///ws/use.ts', id: 0, level: 'semantic' },
          { file: 'file:///ws/use.ts', id: 1, level: 'unverified' },
          { file: 'file:///ws/use.ts', id: 2, level: 'unverified' },
        ],
      },
    });
    await wait(40);
    check('a semantic result hides the all-unverified notice',
      !notice('#impact-body') && !notice('#remote-body'));

    // ---------- manual exclusions survive switching modes; auto ones do not ----------
    send({
      type: 'confidence',
      payload: { items: [{ id: 0, level: 'semantic' }, { id: 1, level: 'mismatch' }] },
    });
    send({
      type: 'remoteConfidence',
      payload: {
        items: [
          { file: 'file:///ws/use.ts', id: 0, level: 'semantic' },
          { file: 'file:///ws/use.ts', id: 1, level: 'mismatch' },
          { file: 'file:///ws/use.ts', id: 2, level: 'unverified' },
        ],
      },
    });
    await wait(50);
    check('filter re-locks mismatch rows after a fresh result',
      localCheck(1).disabled === true && remoteCheck(1).disabled === true);

    localCheck(0).click();
    remoteCheck(0).click();
    await wait(40);
    check('manual exclusions combine with auto exclusions in filter mode',
      JSON.stringify(lastSent('preview').excluded) === '[0,1]' &&
      JSON.stringify(lastSent('preview').excludedRemote) === JSON.stringify([
        { file: 'file:///ws/use.ts', id: 0 },
        { file: 'file:///ws/use.ts', id: 1 },
      ]),
      JSON.stringify(lastSent('preview')));

    send({ type: 'settings', payload: { semanticCheck: 'hint' } });
    await wait(40);
    var hintPreview = lastSent('preview');
    check('switching back to hint unlocks auto-excluded rows',
      localCheck(1).disabled === false && localCheck(1).checked === true &&
      remoteCheck(1).disabled === false && remoteCheck(1).checked === true);
    check('switching back to hint keeps manual exclusions',
      localCheck(0).checked === false && remoteCheck(0).checked === false &&
      localRow(0).classList.contains('is-excluded') && remoteRow(0).classList.contains('is-excluded'));
    check('hint payload drops only the auto exclusions',
      hintPreview && JSON.stringify(hintPreview.excluded) === '[0]' &&
      JSON.stringify(hintPreview.excludedRemote) === JSON.stringify([{ file: 'file:///ws/use.ts', id: 0 }]),
      hintPreview && JSON.stringify({ local: hintPreview.excluded, remote: hintPreview.excludedRemote }));
    check('badges remain visible in hint mode',
      badges('#impact-body').length === 2 && badges('#remote-body').length === 3);

    // ---------- off: no badges, no notices, no auto locks ----------
    send({ type: 'settings', payload: { semanticCheck: 'off' } });
    await wait(40);
    check('off hides every confidence badge', badges('#impact-body').length === 0 && badges('#remote-body').length === 0);
    check('off hides the all-unverified notices', !notice('#impact-body') && !notice('#remote-body'));
    check('off leaves manual exclusions intact and no auto locks',
      localCheck(1).disabled === false && localCheck(1).checked === true &&
      localCheck(0).checked === false && remoteCheck(0).checked === false && remoteCheck(1).checked === true);
    send({
      type: 'confidence',
      payload: { items: [{ id: 0, level: 'semantic' }, { id: 1, level: 'mismatch' }] },
    });
    send({
      type: 'remoteConfidence',
      payload: { items: [{ file: 'file:///ws/use.ts', id: 0, level: 'mismatch' }] },
    });
    await wait(40);
    check('confidence messages are ignored while off',
      badges('#impact-body').length === 0 && badges('#remote-body').length === 0 &&
      localCheck(1).disabled === false && remoteCheck(0).disabled === false);

    var pre = document.createElement('pre');
    pre.id = 'out';
    pre.textContent = JSON.stringify({ checks: window.__checks, sent: window.__sent });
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

const page = resolve(outDir, 'ui-semantic-test.html');
writeFileSync(page, patched, 'utf8');

const result = spawnSync(
  browser,
  [...headlessBrowserArgs(profile), pathToFileURL(page).toString()],
  { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 120000 },
);

const dom = result.stdout || '';
const match = dom.match(/<pre id="out">([\s\S]*?)<\/pre>/);
if (!match) {
  console.error('[semantic-ui] no result block found; browser output:');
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
  console.error(`[semantic-ui] harness error: ${payload.error}`);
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
console.log(`\n[semantic-ui] ${payload.checks.length - failures}/${payload.checks.length} checks passed`);
if (failures > 0) process.exit(1);
