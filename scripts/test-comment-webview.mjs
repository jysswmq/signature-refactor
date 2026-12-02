/**
 * Headless UI regression test for comment-carrying nested parameters.
 *
 * The fixture has a multi-line function-pointer parameter next to a plain
 * parameter, with block comments on the signature and on a multi-line call.
 * Reordering must keep every comment attached to its parameter, keep `,`
 * before `// stage`, and keep the document parseable.
 *
 *   node scripts/test-comment-webview.mjs
 *
 * Skips (exit 0) with a notice when Edge is not installed.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { renderHtml } from '../src/webview/html.js';
import { getStrings } from '../src/i18n.js';
import { analyzeText, computePlan, initialPreviews } from '../src/host/session.js';
import { buildHierarchy } from '../src/core/hierarchy.js';
import { previewSignature } from '../src/core/plan.js';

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
  console.log('[comment-ui] Microsoft Edge not found — skipping (install Edge or run the preview manually).');
  process.exit(0);
}

const nonce = 'commentuitest-nonce-0123456789';

/* ------------------------------------------------------------------ */
/* host-side truth: analyse the fixture, reorder, and render new text  */
/* ------------------------------------------------------------------ */

const source = readFileSync(
  new URL('../test/fixtures/c/nested-comments.c', import.meta.url),
  'utf8',
);
const analysis = analyzeText(source, source.indexOf('make_runner('), 'c');
if (!analysis.ok) throw new Error(`comment UI fixture must parse: ${analysis.message}`);

const model = analysis.model;
const identity = {
  name: model.name,
  returnType: model.returnType.text,
  params: model.params.map((param) => ({
    id: param.index,
    name: param.name,
    type: param.type,
  })),
};
// Stage (id 1) first, flags (id 0) second — the panel does the same when the
// first group is moved right with Alt+ArrowRight.
const edited = {
  name: model.name,
  returnType: model.returnType.text,
  params: [
    { id: 1, name: model.params[1].name, type: model.params[1].type },
    { id: 0, name: model.params[0].name, type: model.params[0].type },
  ],
};

const plan = computePlan(analysis, edited);
const failures = [];
function expect(label, condition, detail) {
  if (!condition) failures.push(`${label}${detail ? `  → ${detail}` : ''}`);
}

expect('plan succeeds for a nested reorder with comments', plan.ok, JSON.stringify(plan.errors));
expect('plan reports a reorder', plan.stats && plan.stats.paramOrderChanged === true);
expect(
  'signature preview swaps the nested declarator atomically',
  plan.signaturePreview ===
    'int (*make_runner(int (*stage)(StageCallback, int), int flags))(StageCallback, int)',
  plan.signaturePreview,
);
expect(
  'call preview keeps each block comment with its argument',
  plan.previews.some(
    (row) =>
      row.status === 'reordered' &&
      row.after.includes('primary_stage /* stage */') &&
      row.after.indexOf('primary_stage /* stage */') < row.after.indexOf('2 /* flags */'),
  ),
  JSON.stringify(plan.previews),
);

const newText = plan.newText || '';
expect(
  'line comment sits after the comma, never before it',
  newText.includes('int (*stage)(StageCallback, int), // stage'),
  newText,
);
expect(
  'the plain parameter keeps its trailing block comment',
  newText.includes('int flags /* bits */'),
  newText,
);
expect(
  'multi-line call comments move with the arguments',
  newText.includes('primary_stage /* stage */,\n        2 /* flags */'),
  newText,
);
expect(
  'no comment is lost or duplicated',
  newText.split('// stage').length === 2 &&
    newText.split('/* bits */').length === 2 &&
    newText.split('/* stage */').length === 2 &&
    newText.split('/* flags */').length === 2,
  newText,
);

if (failures.length > 0) {
  console.error('[comment-ui] host-side plan checks failed:');
  for (const failure of failures) console.error(`✖ ${failure}`);
  process.exit(1);
}

/* ------------------------------------------------------------------ */
/* panel state + in-page harness                                        */
/* ------------------------------------------------------------------ */

