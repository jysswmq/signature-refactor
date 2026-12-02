/**
 * Headless UI test for complex C declarations: a function returning a function
 * pointer must boot as an *editable* panel (name / parameter names / order)
 * while the return type stays read-only with a readable note.
 *
 *   node scripts/test-complex-webview.mjs
 *
 * Skips (exit 0) with a notice when Edge is not installed.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { renderHtml } from '../src/webview/html.js';
import { getStrings } from '../src/i18n.js';
import { analyzeAt } from '../src/core/signature.js';
import { buildHierarchy } from '../src/core/hierarchy.js';
import { describeEditable, previewSignature } from '../src/core/plan.js';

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
  console.log('[complex-ui] Microsoft Edge not found — skipping (install Edge or run the preview manually).');
  process.exit(0);
}

const nonce = 'complexuitest-nonce-0123456789ab';

const source = readFileSync(
  new URL('../test/fixtures/c/fn-pointer-return.c', import.meta.url),
  'utf8',
);
const analysis = analyzeAt(source, source.indexOf('Function_shift'), 'c');
if (!analysis.ok) throw new Error(`complex UI fixture must parse: ${analysis.message}`);
const { model } = analysis;
const editable = describeEditable(model, source, analysis.mask);
const structure = buildHierarchy(model, { typedefs: analysis.typedefs });
if (!structure.available) throw new Error('complex UI fixture must expose a hierarchy');

const identity = {
  name: model.name,
  returnType: model.returnType.text,
  params: model.params.map((param) => ({
    id: param.index,
    name: param.name,
    type: param.type,
  })),
};
const signature = previewSignature(model, identity);

const state = {
  langLabel: analysis.info.label,
  style: model.style,
  returnTypePosition: model.returnTypePosition,
  syntax: model.syntax,
  canEditName: model.syntax !== 'constructor' && editable.name,
  hasReturnType: true,
  returnTypeReadonly: !editable.returnType,
  reorderEnabled: editable.reorder,
  name: model.name,
  returnType: model.returnType.text,
  params: model.params.map((param) => ({
    id: param.index,
    name: param.name,
    type: param.type,
    mode: param.mode,
    variadic: param.variadic,
    optional: param.optional,
    defaultValue: param.defaultValue,
    nameEditable: Boolean(editable.paramNames[param.index]),
    typeEditable: Boolean(editable.paramTypes[param.index]),
  })),
  longPressMs: 120,
  maxImpactItems: 20,
  fileLine: 'test/fn-pointer-return.c:35',
  subtitle: `test/fn-pointer-return.c:35 · ${signature}`,
  previews: [],
  warnings: [],
  structure,
  structureEnabled: true,
  structureOpen: true,
  structureForced: false,
  structureOnly: false,
  structuredSignature: model.signatureText || '',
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

if (state.returnTypeReadonly !== true || state.structureOnly !== false) {
  throw new Error('complex UI fixture must be editable with a read-only return type');
}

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
        setTimeout(function () {
          var params = msg.edited.params || [];
          var sig = msg.edited.name + '(' + params.map(function (p) {
            return p.type + ' ' + p.name;
          }).join(', ') + ')';
          window.postMessage({
            type: 'validation',
            payload: {
              errors: [],
              warnings: [],
              previews: params.length
                ? [{ line: 65, status: 'reordered', before: 'Function_shift(functionTable[i].func, shift)', after: 'Function_shift(shift, functionTable[i].func)', detail: '' }]
                : [],
              stats: { changed: true, totalCalls: 1, reorderedCalls: 1, skippedCalls: 0, nameChanged: msg.edited.name !== 'Function_shift', returnTypeChanged: false, renamedParams: 1, retypedParams: 0, paramOrderChanged: true, editCount: 3 },
              signature: sig,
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
function editChip(chip, value) {
  chip.click();
  var input = chip.querySelector('input');
  if (!input) return false;
  input.value = value;
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  return true;
}

window.addEventListener('load', async function () {
  try {
  const $ = function (selector) { return document.querySelector(selector); };
  const sent = window.__sent;
  const proto = $('#proto');

  // 0. the complex declaration boots as an editor, never as a static view
  check('complex prototype is editable, not static', proto && !proto.classList.contains('is-static') && proto.classList.contains('is-structured'));
  check('no return-type chip is rendered', $('[data-key="rtype"]') === null);
  const sourceLine = $('#proto .proto-source');
  check(
    'full nested declaration is shown above the editor',
    !!sourceLine &&
      sourceLine.textContent.includes('int (*Function_shift') &&
      sourceLine.textContent.includes('srcF'),
    sourceLine && sourceLine.textContent,
  );
  const note = $('#proto-note');
  check(
    'read-only return-type note is visible and explains why',
    note.hidden === false && note.textContent.includes('返回类型'),
    note.hidden ? 'hidden' : note.textContent,
  );
  check(
    'structure tree is available without making the panel read-only',
    $('#structure').hidden === false && $('.proto-static') === null,
  );

  // 1. per-field affordances
  const nameChip = $('[data-key="name"]');
  check(
    'function name chip is keyboard editable',
    nameChip && nameChip.getAttribute('role') === 'button' && nameChip.tabIndex === 0 &&
      (nameChip.getAttribute('aria-keyshortcuts') || '').includes('Enter'),
  );
  check(
    'nested parameter name is editable',
    $('[data-key="p0-name"]') && $('[data-key="p0-name"]').getAttribute('role') === 'button',
  );
  const nestedType = $('[data-key="p0-type"]');
  check(
    'nested declarator type chip stays read-only',
    nestedType && nestedType.getAttribute('role') === 'text' &&
      nestedType.classList.contains('chip-readonly') && nestedType.tabIndex === -1,
    nestedType && nestedType.outerHTML.slice(0, 160),
  );
  check(
    'ordinary parameter type chip stays editable',
    $('[data-key="p1-type"]') && $('[data-key="p1-type"]').getAttribute('role') === 'button',
  );
  const groups = document.querySelectorAll('#proto .group');
  check(
    'parameter groups remain reorderable',
    groups.length === 2 && groups[0].tabIndex === 0 &&
      (groups[0].getAttribute('aria-keyshortcuts') || '').includes('Alt+ArrowRight'),
  );

  // 2. rename the function with the keyboard
  nameChip.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
  const nameInput = nameChip.querySelector('input');
  check('Space opens the function-name editor', !!nameInput);
  if (nameInput) {
    nameInput.value = 'UseShift';
    nameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  }
  await wait(300);
  let preview = sent.filter(function (m) { return m.type === 'preview'; }).pop();
  check('renaming the complex declaration sends a preview', preview && preview.edited.name === 'UseShift', preview && preview.edited.name);
  await wait(100);
  check('validation updates the full signature line', ($('#proto .proto-source') || {}).textContent && $('#proto .proto-source').textContent.includes('UseShift'), ($('#proto .proto-source') || {}).textContent);
  check('apply button enabled after validation', $('#apply').disabled === false);

  // 3. rename the nested parameter
  const paramChip = $('[data-key="p0-name"]');
  check('nested parameter rename commits', editChip(paramChip, 'source'));
  await wait(300);
  preview = sent.filter(function (m) { return m.type === 'preview'; }).pop();
  check(
    'preview carries the renamed nested parameter',
    preview && preview.edited.params[0].name === 'source',
    preview && JSON.stringify(preview.edited.params.map(function (p) { return p.name; })),
  );

  // 4. keyboard reorder keeps the read-only return untouched
  document.querySelectorAll('#proto .group')[0].dispatchEvent(
    new KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, bubbles: true }),
  );
  await wait(300);
  preview = sent.filter(function (m) { return m.type === 'preview'; }).pop();
  check(
    'Alt+ArrowRight reorders the complex parameters',
    preview && preview.edited.params[0].id === 1 && preview.edited.params[1].id === 0,
    preview && JSON.stringify(preview.edited.params.map(function (p) { return p.id; })),
  );
  check('read-only note survives editing', $('#proto-note').hidden === false && $('[data-key="rtype"]') === null);

  // 5. apply sends the edited signature
  await wait(100);
  $('#apply').click();
  await wait(10);
  const applied = sent.filter(function (m) { return m.type === 'apply'; }).pop();
  check(
    'apply sends the complex edited payload',
    applied &&
      applied.edited.name === 'UseShift' &&
      applied.edited.params.map(function (p) { return p.id; }).join(',') === '1,0' &&
      applied.edited.params[0].name === 'shift' &&
      applied.edited.params[1].name === 'source',
    applied && JSON.stringify(applied.edited),
  );
  check('apply disables itself while the host works', $('#apply').disabled === true);
  check('busy card is announced to assistive tech', $('#panel-card').getAttribute('aria-busy') === 'true');
  window.postMessage({ type: 'busy', value: false }, '*');
  await wait(10);
  check('host can clear the busy state', $('#apply').disabled === false);

  // 6. live settings: language, theme, fonts, accent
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
  await wait(200);
  check(
    'return-type note follows the language switch',
    $('#proto-note').hidden === false && /read-only/i.test($('#proto-note').textContent),
    $('#proto-note').textContent,
  );
  check(
    'complex editor survives the language switch',
    $('#proto').classList.contains('is-structured') &&
      $('[data-key="rtype"]') === null &&
      $('[data-key="p0-type"]').getAttribute('role') === 'text',
  );
  check(
    'hierarchy title follows the language switch',
    $('#structure-head .tree-title').textContent === 'Function structure',
    $('#structure-head .tree-title').textContent,
  );
  const bodyStyle = getComputedStyle(document.body);
  check('settings apply the UI font size', bodyStyle.fontSize === '18px', bodyStyle.fontSize);
  check('settings apply the UI font family', bodyStyle.fontFamily.includes('Fira Code'), bodyStyle.fontFamily);
  check('settings force the panel theme', document.body.dataset.srTheme === 'light', document.body.dataset.srTheme);
  check(
    'settings apply the accent colour',
    document.body.style.getPropertyValue('--sr-accent').trim() === '#ff0000',
    document.body.style.getPropertyValue('--sr-accent'),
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

const page = resolve(outDir, 'complex-ui-test.html');
writeFileSync(page, patched, 'utf8');

const result = spawnSync(
  edge,
  [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--hide-scrollbars',
    `--user-data-dir=${resolve(outDir, 'complex-ui-profile')}`,
    '--virtual-time-budget=8000',
    '--dump-dom',
    pathToFileURL(page).toString(),
  ],
  { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 120000 },
);

const dom = result.stdout || '';
const match = dom.match(/<pre id="out">([\s\S]*?)<\/pre>/);
if (!match) {
  console.error('[complex-ui] no result block found; Edge output:');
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
  console.error(`[complex-ui] harness error: ${payload.error}`);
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
console.log(`\n[complex-ui] ${payload.checks.length - failures}/${payload.checks.length} checks passed`);
if (failures > 0) process.exit(1);
