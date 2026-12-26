/**
 * Headless UI test for Python support.
 *
 *   node scripts/test-python-webview.mjs
 *
 * Boots `media/panel.js` in a headless Chromium browser with real Python
 * models and asserts: after-layout prototype with `->`, empty return annotation
 * placeholder, `*args` / `**kwargs` display, pinned `self`/`cls` groups that
 * cannot be keyboard-moved or dragged, valid keyboard reorder payload, the
 * `name : type = default` draft layout before the first variadic, and the
 * preview row for a keyword-only parameter rename. Skips (exit 0) locally when
 * no browser is found; fails on CI.
 */

import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { renderHtml } from '../src/webview/html.js';
import { getStrings } from '../src/i18n.js';
import { analyzeText, initialPreviews } from '../src/host/session.js';
import { canAddParameter, canDeleteParameter, describeEditable, isPinnedParam } from '../src/core/plan.js';
import { supportsParameterDefaults } from '../src/core/lang.js';
import { createUiProfile, createUiWorkdir, headlessBrowserArgs, requireUiBrowser } from './ui-browser.mjs';

const root = resolve(import.meta.dirname, '..');
const outDir = createUiWorkdir('python-ui');

const browser = requireUiBrowser('python-ui');
const profile = createUiProfile('python-ui');

let failures = 0;