const structure = buildHierarchy(model, { typedefs: analysis.typedefs });
const fileLine = analysis.lineOf(model.nameStart);
const editable = analysis.editable;

const validation = {
  errors: plan.errors,
  warnings: plan.warnings,
  previews: plan.previews,
  stats: plan.stats,
  signatureBefore: plan.signatureBefore || '',
  signature: plan.signaturePreview || '',
};
const boot = {
  errors: [],
  warnings: [],
  previews: initialPreviews(analysis, 20),
  stats: null,
  signature: '',
};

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
  fileLine: `test/fixtures/c/nested-comments.c:${fileLine}`,
  subtitle: `test/fixtures/c/nested-comments.c:${fileLine} · ${previewSignature(model, identity)}`,
  previews: initialPreviews(analysis, 20),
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

const html = renderHtml({
  cspSource: pathToFileURL(root).toString(),
  nonce,
  cssUri: pathToFileURL(resolve(root, 'media/panel.css')).toString(),
  jsUri: pathToFileURL(resolve(root, 'media/panel.js')).toString(),
  state,
});

const validationJson = JSON.stringify(validation).replace(/</g, '\\u003c');
const bootJson = JSON.stringify(boot).replace(/</g, '\\u003c');
const newTextJson = JSON.stringify(newText).replace(/</g, '\\u003c');

