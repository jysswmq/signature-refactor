/**
 * Headless UI test for adding parameters.
 *
 *   node scripts/test-add-webview.mjs
 *
 * Boots `media/panel.js` in headless Edge and asserts that the add button is
 * visible/focusable, creates a local draft group before a trailing variadic,
 * locks drag reorder while the draft exists, commits draft chip values into the
 * outgoing preview payload with a negative id, and discards the draft locally.
 * A second page covers a language without default arguments (Java): only the
 * call-site argument chip is offered. Skips (exit 0) when Edge is not installed.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { renderHtml } from '../src/webview/html.js';
import { getStrings } from '../src/i18n.js';
import { analyzeAt } from '../src/core/signature.js';
import { canAddParameter, describeEditable } from '../src/core/plan.js';
import { supportsParameterDefaults } from '../src/core/lang.js';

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
  console.log('[add-ui] Microsoft Edge not found — skipping (install Edge or run the preview manually).');
  process.exit(0);
}

let failures = 0;

function bootFor(source, needle, langId) {
  const analysis = analyzeAt(source, source.indexOf(needle) + needle.length - 1, langId);
  if (!analysis.ok) throw new Error(`add UI fixture must parse (${langId})`);
  const editable = describeEditable(analysis.model, source, analysis.mask);
  return {
    langLabel: analysis.info.label,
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
    canAddParam: canAddParameter(analysis.model, source, analysis.mask, editable, analysis.info),
    defaultsEnabled: supportsParameterDefaults(analysis.info),
    longPressMs: 120,
    maxImpactItems: 20,
    fileLine: 'src/add-demo:1',
    subtitle: `src/add-demo:1 · ${analysis.model.name}`,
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
}

function pageHtml(state, script, file) {
  const nonce = `adduitest-nonce-${file}`;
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
function lastPreview() {
  const previews = window.__sent.filter(function (message) { return message.type === 'preview'; });
  return previews[previews.length - 1] || null;
}
function commit(chip, value) {
  chip.click();
  const input = chip.querySelector('input');
  input.value = value;
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
}
${script}
</script>`;
  const patched = html
    .replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, '')
    .replace(`<script nonce="${nonce}" src=`, `${harness}\n<script nonce="${nonce}" src=`);
  const page = resolve(outDir, `ui-${file}.html`);
  writeFileSync(page, patched, 'utf8');
  return page;
}

function runPage(page, label) {
  const result = spawnSync(
    edge,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--hide-scrollbars',
      `--user-data-dir=${resolve(outDir, 'ui-add-profile')}`,
      '--virtual-time-budget=8000',
      '--dump-dom',
      pathToFileURL(page).toString(),
    ],
    { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 120000 },
  );
  const dom = result.stdout || '';
  const match = dom.match(/<pre id="out">([\s\S]*?)<\/pre>/);
  if (!match) {
    console.error(`[add-ui] ${label}: no result block found; Edge output:`);
    console.error((dom || result.stderr || '').slice(0, 2000));
    failures++;
    return;
  }
  const decoded = match[1]
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'");
  const payload = JSON.parse(decoded);
  if (payload.error) {
    console.error(`[add-ui] ${label}: harness error: ${payload.error}`);
    for (const check of payload.checks || []) {
      console.error(`${check.ok ? '✔' : '✖'} ${check.name}`);
    }
    failures++;
    return;
  }
  let pageFailures = 0;
  for (const check of payload.checks) {
    console.log(`${check.ok ? '✔' : '✖'} ${check.name}${check.ok ? '' : `  → ${check.detail}`}`);
    if (!check.ok) pageFailures++;
  }
  console.log(`\n[add-ui] ${label}: ${payload.checks.length - pageFailures}/${payload.checks.length} checks passed`);
  failures += pageFailures;
}

const cppState = bootFor('int combine(int a, int b, ...);\n', 'combine', 'cpp');
const cppScript = `
window.addEventListener('load', async function () {
  try {
    const sent = window.__sent;
    const add = document.querySelector('.add-param-btn');
    check('the add button is rendered', !!add);
    check('the control is a native button', !!add && add.tagName === 'BUTTON' && add.type === 'button');
    check('the button shows a compact label', !!add && add.textContent === '+', add && add.textContent);
    check('the button has a descriptive title', !!add && add.title === 'Add a parameter at the end', add && add.title);
    check(
      'the button has an accessible label',
      !!add && add.getAttribute('aria-label') === 'Add a parameter at the end',
      add && add.getAttribute('aria-label'),
    );
    check('the button is in the tab order', !!add && add.tabIndex === 0, add && add.tabIndex);
    add.focus();
    check('the button accepts keyboard focus', document.activeElement === add);

    const group0 = document.querySelector('.group[data-param-id="0"]');
    check(
      'reorder is available before adding',
      !!group0 && group0.tabIndex === 0 && group0.title === 'Press and hold, then drag to reorder',
      group0 && group0.title,
    );

    const before = sent.length;
    document.querySelector('.add-param-btn').click();
    await wait(140);
    const draft = document.querySelector('.group.is-new[data-draft="1"]');
    check('clicking the button adds one draft group', !!draft);
    const order = Array.from(document.querySelectorAll('#proto .group')).map(function (group) {
      return group.getAttribute('data-param-id');
    });
    check(
      'the draft lands before the trailing variadic parameter',
      JSON.stringify(order) === JSON.stringify(['0', '1', '-1', '2']),
      JSON.stringify(order),
    );
    check(
      'the draft has no drag affordance',
      !!draft && !draft.hasAttribute('tabindex'),
      draft && draft.getAttribute('tabindex'),
    );
    const lockedGroup0 = document.querySelector('.group[data-param-id="0"]');
    check(
      'dragging existing parameters is locked while the draft exists',
      !!lockedGroup0 &&
        lockedGroup0.tabIndex === -1 &&
        lockedGroup0.title === 'Reorder is locked while new parameters are pending',
      lockedGroup0 && lockedGroup0.title,
    );
    check(
      'focus moves to the draft name chip',
      !!document.activeElement && document.activeElement.getAttribute('data-key') === 'p-1-name',
      document.activeElement && document.activeElement.getAttribute('data-key'),
    );

    const addPreview = lastPreview();
    check(
      'adding a draft immediately previews the new parameter',
      !!addPreview && addPreview.edited.params.length === 4,
      addPreview && JSON.stringify(addPreview.edited.params),
    );
    check(
      'the preview carries the negative draft id before the variadic',
      !!addPreview &&
        addPreview.edited.params[2].id === -1 &&
        addPreview.edited.params[3].id === 2,
      addPreview && JSON.stringify(addPreview.edited.params),
    );

    const defaultChip = document.querySelector('[data-key="p-1-default"]');
    const callChip = document.querySelector('[data-key="p-1-call"]');
    check('the draft offers a default value chip', !!defaultChip);
    check(
      'the default chip explains itself',
      !!defaultChip && defaultChip.title === 'Default value — leave empty for a required parameter',
      defaultChip && defaultChip.title,
    );
    check('the draft offers a call-site argument chip', !!callChip);
    check(
      'the call chip explains itself',
      !!callChip &&
        callChip.title ===
          'Argument inserted at call sites — required because this language has no default arguments',
      callChip && callChip.title,
    );

    commit(document.querySelector('[data-key="p-1-name"]'), 'x');
    await wait(140);
    commit(document.querySelector('[data-key="p-1-type"]'), 'int');
    await wait(140);
    commit(document.querySelector('[data-key="p-1-default"]'), '0');
    await wait(140);
    commit(document.querySelector('[data-key="p-1-call"]'), '42');
    await wait(140);

    const edited = lastPreview();
    const added = edited && edited.edited.params[2];
    check(
      'draft chips commit into the preview payload',
      !!added &&
        added.name === 'x' &&
        added.type === 'int' &&
        added.defaultValue === '0' &&
        added.callArg === '42',
      edited && JSON.stringify(edited.edited.params),
    );
    check(
      'the add flow never posts apply',
      !sent.some(function (message) { return message.type === 'apply'; }),
      JSON.stringify(sent.map(function (message) { return message.type; })),
    );
    check('apply stays disabled without host validation', document.getElementById('apply').disabled === true);

    document.querySelector('.draft-delete[data-delete-id="-1"]').click();
    await wait(140);
    check('the local delete button discards the draft', !document.querySelector('.group.is-new'));
    const afterRemove = lastPreview();
    check(
      'discarding the draft removes the negative id from the preview',
      !!afterRemove &&
        afterRemove.edited.params.length === 3 &&
        !afterRemove.edited.params.some(function (param) { return param.id < 0; }),
      afterRemove && JSON.stringify(afterRemove.edited.params),
    );
    check(
      'focus returns to the function name after discarding',
      !!document.activeElement && document.activeElement.getAttribute('data-key') === 'name',
      document.activeElement && document.activeElement.getAttribute('data-key'),
    );
    const unlockedGroup0 = document.querySelector('.group[data-param-id="0"]');
    check(
      'reorder unlocks once the draft is gone',
      !!unlockedGroup0 && unlockedGroup0.tabIndex === 0,
      unlockedGroup0 && unlockedGroup0.tabIndex,
    );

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
`;

const javaState = bootFor('int combine(int a, int b) {\n  return a;\n}\n', 'combine', 'java');
const javaScript = `
window.addEventListener('load', async function () {
  try {
    const sent = window.__sent;
    const add = document.querySelector('.add-param-btn');
    check('a language without defaults still offers the add button', !!add);
    document.querySelector('.add-param-btn').click();
    await wait(140);
    const draft = document.querySelector('.group.is-new[data-draft="1"]');
    check('the draft group is created', !!draft);
    check(
      'no default value chip is offered',
      !document.querySelector('[data-key="p-1-default"]'),
    );
    check('the call-site argument chip is offered', !!document.querySelector('[data-key="p-1-call"]'));

    commit(document.querySelector('[data-key="p-1-name"]'), 'x');
    await wait(140);
    commit(document.querySelector('[data-key="p-1-type"]'), 'int');
    await wait(140);
    commit(document.querySelector('[data-key="p-1-call"]'), '7');
    await wait(140);
    const edited = lastPreview();
    const added = edited && edited.edited.params[2];
    check(
      'the call argument is required in the preview payload',
      !!added && added.id === -1 && added.callArg === '7' && added.defaultValue === '',
      edited && JSON.stringify(edited.edited.params),
    );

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
`;

runPage(pageHtml(cppState, cppScript, 'add-cpp'), 'cpp');
runPage(pageHtml(javaState, javaScript, 'add-java'), 'java');

if (failures > 0) process.exit(1);
