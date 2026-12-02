/**
 * Headless UI test for the per-parameter typedef button.
 *
 *   node scripts/test-typedef-webview.mjs
 *
 * Boots `media/panel.js` in headless Edge and asserts visibility, focusability,
 * and that the button emits only `extractTypedef` (never preview/apply/drag).
 * Skips (exit 0) with a notice when Edge is not installed.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { renderHtml } from '../src/webview/html.js';
import { getStrings } from '../src/i18n.js';
import { analyzeAt } from '../src/core/signature.js';
import { canExtractTypedef } from '../src/core/typedef-extract.js';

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
  console.log('[typedef-ui] Microsoft Edge not found — skipping (install Edge or run the preview manually).');
  process.exit(0);
}

const nonce = 'typedefuitest-nonce-0123456789';
const source = 'void consume(void (*handler)(int), int count) {\n  handler(count);\n}\n';
const analysis = analyzeAt(source, source.indexOf('consume') + 3, 'c');
if (!analysis.ok) throw new Error('typedef UI fixture must parse');

const state = {
  langLabel: 'C',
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
    typeEditable: index === 1,
    canExtractTypedef: canExtractTypedef(analysis, index),
  })),
  longPressMs: 120,
  maxImpactItems: 20,
  fileLine: 'src/typedef-demo.c:1',
  subtitle: 'src/typedef-demo.c:1 · void consume(void (*)(int), int)',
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

window.addEventListener('load', async function () {
  try {
    const sent = window.__sent;
    const group0 = document.querySelector('.group[data-param-id="0"]');
    const group1 = document.querySelector('.group[data-param-id="1"]');
    const button = document.querySelector('.typedef-btn[data-typedef-id="0"]');

    check('only extractable parameters show a typedef button', document.querySelectorAll('.typedef-btn').length === 1);
    check('the button lives in the nested parameter group', !!button && button.closest('.group') === group0);
    check('the plain int parameter has no typedef button', !group1.querySelector('.typedef-btn'));
    check('the control is a native button', !!button && button.tagName === 'BUTTON' && button.type === 'button');
    check('the button shows a compact label', !!button && button.textContent === '[typedef]', button && button.textContent);
    check(
      'the button has a descriptive title',
      !!button && button.title === 'Extract void (*)(int) into a typedef',
      button && button.title,
    );
    check(
      'the button has an accessible label',
      !!button && button.getAttribute('aria-label') === 'Extract the type of parameter handler into a typedef',
      button && button.getAttribute('aria-label'),
    );
    check('the button is in the tab order', !!button && button.tabIndex === 0, button && button.tabIndex);

    button.focus();
    check('the button accepts keyboard focus', document.activeElement === button);

    // A pointerdown on the button must not start the group long-press drag.
    button.dispatchEvent(new PointerEvent('pointerdown', {
      button: 0, pointerId: 11, bubbles: true, clientX: 20, clientY: 20,
    }));
    await wait(260);
    check(
      'pressing the button does not start a drag',
      !group0.classList.contains('is-holding') && !group0.classList.contains('is-dragging'),
      group0.className,
    );
    document.dispatchEvent(new PointerEvent('pointerup', { pointerId: 11, bubbles: true }));

    const before = sent.length;
    button.click();
    await wait(40);
    const extracted = sent.filter(function (message) { return message.type === 'extractTypedef'; });
    check('clicking the button sends one extractTypedef message', extracted.length === 1, JSON.stringify(sent));
    check(
      'the message carries the parameter id',
      extracted.length === 1 && extracted[0].paramId === 0,
      extracted.length === 1 && JSON.stringify(extracted[0]),
    );
    check(
      'the button never emits preview or apply',
      !sent.some(function (message) { return message.type === 'preview' || message.type === 'apply'; }),
      JSON.stringify(sent),
    );
    check('clicking the button does not enable apply', document.getElementById('apply').disabled === true);
    check('no extra messages were posted', sent.length === before + 1, sent.length - before);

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

const page = resolve(outDir, 'ui-typedef-test.html');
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
  console.error('[typedef-ui] no result block found; Edge output:');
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
  console.error(`[typedef-ui] harness error: ${payload.error}`);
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
console.log(`\n[typedef-ui] ${payload.checks.length - failures}/${payload.checks.length} checks passed`);
if (failures > 0) process.exit(1);