function bootFor(source, needle, fileName) {
  const index = source.indexOf(needle);
  if (index < 0) throw new Error(`python-ui fixture is missing ${needle}`);
  const offset = index + needle.length - 1;
  const analysis = analyzeText(source, offset, 'python');
  if (!analysis.ok) throw new Error(`python-ui fixture must parse: ${analysis.message}`);
  const editable = describeEditable(analysis.model, source, analysis.mask);
  return {
    langLabel: analysis.info.label,
    style: analysis.model.style,
    returnTypePosition: analysis.model.returnTypePosition,
    syntax: analysis.model.syntax,
    canEditName: true,
    hasReturnType: true,
    returnTypeReadonly: false,
    reorderEnabled: editable.reorder,
    name: analysis.model.name,
    returnType: analysis.model.returnType.text,
    params: analysis.model.params.map((param) => ({
      id: param.index,
      name: param.name,
      type: param.type,
      mode: param.mode,
      variadic: param.variadic,
      star: param.star || '',
      pinned: isPinnedParam(analysis.model, param.index),
      optional: param.optional,
      defaultValue: param.defaultValue,
      nameEditable: Boolean(editable.paramNames[param.index]),
      typeEditable: Boolean(editable.paramTypes[param.index]),
      canExtractTypedef: false,
      canDelete: canDeleteParameter(analysis.model, source, analysis.mask, editable, param.index),
    })),
    canAddParam: canAddParameter(analysis.model, source, analysis.mask, editable, analysis.info),
    defaultsEnabled: supportsParameterDefaults(analysis.info),
    longPressMs: 120,
    maxImpactItems: 20,
    fileLine: `${fileName}:2`,
    subtitle: `${fileName}:2 · ${analysis.model.name}`,
    previews: analysis.previews,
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
  const nonce = `pythonuitest-nonce-${file}`;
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
      if (message.type === 'preview') {
        setTimeout(function () {
          var edited = message.edited || {};
          var params = Array.isArray(edited.params) ? edited.params : [];
          var title = (params.find(function (p) { return p.id === 1; }) || {}).name || 'title';
          var subtitle = (params.find(function (p) { return p.id === 2; }) || {}).name || 'subtitle';
          var excluded = Array.isArray(message.excluded) ? message.excluded : [];
          var rows = [
            { id: 0, line: 5, status: excluded.indexOf(0) !== -1 ? 'excluded' : 'reordered',
              before: 'panel.render(obj, "hello", "world")',
              after: excluded.indexOf(0) !== -1 ? 'panel.render(obj, "hello", "world")' : 'panel.render(obj, "world", "hello")',
              detail: '', code: excluded.indexOf(0) !== -1 ? 'excluded' : 'reorder', selected: true, selectable: true },
            { id: 1, line: 6, status: 'unchanged', before: 'panel.render(obj, "hello", "world", 3)',
              after: 'panel.render(obj, "hello", "world", 3)', detail: '', code: 'none', selected: true, selectable: false },
            { id: 2, line: 7, status: 'renamed',
              before: 'panel.render(obj, title="hello", subtitle="world")',
              after: 'panel.render(obj, ' + title + '="hello", ' + subtitle + '="world")',
              detail: '', code: 'renamed', selected: true, selectable: true },
          ];
          window.postMessage({
            type: 'validation',
            payload: {
              errors: [],
              warnings: [],
              previews: rows,
              stats: {
                changed: true,
                totalCalls: 3,
                reorderedCalls: excluded.indexOf(0) !== -1 ? 0 : 1,
                renamedCalls: 1,
                skippedCalls: 0,
                excludedCalls: excluded.indexOf(0) !== -1 ? 1 : 0,
                editCount: 2,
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
function lastPreview() {
  var previews = window.__sent.filter(function (message) { return message.type === 'preview'; });
  return previews[previews.length - 1] || null;
}
function commit(chip, value) {
  chip.click();
  var input = chip.querySelector('input');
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
    browser,
    [...headlessBrowserArgs(profile), pathToFileURL(page).toString()],
    { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 120000 },
  );
  const dom = result.stdout || '';
  const match = dom.match(/<pre id="out">([\s\S]*?)<\/pre>/);
  if (!match) {
    console.error(`[python-ui] ${label}: no result block found; browser output:`);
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
    console.error(`[python-ui] ${label}: harness error: ${payload.error}`);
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
  console.log(`\n[python-ui] ${label}: ${payload.checks.length - pageFailures}/${payload.checks.length} checks passed`);
  failures += pageFailures;
}

const PY_MAIN = [
  'class Panel:',
  '    def render(self, title: str, subtitle: str, count: int = 2, *args, **kwargs):',
  '        return title',
  '',
  'panel.render(obj, "hello", "world")',
  'panel.render(obj, "hello", "world", 3)',
  'panel.render(obj, title="hello", subtitle="world")',
  '',
].join('\n');
const mainState = bootFor(PY_MAIN, 'def render', 'src/panel.py');
mainState.previews = initialPreviews(
  analyzeText(PY_MAIN, PY_MAIN.indexOf('def render') + 'def '.length, 'python'),
  20,
);

const mainScript = `
window.addEventListener('load', async function () {
  try {
    const sent = window.__sent;
    const groups = Array.from(document.querySelectorAll('#proto .group'));
    check('six Python parameter groups are rendered', groups.length === 6, groups.length);
    check(
      'the prototype uses the after-return layout with an arrow tail',
      !!document.querySelector('#proto .tail .paren') &&
        document.querySelector('#proto .tail .paren').textContent === '->',
      document.querySelector('#proto .tail .paren') && document.querySelector('#proto .tail .paren').textContent,
    );
    const returnChip = document.querySelector('[data-key="rtype"]');
    check(
      'an empty return annotation shows the undeclared placeholder',
      !!returnChip && returnChip.textContent === 'not declared' && returnChip.classList.contains('chip-empty'),
      returnChip && returnChip.textContent,
    );
    check(
      'the function name chip comes before the parameter list',
      document.querySelector('[data-key="name"]').textContent === 'render' &&
        document.querySelector('#proto .chip-name').getAttribute('data-key') === 'name',
      document.querySelector('#proto .chip-name').textContent,
    );
    const p = function (id) {
      return document.querySelector('.group[data-param-id="' + id + '"]');
    };
    check(
      '*args and **kwargs display their star prefixes',
      p(4).querySelector('.chip-name').textContent === '*args' &&
        p(5).querySelector('.chip-name').textContent === '**kwargs',
      p(4).querySelector('.chip-name').textContent + ' / ' + p(5).querySelector('.chip-name').textContent,
    );
    check(
      'self/*args/**kwargs groups are marked pinned',
      p(0).dataset.pinned === '1' && p(0).classList.contains('is-pinned') &&
        p(4).dataset.pinned === '1' && p(4).classList.contains('is-pinned') &&
        p(5).dataset.pinned === '1' && p(5).classList.contains('is-pinned'),
    );
    check(
      'normal parameters are not pinned and stay reorderable',
      !p(1).hasAttribute('data-pinned') && p(1).tabIndex === 0 &&
        p(1).getAttribute('aria-keyshortcuts') === 'Alt+ArrowLeft Alt+ArrowRight',
      p(1).getAttribute('aria-keyshortcuts'),
    );
    check(
      'pinned groups are removed from reorder interactions',
      p(0).tabIndex === -1 && !p(0).hasAttribute('aria-keyshortcuts') &&
        p(4).tabIndex === -1 && p(5).tabIndex === -1,
    );

    // 1. Pinned groups ignore keyboard reorder and long-press drag.
    const beforePinned = sent.length;
    p(0).dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, bubbles: true }));
    p(4).dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true }));
    try {
      p(0).dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: 12, clientY: 12, pointerId: 1 }));
    } catch (error) {
      p(0).dispatchEvent(new Event('pointerdown', { bubbles: true }));
    }
    await wait(180);
    check('pinned groups do not start a drag', !p(0).classList.contains('is-dragging') && !p(0).classList.contains('is-holding'));
    check(
      'pinned groups cannot be moved with Alt+Arrow',
      sent.length === beforePinned &&
        Array.from(document.querySelectorAll('#proto .group')).map(function (g) { return g.dataset.paramId; }).join(',') === '0,1,2,3,4,5',
      Array.from(document.querySelectorAll('#proto .group')).map(function (g) { return g.dataset.paramId; }).join(','),
    );

    // 2. Keyboard reorder of a normal group sends an updated payload.
    p(1).dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, bubbles: true }));
    await wait(120);
    const reorderedPreview = lastPreview();
    check(
      'Alt+ArrowRight moves the parameter and previews the new order',
      !!reorderedPreview &&
        reorderedPreview.edited.params.map(function (item) { return item.id; }).join(',') === '0,2,1,3,4,5',
      reorderedPreview && JSON.stringify(reorderedPreview.edited.params.map(function (item) { return item.id; })),
    );
    check(
      'pinned parameters keep their trailing positions after reordering',
      Array.from(document.querySelectorAll('#proto .group')).map(function (g) { return g.dataset.paramId; }).join(',') === '0,2,1,3,4,5',
    );

    // 3. Draft layout for Python: name : type = default -> call, before *args.
    document.querySelector('[data-add-param]').click();
    await wait(20);
    const draft = document.querySelector('.group.is-new[data-draft="1"]');
    check('the draft is created', !!draft);
    const draftOrder = Array.from(document.querySelectorAll('#proto .group')).map(function (g) {
      return g.getAttribute('data-param-id');
    });
    check(
      'the draft is inserted before the first variadic parameter',
      JSON.stringify(draftOrder) === JSON.stringify(['0', '2', '1', '3', '-1', '4', '5']),
      JSON.stringify(draftOrder),
    );
    const draftParts = Array.from(draft.children).map(function (child) {
      return child.classList && child.classList.contains('chip') ? child.getAttribute('data-key') : child.textContent;
    });
    check(
      'the draft uses the name : type = default -> call layout',
      JSON.stringify(draftParts.slice(0, 7)) ===
        JSON.stringify(['p-1-name', ':', 'p-1-type', '=', 'p-1-default', '→', 'p-1-call']),
      JSON.stringify(draftParts),
    );
    check(
      'the draft exposes default and call-site argument chips',
      draftParts.includes('p-1-default') && draftParts.includes('p-1-call'),
    );
    commit(draft.querySelector('[data-key="p-1-name"]'), 'flag');
    commit(document.querySelector('[data-key="p-1-type"]'), 'bool');
    commit(document.querySelector('[data-key="p-1-default"]'), 'False');
    commit(document.querySelector('[data-key="p-1-call"]'), 'False');
    await wait(140);
    const draftPreview = lastPreview();
    const draftParam = draftPreview &&
      draftPreview.edited.params.find(function (item) { return item.id === -1; });
    check(
      'draft chip edits flow into the preview payload',
      !!draftParam &&
        draftParam.name === 'flag' &&
        draftParam.type === 'bool' &&
        draftParam.defaultValue === 'False' &&
        draftParam.callArg === 'False',
      JSON.stringify(draftParam),
    );
    check(
      'the committed draft stays before *args',
      !!draftPreview &&
        draftPreview.edited.params.map(function (item) { return item.id; }).join(',') === '0,2,1,3,-1,4,5',
      draftPreview && JSON.stringify(draftPreview.edited.params.map(function (item) { return item.id; })),
    );

    // Remove the draft again to keep the keyword-rename check focused.
    document.querySelector('.draft-delete').click();
    await wait(100);

    // 4. Keyword-only parameter rename (title -> heading) previews renamed labels.
    const titleChip = document.querySelector('[data-key="p1-name"]');
    check('the title parameter name chip is present after reorder', !!titleChip);
    commit(titleChip, 'heading');
    await wait(160);
    const renamePreview = lastPreview();
    const renamedParam = renamePreview &&
      renamePreview.edited.params.find(function (item) { return item.id === 1; });
    check(
      'renaming the parameter sends the new name in the payload',
      !!renamedParam && renamedParam.name === 'heading',
      JSON.stringify(renamedParam),
    );
    const renamedRow = document.querySelector('#impact-body .row.is-renamed');
    check(
      'the keyword-only call is shown as renamed with updated labels',
      !!renamedRow &&
        renamedRow.querySelector('.row-after') &&
        renamedRow.querySelector('.row-after').textContent.includes('heading="hello"') &&
        renamedRow.querySelector('.row-after').textContent.includes('subtitle="world"'),
      renamedRow && renamedRow.querySelector('.row-after') && renamedRow.querySelector('.row-after').textContent,
    );
    check(
      'the renamed call row is selectable',
      !!renamedRow && !!renamedRow.querySelector('.row-check') && renamedRow.querySelector('.row-check').checked,
    );

    // 5. Apply carries the reordered, renamed payload.
    const applyButton = document.querySelector('#apply');
    check('apply is enabled after a valid preview', !!applyButton && !applyButton.disabled);
    applyButton.click();
    await wait(20);
    const applyMessage = sent.filter(function (message) { return message.type === 'apply'; }).pop();
    check(
      'apply sends the reordered parameters with the renamed title',
      !!applyMessage &&
        applyMessage.edited.params.map(function (item) { return item.id; }).join(',') === '0,2,1,3,4,5' &&
        applyMessage.edited.params.find(function (item) { return item.id === 1; }).name === 'heading',
      applyMessage && JSON.stringify(applyMessage.edited.params),
    );
  } catch (error) {
    window.__checks.push({ name: 'harness exception', ok: false, detail: error && error.stack ? error.stack : String(error) });
  }
  const pre = document.createElement('pre');
  pre.id = 'out';
  pre.textContent = JSON.stringify({ checks: window.__checks });
  document.body.append(pre);
});
`;

const produce = (state, script, file) => {
  const page = pageHtml(state, script, file);
  runPage(page, file);
};

produce(mainState, mainScript, 'main');

const PY_CLASSMETHOD = [
  'class Factory:',
  '    @classmethod',
  '    def build(cls, name: str) -> "Factory":',
  '        return cls',
  '',
].join('\n');
const clsState = bootFor(PY_CLASSMETHOD, 'def build', 'src/factory.py');
clsState.previews = [];
const clsScript = `
window.addEventListener('load', async function () {
  try {
    const params = Array.from(document.querySelectorAll('#proto .group'));
    check('classmethod parameters are rendered', params.length === 2, params.length);
    check(
      'cls is pinned while the normal parameter is not',
      params[0].dataset.pinned === '1' && params[0].querySelector('.chip-name').textContent === 'cls' &&
        !params[1].hasAttribute('data-pinned'),
    );
    const tail = document.querySelector('#proto .tail .paren');
    check(
      'the existing return annotation renders after ->',
      !!tail && tail.textContent === '->' &&
        document.querySelector('[data-key="rtype"]').textContent === '"Factory"',
      tail && tail.textContent + ' / ' + document.querySelector('[data-key="rtype"]').textContent,
    );
  } catch (error) {
    window.__checks.push({ name: 'harness exception', ok: false, detail: error && error.stack ? error.stack : String(error) });
  }
  const pre = document.createElement('pre');
  pre.id = 'out';
  pre.textContent = JSON.stringify({ checks: window.__checks });
  document.body.append(pre);
});
`;
produce(clsState, clsScript, 'classmethod');

if (failures > 0) {
  console.error(`\n[python-ui] ${failures} check(s) failed`);
  process.exit(1);
}
console.log('\n[python-ui] all pages passed');
