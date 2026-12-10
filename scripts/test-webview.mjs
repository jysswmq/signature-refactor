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
import { analyzeAt } from '../src/core/signature.js';
import { buildHierarchy } from '../src/core/hierarchy.js';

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

// A real parsed model, so the shipped hierarchy builder drives the tree.
const nestedSource = 'typedef int (*Callback)(int, int);\nint combine(Callback a, int b);\n';
const nestedAnalysis = analyzeAt(nestedSource, nestedSource.indexOf('combine'), 'cpp');
const nestedHierarchy = buildHierarchy(nestedAnalysis.model, {
  typedefs: nestedAnalysis.typedefs,
});
if (!nestedAnalysis.ok || !nestedHierarchy.available) {
  throw new Error('UI test fixture must parse into a nested hierarchy');
}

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
    { id: 0, name: 'a', type: 'Callback', mode: 'named', variadic: false, optional: false },
    { id: 1, name: 'b', type: 'int', mode: 'named', variadic: false, optional: false },
  ],
  longPressMs: 120,
  maxImpactItems: 20,
  fileLine: 'src/demo.cpp:1',
  subtitle: 'src/demo.cpp:1 · int combine(Callback a, int b)',
  previews: [
    {
      id: 0,
      line: 5,
      status: 'unchanged',
      before: 'combine(1, 2)',
      after: '',
      detail: '',
      selected: true,
      selectable: false,
    },
  ],
  warnings: [],
  structure: nestedHierarchy,
  structureEnabled: true,
  structureOpen: true,
  structureForced: false,
  structureOnly: false,
  structuredSignature: nestedAnalysis.model.signatureText,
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
          const excluded = Array.isArray(msg.excluded) ? msg.excluded : [];
          const isExcluded = excluded.indexOf(0) !== -1;
          window.postMessage({
            type: 'validation',
            payload: {
              errors: [],
              warnings: [],
              previews: (msg.edited.params || []).length ? [{
                id: 0,
                line: 5,
                status: isExcluded ? 'excluded' : 'reordered',
                before: 'combine(1, 2)',
                after: isExcluded ? 'combine(1, 2)' : 'combine(2, 1)',
                detail: isExcluded ? '未勾选 — 此处调用保持原样' : '',
                code: isExcluded ? 'excluded' : 'reorder',
                selected: !isExcluded,
                selectable: true,
              }] : [],
              stats: {
                changed: true,
                totalCalls: 1,
                reorderedCalls: isExcluded ? 0 : 1,
                renamedCalls: 0,
                skippedCalls: 0,
                excludedCalls: isExcluded ? 1 : 0,
                nameChanged: true,
                returnTypeChanged: false,
                renamedParams: 0,
                retypedParams: 0,
                paramOrderChanged: true,
                editCount: 3,
              },
              excluded: excluded,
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
  try {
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

  // 0b2. host confidence decorates the call site without changing selection
  window.postMessage(
    { type: 'confidence', payload: { items: [{ id: 0, level: 'semantic' }] } },
    '*',
  );
  await wait(20);
  const confidenceBadge = $('#impact-body .row-confidence');
  check(
    'semantic confidence is shown as a localized badge',
    confidenceBadge &&
      confidenceBadge.textContent === '语义' &&
      confidenceBadge.classList.contains('is-semantic') &&
      confidenceBadge.getAttribute('title').length > 0,
    confidenceBadge && confidenceBadge.textContent,
  );
  check(
    'confidence alone does not create a selection checkbox',
    $('#impact-body .row-check') === null,
    'boot rows are not selectable',
  );

  // 0c. the multi-level structure tree renders, folds and keeps focus
  const tree = $('#structure');
  const treeNode = function (key) {
    return document.querySelector('#structure-body [data-tree-key="' + key + '"]');
  };
  const treeItems = function () {
    return document.querySelectorAll('#structure-body [role="treeitem"]').length;
  };
  check('structure section is visible', tree.hidden === false);
  check(
    'structure title is localised',
    $('#structure-head .tree-title').textContent === '函数层级结构',
    $('#structure-head .tree-title').textContent,
  );
  check(
    'structure count reports nested types',
    $('#structure-count').textContent === '1 层嵌套类型',
    $('#structure-count').textContent,
  );
  check(
    'root row shows the function name',
    treeNode('root').querySelector('.tree-name').textContent === 'combine',
  );
  check(
    'the function-pointer parameter is labelled and expanded',
    treeNode('root/params/0').getAttribute('aria-expanded') === 'true' &&
      treeNode('root/params/0').querySelector('.tree-kind').textContent === '指向函数的指针',
  );
  check(
    'typedef aliases show a badge and the expanded type',
    treeNode('root/params/0').querySelector('.tree-alias')?.textContent === 'typedef' &&
      (treeNode('root/params/0').querySelector('.tree-expanded')?.textContent || '').includes(
        'int (*)(int, int)',
      ),
    treeNode('root/params/0').textContent,
  );
  check('all nodes start expanded', treeItems() === 7, treeItems());

  treeNode('root/params/0').querySelector('.tree-twisty').click();
  check(
    'clicking a twisty collapses that node',
    treeNode('root/params/0').getAttribute('aria-expanded') === 'false' && treeItems() === 5,
    treeItems(),
  );
  treeNode('root/params/0').querySelector('.tree-twisty').click();
  check(
    'clicking it again expands the node',
    treeNode('root/params/0').getAttribute('aria-expanded') === 'true' && treeItems() === 7,
    treeItems(),
  );

  const paramsNode = treeNode('root/params');
  paramsNode.focus();
  paramsNode.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
  check(
    'ArrowLeft collapses the focused node',
    treeNode('root/params').getAttribute('aria-expanded') === 'false' &&
      document.activeElement === treeNode('root/params'),
  );
  treeNode('root/params').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  check(
    'ArrowRight expands it again',
    treeNode('root/params').getAttribute('aria-expanded') === 'true' && treeItems() === 7,
    treeItems(),
  );

  treeNode('root').focus();
  treeNode('root').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  check(
    'ArrowDown moves focus to the next visible row',
    document.activeElement === treeNode('root/return'),
  );

  treeNode('root/params/0').focus();
  treeNode('root/params/0').dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
  );
  check(
    'Enter toggles a node',
    treeNode('root/params/0').getAttribute('aria-expanded') === 'false',
  );

  $('#structure-all').click();
  check('expand-all opens every node', treeItems() === 7, treeItems());
  $('#structure-all').click();
  check(
    'the same button collapses everything',
    treeItems() === 1 && treeNode('root').getAttribute('aria-expanded') === 'false',
    treeItems(),
  );
  $('#structure-all').click();
  check('and it expands everything again', treeItems() === 7, treeItems());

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
  check(
    'Esc cancels the edit',
    sent.length === before && $('[data-key="p0-type"]').textContent === 'Callback',
  );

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

  // 5. the host reply enabled the apply and diff buttons
  await wait(100);
  check('apply button enabled after validation', $('#apply').disabled === false);
  check('diff button enabled after validation', $('#diff').disabled === false);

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

  // 6c. unchecking a call site excludes it from preview/apply and keeps focus
  const callCheckbox = $('#impact-body .row-check');
  check('selectable call sites expose a checkbox', !!callCheckbox);
  callCheckbox.focus();
  callCheckbox.click();
  await wait(50);
  const toggledPreview = sent.filter(function (m) { return m.type === 'preview'; }).pop();
  check(
    'unchecking sends the excluded call-site id',
    toggledPreview &&
      Array.isArray(toggledPreview.excluded) &&
      toggledPreview.excluded.length === 1 &&
      toggledPreview.excluded[0] === 0,
    toggledPreview && JSON.stringify(toggledPreview.excluded),
  );
  const excludedRow = $('#impact-body .row.is-excluded');
  check(
    'the unchecked row is marked and left unchecked',
    !!excludedRow && excludedRow.querySelector('.row-check').checked === false,
  );
  check(
    'the header reports the unchecked call site',
    $('#impact-count').textContent.indexOf('1 处未勾选') !== -1,
    $('#impact-count').textContent,
  );
  check(
    'focus returns to the checkbox after host validation',
    document.activeElement &&
      document.activeElement.classList.contains('row-check') &&
      document.activeElement.dataset.callId === '0',
    document.activeElement && document.activeElement.className,
  );

  // 6d. the full-file diff carries the same selection and never applies
  $('#diff').click();
  await wait(10);
  const diffMessage = sent.filter(function (m) { return m.type === 'diff'; }).pop();
  check(
    'diff sends the edit and the current exclusions',
    diffMessage &&
      diffMessage.edited.params.map(function (p) { return p.id; }).join(',') === '1,0' &&
      JSON.stringify(diffMessage.excluded) === '[0]',
    diffMessage && JSON.stringify(diffMessage.excluded),
  );

  // 7. Esc outside an editor cancels
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await wait(10);
  check('Esc sends cancel', sent.some(function (m) { return m.type === 'cancel'; }));

  // 8. long-press drag (the pointer path) reorders the groups
  await wait(200);
  // The checkbox focus above may have scrolled the page; bring the prototype
  // back into view before taking its screen coordinates.
  window.scrollTo(0, 0);
  await wait(20);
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
  check(
    'diff button follows the language switch',
    $('#diff').textContent === 'Preview diff' &&
      $('#diff').getAttribute('title') === 'Compare the full file before and after applying',
    $('#diff').textContent,
  );
  check(
    'hierarchy title follows the language switch',
    $('#structure-head .tree-title').textContent === 'Function structure',
    $('#structure-head .tree-title').textContent,
  );
  check(
    'hierarchy node labels follow the language switch',
    document.querySelector('[data-tree-key="root/return"] .tree-prefix').textContent === 'Return type: ',
    document.querySelector('[data-tree-key="root/return"] .tree-prefix').textContent,
  );
  check(
    'hierarchy parameter labels follow the language switch',
    document.querySelector('[data-tree-key="root/params/0"] .tree-prefix').textContent === 'a: ',
    document.querySelector('[data-tree-key="root/params/0"] .tree-prefix').textContent,
  );
  check(
    'hierarchy type words follow the language switch',
    document.querySelector('[data-tree-key="root/params/0"] .tree-kind').textContent === 'function pointer',
    document.querySelector('[data-tree-key="root/params/0"] .tree-kind').textContent,
  );
  check(
    'typedef badge and expanded type survive the language switch',
    document.querySelector('[data-tree-key="root/params/0"] .tree-alias')?.textContent === 'typedef' &&
      (
        document.querySelector('[data-tree-key="root/params/0"] .tree-expanded')?.textContent || ''
      ).includes('int (*)(int, int)'),
  );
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

  window.postMessage({ type: 'settings', payload: { showHierarchy: false } }, '*');
  await wait(30);
  check('showHierarchy=false hides the structure section', $('#structure').hidden === true);
  window.postMessage(
    { type: 'settings', payload: { showHierarchy: true, expandHierarchy: true } },
    '*',
  );
  await wait(30);
  check(
    'showHierarchy=true restores an open structure section',
    $('#structure').hidden === false && $('#structure-body').hidden === false,
  );

  const pre = document.createElement('pre');
  pre.id = 'out';
  pre.textContent = JSON.stringify({ checks: window.__checks, sent: window.__sent });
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

if (payload.error) {
  console.error(`[ui-test] harness error: ${payload.error}`);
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
console.log(`\n[ui-test] ${payload.checks.length - failures}/${payload.checks.length} checks passed`);
if (failures > 0) process.exit(1);
