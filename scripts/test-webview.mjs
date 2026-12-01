/**
 * Headless UI test for the webview: boots `media/panel.js` in real Chromium
 * (headless Edge), scripts a rename / a keyboard reorder / apply / cancel, and
 * asserts the messages the panel sends to the extension host.
 *
 *   node scripts/test-webview.mjs
 *
 * Skips (exit 0) with a notice when Edge is not installed.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { renderHtml } from '../src/webview/html.js';
import { getStrings } from '../src/i18n.js';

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
  console.log('[ui-test] Microsoft Edge not found — skipping (install Edge or run the preview manually).');
  process.exit(0);
}

const nonce = 'uitest-nonce-0123456789abcdef';

const state = {
  langLabel: 'C++',
  style: 'cpp',
  returnTypePosition: 'before',
  syntax: 'function',
  canEditName: true,
  hasReturnType: true,
  name: 'combine',
  returnType: 'int',
  params: [
    { id: 0, name: 'a', type: 'int', mode: 'named', variadic: false, optional: false },
    { id: 1, name: 'b', type: 'int', mode: 'named', variadic: false, optional: false },
  ],
  longPressMs: 120,
  maxImpactItems: 20,
  fileLine: 'src/demo.cpp:1',
  subtitle: 'src/demo.cpp:1 · int combine(int a, int b)',
  previews: [{ line: 5, status: 'unchanged', before: 'combine(1, 2)', after: '', detail: '' }],
  warnings: [],
  ui: {
    locale: 'zh-cn',
    strings: getStrings('zh-cn'),
    fontFamily: '',
    fontSize: 13,
    codeFontFamily: '',
    codeFontSize: 0,
    colorTheme: 'auto',
    accentColor: '',
    groupBorderColor: '',
  },
};

const html = renderHtml({
  cspSource: pathToFileURL(root).toString(),
  nonce,
  cssUri: pathToFileURL(resolve(root, 'media/panel.css')).toString(),
  jsUri: pathToFileURL(resolve(root, 'media/panel.js')).toString(),
  state,
});

const enStrings = JSON.stringify(getStrings('en')).replace(/</g, '\\u003c');

const harness = `<script nonce="${nonce}">
window.__sent = [];
window.acquireVsCodeApi = function () {
  return {
    postMessage: function (msg) {
      window.__sent.push(msg);
      if (msg.type === 'preview') {
        // Reply like the extension host does, so the buttons become enabled.
        setTimeout(function () {
          window.postMessage({
            type: 'validation',
            payload: {
              errors: [],
              warnings: [],
              previews: (msg.edited.params || []).length ? [{ line: 5, status: 'reordered', before: 'combine(1, 2)', after: 'combine(2, 1)', detail: '' }] : [],
              stats: { changed: true, totalCalls: 1, reorderedCalls: 1, skippedCalls: 0, nameChanged: true, returnTypeChanged: false, renamedParams: 0, retypedParams: 0, paramOrderChanged: true, editCount: 3 },
              signature: '',
            },
          }, '*');
        }, 5);
      }
    },
  };
};
window.__checks = [];
function check(name, condition, detail) {
  window.__checks.push({ name: name, ok: !!condition, detail: detail === undefined ? '' : String(detail) });
}
function wait(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

window.addEventListener('load', async function () {
  const $ = function (selector) { return document.querySelector(selector); };
  const sent = window.__sent;

  // 0. prototype rendered with one group per parameter
  check('two parameter groups rendered', document.querySelectorAll('#proto .group').length === 2);

  // 0b. the impact header is a keyboard toggle with a truthful expanded state
  const impactHead = $('#impact-head');
  check('impact header announces its expanded state', impactHead.getAttribute('aria-expanded') === 'true');
  impactHead.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  check(
    'Enter collapses the impact list',
    impactHead.getAttribute('aria-expanded') === 'false' && $('#impact').dataset.open === 'false',
  );
  impactHead.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
  check('Space expands it again', impactHead.getAttribute('aria-expanded') === 'true');

  // 1. clicking a chip opens an inline editor
  const nameChip = $('[data-key="p1-name"]');
  nameChip.click();
  const input = nameChip.querySelector('input');
  check('click opens inline input', !!input);
  check(
    'editor input is described by the help text',
    input && input.getAttribute('aria-describedby') === 'edit-help' && !!$('#edit-help'),
  );

  // 2. commit with Enter sends a preview with the new name
  input.value = 'level';
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await wait(200);
  const renamed = sent.filter(function (m) { return m.type === 'preview'; }).pop();
  check(
    'Enter commits the new parameter name',
    renamed && renamed.edited.params[1].name === 'level',
    renamed && JSON.stringify(renamed.edited.params.map(function (p) { return p.name; })),
  );
  check('chip re-rendered with the new name', $('[data-key="p1-name"]').textContent === 'level');

  // 3. Esc while editing reverts without sending anything
  await wait(200);
  const before = sent.length;
  const typeChip = $('[data-key="p0-type"]');
  typeChip.click();
  const typeInput = typeChip.querySelector('input');
  typeInput.value = 'long';
  typeInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await wait(200);
  check('Esc cancels the edit', sent.length === before && $('[data-key="p0-type"]').textContent === 'int');

  // 3b. chips are keyboard-activatable with Space
  const spaceChip = $('[data-key="p0-name"]');
  spaceChip.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
  const spaceInput = spaceChip.querySelector('input');
  check('Space opens the inline editor', !!spaceInput);
  if (spaceInput) spaceInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await wait(50);

  // 4. keyboard reorder (Alt+ArrowRight) moves the group and sends a new order
  const firstGroup = document.querySelectorAll('.group')[0];
  firstGroup.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, bubbles: true }));
  await wait(200);
  const reordered = sent.filter(function (m) { return m.type === 'preview'; }).pop();
  check(
    'Alt+ArrowRight reorders the parameters',
    reordered && reordered.edited.params[0].id === 1 && reordered.edited.params[1].id === 0,
    reordered && JSON.stringify(reordered.edited.params.map(function (p) { return p.id; })),
  );

  // 5. the host reply enabled the apply button
  await wait(100);
  check('apply button enabled after validation', $('#apply').disabled === false);

  // 6. applying sends the edited payload
  $('#apply').click();
  await wait(10);
  const applied = sent.filter(function (m) { return m.type === 'apply'; }).pop();
  check(
    'apply sends the edited signature',
    applied && applied.edited.params.map(function (p) { return p.id; }).join(',') === '1,0',
  );

  // 6b. while the host applies, the panel disables apply and shows a spinner
  check('apply disables itself while the host works', $('#apply').disabled === true);
  check('busy card is announced to assistive tech', $('#panel-card').getAttribute('aria-busy') === 'true');
  check(
    'busy state shows a spinner and label',
    !!$('#status .spinner') && $('#status').textContent.length > 0,
  );
  window.postMessage({ type: 'busy', value: false }, '*');
  await wait(10);
  check(
    'host can clear the busy state',
    $('#panel-card').getAttribute('aria-busy') === 'false' && $('#apply').disabled === false,
  );

  // 7. Esc outside an editor cancels
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await wait(10);
  check('Esc sends cancel', sent.some(function (m) { return m.type === 'cancel'; }));

  // 8. long-press drag (the pointer path) reorders the groups
  await wait(200);
  const dragFrom = document.querySelectorAll('#proto .group')[0];
  const fromRect = dragFrom.getBoundingClientRect();
  dragFrom.dispatchEvent(new PointerEvent('pointerdown', {
    button: 0, pointerId: 7, bubbles: true,
    clientX: fromRect.left + 20, clientY: fromRect.top + 10,
  }));
  await wait(300); // hold long enough for the timer to start the drag
  const dragTo = document.querySelectorAll('#proto .group')[1];
  const toRect = dragTo.getBoundingClientRect();
  const dropX = toRect.right - 4;
  const dropY = toRect.top + 8;
  document.dispatchEvent(new PointerEvent('pointermove', { pointerId: 7, bubbles: true, clientX: dropX, clientY: dropY }));
  await wait(30);
  const marked = document.querySelector('#proto .group.drop-after') !== null;
  document.dispatchEvent(new PointerEvent('pointerup', { pointerId: 7, bubbles: true, clientX: dropX, clientY: dropY }));
  await wait(250);
  const dragged = sent.filter(function (m) { return m.type === 'preview'; }).pop();
  check('long press shows a drop indicator', marked);
  check(
    'drag and drop reorders the parameters',
    dragged && dragged.edited.params[0].id === 0 && dragged.edited.params[1].id === 1,
    dragged && JSON.stringify(dragged.edited.params.map(function (p) { return p.id; })),
  );

  // 9. live settings: language, fonts, forced theme and accent colour
  const previewsBeforeSettings = sent.filter(function (m) { return m.type === 'preview'; }).length;
  window.postMessage({
    type: 'settings',
    payload: {
      locale: 'en',
      strings: ${enStrings},
      fontFamily: '"Fira Code", monospace',
      fontSize: 18,
      codeFontFamily: '"Cascadia Code", monospace',
      codeFontSize: 15,
      colorTheme: 'light',
      accentColor: '#ff0000',
      groupBorderColor: '#00ff00',
      longPressMs: 150,
      maxImpactItems: 10,
    },
  }, '*');
  await wait(150);

  const heading = document.querySelector('.title [data-i18n="panel.heading"]');
  check('settings message switches the static text language', heading.textContent === 'Refactor function signature', heading.textContent);
  const bodyStyle = getComputedStyle(document.body);
  check('settings message applies the UI font size', bodyStyle.fontSize === '18px', bodyStyle.fontSize);
  check('settings message applies the UI font family', bodyStyle.fontFamily.includes('Fira Code'), bodyStyle.fontFamily);
  check('settings message forces the panel theme', document.body.dataset.srTheme === 'light', document.body.dataset.srTheme);
  check(
    'settings message applies the accent colour',
    document.body.style.getPropertyValue('--sr-accent').trim() === '#ff0000',
    document.body.style.getPropertyValue('--sr-accent'),
  );
  check(
    'settings message refreshes validation in the new language',
    sent.filter(function (m) { return m.type === 'preview'; }).length > previewsBeforeSettings,
  );

  const pre = document.createElement('pre');
  pre.id = 'out';
  pre.textContent = JSON.stringify({ checks: window.__checks, sent: window.__sent });
  document.body.appendChild(pre);
});
</script>`;

const patched = html
  .replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, '')
  .replace('<script nonce="' + nonce + '" src=', harness + '\n<script nonce="' + nonce + '" src=');

const page = resolve(outDir, 'ui-test.html');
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
  console.error('[ui-test] no result block found; Edge output:');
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

let failures = 0;
for (const check of payload.checks) {
  console.log(`${check.ok ? '✔' : '✖'} ${check.name}${check.ok ? '' : `  → ${check.detail}`}`);
  if (!check.ok) failures++;
}
console.log(`\n[ui-test] ${payload.checks.length - failures}/${payload.checks.length} checks passed`);
if (failures > 0) process.exit(1);