const harness = `<script nonce="${nonce}">
window.__sent = [];
window.__validation = ${validationJson};
window.acquireVsCodeApi = function () {
  return {
    postMessage: function (msg) {
      window.__sent.push(msg);
      if (msg.type === 'preview') {
        setTimeout(function () {
          window.postMessage({ type: 'validation', payload: window.__validation }, '*');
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
  const rendered = ${newTextJson};

  window.postMessage({ type: 'validation', payload: ${bootJson} }, '*');
  await wait(100);

  // 0. boot: nested declarator is editable, return type stays read-only
  const proto = $('#proto');
  check(
    'comment fixture boots as a structured editor',
    proto && !proto.classList.contains('is-static') && proto.classList.contains('is-structured'),
  );
  check(
    'prototype line keeps the complete nested declarator',
    ($('#proto .proto-source') || {}).textContent &&
      $('#proto .proto-source').textContent.includes('int (*stage)(StageCallback, int)'),
    ($('#proto .proto-source') || {}).textContent,
  );
  check('no return-type chip is rendered', $('[data-key="rtype"]') === null);
  check(
    'return-type note explains why the nested return type stays read-only',
    $('#proto-note').hidden === false && $('#proto-note').textContent.includes('返回类型'),
    $('#proto-note').hidden ? 'hidden' : $('#proto-note').textContent,
  );
  check('structure tree is available', $('#structure').hidden === false);
  check(
    'nested declarator type chip is read-only',
    $('[data-key="p1-type"]') && $('[data-key="p1-type"]').getAttribute('role') === 'text',
  );
  check(
    'plain parameter type chip stays editable',
    $('[data-key="p0-type"]') && $('[data-key="p0-type"]').getAttribute('role') === 'button',
  );
  const groups = document.querySelectorAll('#proto .group');
  check(
    'both parameter groups are reorderable',
    groups.length === 2 && groups[0].tabIndex === 0 &&
      (groups[0].getAttribute('aria-keyshortcuts') || '').includes('Alt+ArrowRight'),
  );

  // 1. baseline impact keeps the call-site comments visible
  const initialRow = $('#impact-body .row-before');
  check(
    'baseline impact shows the commented call',
    initialRow && initialRow.textContent.includes('/* flags */') &&
      initialRow.textContent.includes('/* stage */'),
    initialRow && initialRow.textContent,
  );

  // 2. keyboard reorder sends stage first
  groups[0].dispatchEvent(
    new KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, bubbles: true }),
  );
  await wait(300);
  const preview = sent.filter(function (m) { return m.type === 'preview'; }).pop();
  check(
    'Alt+ArrowRight sends stage,flags order',
    preview && preview.edited.params[0].id === 1 && preview.edited.params[1].id === 0,
    preview && JSON.stringify(preview.edited.params.map(function (p) { return p.id; })),
  );

  // 3. validation updates the signature and the impact row
  check(
    'full signature line follows the new order',
    ($('#proto .proto-source') || {}).textContent.includes(
      'int (*make_runner(int (*stage)(StageCallback, int), int flags))(StageCallback, int)',
    ),
    ($('#proto .proto-source') || {}).textContent,
  );
  const afterCell = $('#impact-body .row-after');
  check(
    'impact preview keeps comments attached to moved arguments',
    afterCell &&
      afterCell.textContent.includes('primary_stage /* stage */') &&
      afterCell.textContent.indexOf('primary_stage /* stage */') <
        afterCell.textContent.indexOf('2 /* flags */'),
    afterCell && afterCell.textContent,
  );
  check('apply is enabled after validation', $('#apply').disabled === false);

  // 4. the host-rendered document is exactly the code the user asked for
  check(
    'rendered code puts the comma before the line comment',
    rendered.includes('int (*stage)(StageCallback, int), // stage'),
  );
  check(
    'rendered code keeps the flags block comment',
    rendered.includes('int flags /* bits */'),
  );
  check(
    'rendered call keeps both argument comments in the new order',
    rendered.includes('primary_stage /* stage */,\\n        2 /* flags */'),
  );
  check(
    'rendered document preserves every comment exactly once',
    rendered.split('// stage').length === 2 &&
      rendered.split('/* bits */').length === 2 &&
      rendered.split('/* stage */').length === 2 &&
      rendered.split('/* flags */').length === 2,
  );

  // 5. apply sends the reordered payload
  $('#apply').click();
  await wait(10);
  const applied = sent.filter(function (m) { return m.type === 'apply'; }).pop();
  check(
    'apply sends stage,flags with unchanged names and types',
    applied &&
      applied.edited.name === 'make_runner' &&
      applied.edited.params.map(function (p) { return p.id; }).join(',') === '1,0' &&
      applied.edited.params[0].name === 'stage' &&
      applied.edited.params[0].type === 'int (*)(StageCallback, int)' &&
      applied.edited.params[1].name === 'flags' &&
      applied.edited.params[1].type === 'int',
    applied && JSON.stringify(applied.edited),
  );
  check('apply disables itself while the host works', $('#apply').disabled === true);
  check('busy card is announced to assistive tech', $('#panel-card').getAttribute('aria-busy') === 'true');

  const pre = document.createElement('pre');
  pre.id = 'out';
  pre.textContent = JSON.stringify({ checks: window.__checks, sent: window.__sent, newText: rendered });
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

const page = resolve(outDir, 'comment-ui-test.html');
writeFileSync(page, patched, 'utf8');

const result = spawnSync(
  edge,
  [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--hide-scrollbars',
    `--user-data-dir=${resolve(outDir, 'comment-ui-profile')}`,
    '--virtual-time-budget=8000',
    '--dump-dom',
    pathToFileURL(page).toString(),
  ],
  { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 120000 },
);

const dom = result.stdout || '';
const match = dom.match(/<pre id="out">([\s\S]*?)<\/pre>/);
if (!match) {
  console.error('[comment-ui] no result block found; Edge output:');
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
  console.error(`[comment-ui] harness error: ${payload.error}`);
  for (const check of payload.checks || []) {
    console.error(`${check.ok ? '✔' : '✖'} ${check.name}`);
  }
  process.exit(1);
}

let failed = 0;
for (const check of payload.checks) {
  console.log(`${check.ok ? '✔' : '✖'} ${check.name}${check.ok ? '' : `  → ${check.detail}`}`);
  if (!check.ok) failed++;
}
console.log(`\n[comment-ui] ${payload.checks.length - failed}/${payload.checks.length} checks passed`);

console.log('\n[comment-ui] document rendered by the host plan:\n');
console.log(payload.newText);

if (failed > 0) process.exit(1);
