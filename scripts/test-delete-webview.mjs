/**
 * Headless UI test for per-parameter deletion.
 *
 *   node scripts/test-delete-webview.mjs
 *
 * Boots `media/panel.js` in headless Edge and asserts that the delete button is
 * visible/focusable, never starts the long-press drag or emits preview/apply,
 * and that the host `removeParam` round-trip updates the local model and the
 * outgoing preview payload. Skips (exit 0) when Edge is not installed.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { renderHtml } from '../src/webview/html.js';
import { getStrings } from '../src/i18n.js';
import { analyzeAt } from '../src/core/signature.js';
import { canDeleteParameter, describeEditable } from '../src/core/plan.js';

const root = resolve(import.meta.dirname, '..');
const outDir = resolve(root, '.preview');
mkdirSync(outDir, { recursive: true });

const EDGE_CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/microsoft-edge',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
];

const edge = EDGE_CANDIDATES.find((candidate) => existsSync(candidate));
if (!edge) {
  console.log('[delete-ui] Microsoft Edge not found — skipping (install Edge or run the preview manually).');
  process.exit(0);
}

const nonce = 'deleteuitest-nonce-0123456789';
const source = 'int combine(int a, int b) {\n  return a;\n}\n';
const analysis = analyzeAt(source, source.indexOf('combine') + 3, 'cpp');
if (!analysis.ok) throw new Error('delete UI fixture must parse');
const editable = describeEditable(analysis.model, source, analysis.mask);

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
  params: analysis.model.params.map((param, index) => ({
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
    canDelete: canDeleteParameter(
      analysis.model,
      source,
      analysis.mask,
      editable,
      index,
    ),
  })),
  longPressMs: 120,
  maxImpactItems: 20,
  fileLine: 'src/delete-demo.cpp:1',
  subtitle: 'src/delete-demo.cpp:1 · int combine(int a, int b)',
  previews: [],
  warnings: [],
  structure: null,
  structureEnabled: false,
  structureOpen: false,
  structureForced: false,
  structureOnly: false,
  structuredSignature: '',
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

window.addEventListener('load', async function () {
  try {
    const sent = window.__sent;
    const buttons = document.querySelectorAll('.delete-btn');
    const group0 = document.querySelector('.group[data-param-id="0"]');
    const group1 = document.querySelector('.group[data-param-id="1"]');
    const button0 = document.querySelector('.delete-btn[data-delete-id="0"]');

    check('every deletable parameter exposes a delete button', buttons.length === 2, buttons.length);
    check('each button lives in its own parameter group', !!button0 && button0.closest('.group') === group0);
    check('the control is a native button', !!button0 && button0.tagName === 'BUTTON' && button0.type === 'button');
    check('the button shows a compact label', !!button0 && button0.textContent === '×', button0 && button0.textContent);
    check('the button has a descriptive title', !!button0 && button0.title === 'Remove parameter a', button0 && button0.title);
    check(
      'the button has an accessible label',
      !!button0 && button0.getAttribute('aria-label') === 'Remove parameter a',
      button0 && button0.getAttribute('aria-label'),
    );
    check('the button is in the tab order', !!button0 && button0.tabIndex === 0, button0 && button0.tabIndex);

    button0.focus();
    check('the button accepts keyboard focus', document.activeElement === button0);

    button0.dispatchEvent(new PointerEvent('pointerdown', {
      button: 0, pointerId: 21, bubbles: true, clientX: 20, clientY: 20,
    }));
    await wait(260);
    check(
      'pressing the button does not start a drag',
      !group0.classList.contains('is-holding') && !group0.classList.contains('is-dragging'),
      group0.className,
    );
    document.dispatchEvent(new PointerEvent('pointerup', { pointerId: 21, bubbles: true }));

    const before = sent.length;
    button0.click();
    await wait(40);
    const deletes = sent.filter(function (message) { return message.type === 'deleteParam'; });
    check('clicking the button sends one deleteParam message', deletes.length === 1, JSON.stringify(sent));
    check(
      'the message carries the parameter id',
      deletes.length === 1 && deletes[0].paramId === 0,
      deletes.length === 1 && JSON.stringify(deletes[0]),
    );
    check(
      'the button never emits preview or apply',
      !sent.some(function (message) { return message.type === 'preview' || message.type === 'apply'; }),
      JSON.stringify(sent),
    );
    check('no extra messages were posted', sent.length === before + 1, sent.length - before);

    // The host confirms and replies with removeParam.
    send({ type: 'removeParam', payload: { paramId: 0 } });
    await wait(80);
    const remaining = document.querySelectorAll('#proto .group');
    check('the confirmed parameter disappears', remaining.length === 1 && !document.querySelector('#proto .group[data-param-id="0"]'));
    check(
      'focus moves to the next parameter',
      !!document.activeElement && document.activeElement.getAttribute('data-key') === 'p1-name',
      document.activeElement && document.activeElement.getAttribute('data-key'),
    );
    const previews = sent.filter(function (message) { return message.type === 'preview'; });
    const firstPreview = previews[previews.length - 1];
    check('removal triggers a new preview', !!firstPreview && firstPreview.edited.params.length === 1);
    check(
      'the preview lists the removed id',
      !!firstPreview && JSON.stringify(firstPreview.edited.removed) === '[0]',
      firstPreview && JSON.stringify(firstPreview.edited.removed),
    );
    check('the surviving parameter keeps its id', !!firstPreview && firstPreview.edited.params[0].id === 1);

    send({ type: 'removeParam', payload: { paramId: 1 } });
    await wait(80);
    check('removing the last parameter leaves an empty list', document.querySelectorAll('#proto .group').length === 0);
    check('the empty parameter placeholder is shown', !!document.querySelector('.proto-empty'));
    check(
      'focus returns to the function name',
      !!document.activeElement && document.activeElement.getAttribute('data-key') === 'name',
      document.activeElement && document.activeElement.getAttribute('data-key'),
    );
    const lastPreview = sent.filter(function (message) { return message.type === 'preview'; }).pop();
    check('the final preview has no parameters', !!lastPreview && lastPreview.edited.params.length === 0);
    check(
      'the final preview lists both removed ids',
      !!lastPreview && JSON.stringify(lastPreview.edited.removed) === '[0,1]',
      lastPreview && JSON.stringify(lastPreview.edited.removed),
    );
    check('apply stays disabled without host validation', document.getElementById('apply').disabled === true);

    const pre = document.createElement('pre');
    pre.id = 'out';
    pre.textContent = JSON.stringify({ checks: window.__checks, sent: sent });
    document.body.appendChild(pre);
  } catch (error) {
    const pre = document.createElement('pre');
    pre.id = 'out';
    pre.textContent = JSON.stringify({
      error: String((error && error.stack) || error),
      checks: window.__checks,
      sent: window.__sent,
    });
    document.body.appendChild(pre);
  }
});
</script>`;

const patched = html
  .replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, '')
  .replace('<script nonce="' + nonce + '" src=', harness + '\n<script nonce="' + nonce + '" src=');

const page = resolve(outDir, 'ui-delete-test.html');
writeFileSync(page, patched, 'utf8');

const result = spawnSync(
  edge,
  [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--hide-scrollbars',
    `--user-data-dir=${resolve(outDir, 'ui-profile')}`,
    '--virtual-time-budget=8000',
    '--dump-dom',
    pathToFileURL(page).toString(),
  ],
  { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 120000 },
);

const dom = result.stdout || '';
const match = dom.match(/<pre id="out">([\s\S]*?)<\/pre>/);
if (!match) {
  console.error('[delete-ui] no result block found; Edge output:');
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
  console.error(`[delete-ui] harness error: ${payload.error}`);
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
console.log(`\n[delete-ui] ${payload.checks.length - failures}/${payload.checks.length} checks passed`);
if (failures > 0) process.exit(1);
