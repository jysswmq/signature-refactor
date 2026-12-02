/**
 * Layout regression checks for the webview at sidebar / split-editor widths.
 *
 *   node scripts/test-responsive.mjs
 *
 * Headless Chromium enforces a ~500px minimum window, so the real panel is
 * loaded inside fixed-width iframes (320 / 400 / 640 CSS px). The panel posts
 * its own measurements back to the wrapper page. Skips (exit 0) when Edge is
 * not installed.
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
  console.log('[responsive-test] Microsoft Edge not found — skipping.');
  process.exit(0);
}

const nonce = 'responsive-nonce-0123456789ab';
const WIDTHS = [320, 400, 640];

// A deep function-pointer chain with a current-file typedef alias, so tree
// indentation, alias badges and long expanded type text are all exercised.
const deepSource =
  'typedef int (*StageCallback)(const std::vector<RenderPassDescription> &, int);\n' +
  'std::optional<RenderPipelineResult> render_pipeline_with_a_long_name(int (*pipeline)(int (*stage)(StageCallback, int (*callback)(int, int))), int flags);\n';
const deepAnalysis = analyzeAt(deepSource, deepSource.indexOf('render_pipeline'), 'cpp');
const deepHierarchy = buildHierarchy(deepAnalysis.model, { typedefs: deepAnalysis.typedefs });
if (!deepAnalysis.ok || !deepHierarchy.available) {
  throw new Error('responsive fixture must parse into a nested alias hierarchy');
}

const longType = 'const std::unordered_map<std::string, std::vector<RenderPassDescription>>&';
const state = {
  langLabel: 'C++',
  style: 'cpp',
  returnTypePosition: 'before',
  syntax: 'function',
  canEditName: true,
  hasReturnType: true,
  name: 'render_pipeline_with_a_long_name',
  returnType: 'std::optional<RenderPipelineResult>',
  params: [
    { id: 0, name: 'device', type: 'const VkDevice &', mode: 'named', variadic: false, optional: false },
    { id: 1, name: 'descriptions', type: longType, mode: 'named', variadic: false, optional: false },
    { id: 2, name: '', type: 'std::uint32_t', mode: 'unnamed', variadic: false, optional: false },
    { id: 3, name: 'flags', type: 'RenderFlags', mode: 'named', variadic: false, optional: false },
    { id: 4, name: '', type: '...', mode: 'unnamed', variadic: true, optional: false },
  ],
  longPressMs: 200,
  maxImpactItems: 20,
  fileLine: 'src/pipeline.cpp:207',
  subtitle:
    'src/pipeline.cpp:207 · std::optional<RenderPipelineResult> render_pipeline_with_a_long_name(const VkDevice &device, const std::unordered_map<std::string, std::vector<RenderPassDescription>> &descriptions, std::uint32_t, RenderFlags flags, ...)',
  previews: [
    {
      line: 233,
      status: 'reordered',
      before:
        'render_pipeline_with_a_long_name(dev, descriptions, 3, RenderFlags::None, extra, fallback)',
      after:
        'render_pipeline_with_a_long_name(dev, descriptions, extra, fallback, 3, RenderFlags::None)',
      detail: '',
    },
    {
      line: 241,
      status: 'skipped',
      before: 'render_pipeline_with_a_long_name(dev)',
      after: '',
      detail: '只传了前 1 个实参，无法表达新的参数顺序',
    },
  ],
  warnings: [],
  structure: deepHierarchy,
  structureEnabled: true,
  structureOpen: true,
  structureForced: false,
  structureOnly: false,
  structuredSignature: '',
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

// A complex declaration boots with a read-only return type: the full source
// line is shown above the editable chips and must wrap without overflow.
const complexState = {
  ...state,
  name: deepAnalysis.model.name,
  returnType: deepAnalysis.model.returnType.text,
  returnTypeReadonly: true,
  reorderEnabled: true,
  params: deepAnalysis.model.params.map((param) => ({
    id: param.index,
    name: param.name,
    type: param.type,
    mode: param.mode,
    variadic: param.variadic,
    optional: param.optional,
    nameEditable: true,
    typeEditable: !param.typeSynthetic,
  })),
  subtitle: `src/pipeline.cpp:207 · ${deepAnalysis.model.signatureText}`,
  structuredSignature: deepAnalysis.model.signatureText,
  previews: [
    {
      line: 233,
      status: 'unchanged',
      before: 'render_pipeline_with_a_long_name(pipeline, 3)',
      after: '',
      detail: '',
    },
  ],
};

const scenes = [
  { key: 'default', state },
  { key: 'complex', state: complexState },
];

function panelHtml(sceneState) {
  return renderHtml({
    cspSource: pathToFileURL(root).toString(),
    nonce,
    cssUri: pathToFileURL(resolve(root, 'media/panel.css')).toString(),
    jsUri: pathToFileURL(resolve(root, 'media/panel.js')).toString(),
    state: sceneState,
  });
}

function makePanelPage(width, scene) {
  const harness = `<script nonce="${nonce}">
window.acquireVsCodeApi = function () { return { postMessage: function () {} }; };
window.addEventListener('load', function () {
  setTimeout(function () {
    const doc = document.documentElement;
    const card = document.getElementById('panel-card');
    const proto = document.getElementById('proto');
    const foot = document.querySelector('.foot');
    const buttons = Array.from(document.querySelectorAll('.foot .btn'));
    const rects = buttons.map(function (button) {
      const r = button.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
    });
    const overlap = rects.length === 2 &&
      rects[0].left < rects[1].right && rects[1].left < rects[0].right &&
      rects[0].top < rects[1].bottom && rects[1].top < rects[0].bottom;
    const treeSection = document.getElementById('structure');
    const treeBody = document.getElementById('structure-body');
    const metrics = {
      width: doc.clientWidth,
      innerWidth: window.innerWidth,
      scrollWidth: doc.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      card: card.getBoundingClientRect().toJSON(),
      proto: { clientWidth: proto.clientWidth, scrollWidth: proto.scrollWidth },
      protoSource: !!document.querySelector('#proto .proto-source'),
      protoEditor: !!document.querySelector('#proto .proto-editor'),
      foot: foot.getBoundingClientRect().toJSON(),
      buttons: rects,
      buttonsOverlap: overlap,
      applyDisabled: document.getElementById('apply').disabled,
      legendDisplay: getComputedStyle(document.querySelector('.legend')).display,
      tree: {
        hidden: treeSection.hidden,
        bodyHidden: treeBody.hidden,
        clientWidth: treeBody.clientWidth,
        scrollWidth: treeBody.scrollWidth,
        section: treeSection.getBoundingClientRect().toJSON(),
        rows: treeBody.querySelectorAll('[role="treeitem"]').length,
        aliasRows: treeBody.querySelectorAll('.tree-alias').length,
        expandedRows: treeBody.querySelectorAll('.tree-expanded').length,
        depth: Math.max.apply(null, Array.from(treeBody.querySelectorAll('.tree-row')).map(function (row) {
          return parseInt(row.style.getPropertyValue('--tree-depth'), 10) || 0;
        })),
      },
    };
    parent.postMessage({ source: 'sr-responsive', key: '${width}-${scene.key}', metrics: metrics }, '*');
  }, 250);
});
</script>`;
  return panelHtml(scene.state)
    .replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, '')
    .replace('<script nonce="' + nonce + '" src=', harness + '\n<script nonce="' + nonce + '" src=');
}

const frames = WIDTHS.flatMap((width) =>
  scenes.map((scene) => {
    const file = resolve(outDir, `responsive-panel-${width}-${scene.key}.html`);
    writeFileSync(file, makePanelPage(width, scene), 'utf8');
    return `<iframe title="${width}px ${scene.key} panel" src="${pathToFileURL(file).toString()}" width="${width}" height="1100" style="width:${width}px;height:1100px;border:0;flex:none"></iframe>`;
  }),
).join('\n');

const wrapper = `<!doctype html>
<html><head><meta charset="utf-8"><style>
  html, body { margin: 0; background: #444; }
  .frames { display: flex; gap: 24px; align-items: flex-start; padding: 24px; }
  pre { background: #fff; color: #111; }
</style></head>
<body>
<div class="frames">
${frames}
</div>
<script>
  const received = {};
  window.addEventListener('message', function (event) {
    const data = event.data;
    if (!data || data.source !== 'sr-responsive') return;
    received[data.key] = data.metrics;
    if (Object.keys(received).length === ${WIDTHS.length * scenes.length}) {
      const pre = document.createElement('pre');
      pre.id = 'metrics';
      pre.textContent = JSON.stringify(received);
      document.body.appendChild(pre);
    }
  });
  // Fallback so the harness still reports when one frame failed to boot.
  setTimeout(function () {
    if (document.getElementById('metrics')) return;
    const pre = document.createElement('pre');
    pre.id = 'metrics';
    pre.textContent = JSON.stringify(received);
    document.body.appendChild(pre);
  }, 5000);
</script>
</body></html>`;

const wrapperFile = resolve(outDir, 'responsive-wrapper.html');
writeFileSync(wrapperFile, wrapper, 'utf8');

const result = spawnSync(
  edge,
  [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--hide-scrollbars',
    '--allow-file-access-from-files',
    `--user-data-dir=${resolve(outDir, 'responsive-profile')}`,
    '--window-size=1600,1200',
    '--virtual-time-budget=8000',
    '--dump-dom',
    pathToFileURL(wrapperFile).toString(),
  ],
  { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 120000 },
);

const dom = result.stdout || '';
const match = dom.match(/<pre id="metrics">([\s\S]*?)<\/pre>/);
if (!match) {
  console.error('[responsive-test] no metrics block found; Edge output:');
  console.error((dom || result.stderr || '').slice(0, 2000));
  process.exit(1);
}
const decoded = match[1]
  .replace(/&quot;/g, '"')
  .replace(/&amp;/g, '&')
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&#39;/g, "'");
const all = JSON.parse(decoded);

let failures = 0;
let checks = 0;

for (const width of WIDTHS) {
  const metrics = all[`${width}-default`];
  if (!metrics) {
    console.log(`✖ ${width}px: panel did not report metrics`);
    failures++;
    checks++;
    continue;
  }

  const results = [
    {
      name: `${width}px: iframe uses the requested width`,
      ok: metrics.width === width,
      detail: `client=${metrics.width} inner=${metrics.innerWidth}`,
    },
    {
      name: `${width}px: no horizontal page overflow`,
      ok: metrics.scrollWidth <= metrics.width + 1 && metrics.bodyScrollWidth <= metrics.width + 1,
      detail: `client=${metrics.width} scroll=${metrics.scrollWidth} body=${metrics.bodyScrollWidth}`,
    },
    {
      name: `${width}px: card fits the viewport`,
      ok: metrics.card.right <= metrics.width + 1 && metrics.card.left >= -1,
      detail: `left=${metrics.card.left.toFixed(1)} right=${metrics.card.right.toFixed(1)}`,
    },
    {
      name: `${width}px: prototype does not overflow`,
      ok: metrics.proto.scrollWidth <= metrics.proto.clientWidth + 1,
      detail: `client=${metrics.proto.clientWidth} scroll=${metrics.proto.scrollWidth}`,
    },
    {
      name: `${width}px: structure tree is visible, expanded and deep`,
      ok:
        metrics.tree.hidden === false &&
        metrics.tree.bodyHidden === false &&
        metrics.tree.rows >= 5 &&
        metrics.tree.depth >= 2,
      detail: JSON.stringify({
        hidden: metrics.tree.hidden,
        bodyHidden: metrics.tree.bodyHidden,
        rows: metrics.tree.rows,
        depth: metrics.tree.depth,
      }),
    },
    {
      name: `${width}px: structure tree does not scroll horizontally`,
      ok: metrics.tree.scrollWidth <= metrics.tree.clientWidth + 1,
      detail: `client=${metrics.tree.clientWidth} scroll=${metrics.tree.scrollWidth}`,
    },
    {
      name: `${width}px: typedef alias rows expose the expanded type`,
      ok: metrics.tree.aliasRows >= 1 && metrics.tree.expandedRows >= 1,
      detail: `alias=${metrics.tree.aliasRows} expanded=${metrics.tree.expandedRows}`,
    },
    {
      name: `${width}px: structure section stays inside the card`,
      ok:
        metrics.tree.section.left >= -1 &&
        metrics.tree.section.right <= metrics.width + 1 &&
        metrics.tree.section.width <= metrics.card.width + 1,
      detail: `l=${metrics.tree.section.left.toFixed(1)} r=${metrics.tree.section.right.toFixed(
        1,
      )} w=${metrics.tree.section.width.toFixed(1)} card=${metrics.card.width.toFixed(1)}`,
    },
    {
      name: `${width}px: footer buttons stay inside and do not overlap`,
      ok:
        !metrics.buttonsOverlap &&
        metrics.buttons.every(
          (rect) => rect.left >= -1 && rect.right <= metrics.width + 1 && rect.top >= -1,
        ),
      detail: JSON.stringify(
        metrics.buttons.map((rect) => ({ l: Math.round(rect.left), r: Math.round(rect.right), t: Math.round(rect.top) })),
      ),
    },
  ];

  for (const resultCheck of results) {
    checks++;
    console.log(`${resultCheck.ok ? '✔' : '✖'} ${resultCheck.name}${resultCheck.ok ? '' : `  → ${resultCheck.detail}`}`);
    if (!resultCheck.ok) failures++;
  }
}

for (const width of WIDTHS) {
  const metrics = all[`${width}-complex`];
  if (!metrics) {
    console.log(`✖ ${width}px complex: panel did not report metrics`);
    failures++;
    checks++;
    continue;
  }

  const results = [
    {
      name: `${width}px complex: iframe uses the requested width`,
      ok: metrics.width === width,
      detail: `client=${metrics.width} inner=${metrics.innerWidth}`,
    },
    {
      name: `${width}px complex: no horizontal page overflow`,
      ok: metrics.scrollWidth <= metrics.width + 1 && metrics.bodyScrollWidth <= metrics.width + 1,
      detail: `client=${metrics.width} scroll=${metrics.scrollWidth} body=${metrics.bodyScrollWidth}`,
    },
    {
      name: `${width}px complex: full declaration and editor are rendered`,
      ok: metrics.protoSource === true && metrics.protoEditor === true,
      detail: `source=${metrics.protoSource} editor=${metrics.protoEditor}`,
    },
    {
      name: `${width}px complex: prototype does not overflow`,
      ok: metrics.proto.scrollWidth <= metrics.proto.clientWidth + 1,
      detail: `client=${metrics.proto.clientWidth} scroll=${metrics.proto.scrollWidth}`,
    },
    {
      name: `${width}px complex: footer buttons stay inside and do not overlap`,
      ok:
        !metrics.buttonsOverlap &&
        metrics.buttons.every(
          (rect) => rect.left >= -1 && rect.right <= metrics.width + 1 && rect.top >= -1,
        ),
      detail: JSON.stringify(
        metrics.buttons.map((rect) => ({ l: Math.round(rect.left), r: Math.round(rect.right), t: Math.round(rect.top) })),
      ),
    },
  ];

  for (const resultCheck of results) {
    checks++;
    console.log(`${resultCheck.ok ? '✔' : '✖'} ${resultCheck.name}${resultCheck.ok ? '' : `  → ${resultCheck.detail}`}`);
    if (!resultCheck.ok) failures++;
  }
}

console.log(`\n[responsive-test] ${checks - failures}/${checks} checks passed`);
if (failures > 0) process.exit(1);
