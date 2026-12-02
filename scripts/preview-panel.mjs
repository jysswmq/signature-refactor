/**
 * Renders the panel HTML for several scenes into `.preview/` so the UI can be
 * screenshotted with headless Edge:
 *
 *   node scripts/preview-panel.mjs
 *   msedge --headless=new --screenshot=...
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { renderHtml } from '../src/webview/html.js';
import { getStrings } from '../src/i18n.js';
import { analyzeAt } from '../src/core/signature.js';
import { buildHierarchy } from '../src/core/hierarchy.js';

const root = resolve(import.meta.dirname, '..');
const outDir = resolve(root, '.preview');
mkdirSync(outDir, { recursive: true });

const nonce = 'preview-nonce-0123456789abcdef';

const DARK = {
  '--vscode-font-family': '-apple-system, "Segoe UI", system-ui, sans-serif',
  '--vscode-editor-font-family': '"Cascadia Code", Consolas, monospace',
  '--vscode-editor-foreground': '#cccccc',
  '--vscode-editor-background': '#1e1e1e',
  '--vscode-editorWidget-background': '#252526',
  '--vscode-editorWidget-border': '#3c3c3c',
  '--vscode-textCodeBlock-background': 'rgba(255,255,255,.055)',
  '--vscode-descriptionForeground': '#9d9d9d',
  '--vscode-focusBorder': '#0078d4',
  '--vscode-list-hoverBackground': 'rgba(255,255,255,.06)',
  '--vscode-badge-background': '#4d4d4d',
  '--vscode-badge-foreground': '#ffffff',
  '--vscode-button-background': '#0e639c',
  '--vscode-button-foreground': '#ffffff',
  '--vscode-button-hoverBackground': '#1177bb',
  '--vscode-button-secondaryBackground': '#3a3d41',
  '--vscode-button-secondaryForeground': '#cccccc',
  '--vscode-button-secondaryHoverBackground': '#45494e',
  '--vscode-input-background': '#2d2d2d',
  '--vscode-input-foreground': '#cccccc',
  '--vscode-input-border': '#3c3c3c',
  '--vscode-errorForeground': '#f48771',
  '--vscode-editorWarning-foreground': '#cca700',
};

const LIGHT = {
  '--vscode-font-family': '-apple-system, "Segoe UI", system-ui, sans-serif',
  '--vscode-editor-font-family': '"Cascadia Code", Consolas, monospace',
  '--vscode-editor-foreground': '#3b3b3b',
  '--vscode-editor-background': '#ffffff',
  '--vscode-editorWidget-background': '#f8f8f8',
  '--vscode-editorWidget-border': '#d4d4d4',
  '--vscode-textCodeBlock-background': 'rgba(0,0,0,.045)',
  '--vscode-descriptionForeground': '#717171',
  '--vscode-focusBorder': '#0090f1',
  '--vscode-list-hoverBackground': 'rgba(0,0,0,.05)',
  '--vscode-badge-background': '#c4c4c4',
  '--vscode-badge-foreground': '#333333',
  '--vscode-button-background': '#0078d4',
  '--vscode-button-foreground': '#ffffff',
  '--vscode-button-hoverBackground': '#026ec1',
  '--vscode-button-secondaryBackground': '#e5e5e5',
  '--vscode-button-secondaryForeground': '#3b3b3b',
  '--vscode-button-secondaryHoverBackground': '#dcdcdc',
  '--vscode-input-background': '#ffffff',
  '--vscode-input-foreground': '#3b3b3b',
  '--vscode-input-border': '#cecece',
  '--vscode-errorForeground': '#e51400',
  '--vscode-editorWarning-foreground': '#bf8803',
};

const cppState = {
  langLabel: 'C++',
  style: 'cpp',
  returnTypePosition: 'before',
  syntax: 'function',
  canEditName: true,
  hasReturnType: true,
  name: 'format_record',
  returnType: 'std::string',
  params: [
    { id: 0, name: 'record', type: 'const Record &', mode: 'named', variadic: false, optional: false },
    { id: 2, name: 'verbose', type: 'bool', mode: 'named', variadic: false, optional: false },
    { id: 1, name: 'indent', type: 'int', mode: 'named', variadic: false, optional: false },
  ],
  stats: {
    changed: true,
    totalCalls: 4,
    reorderedCalls: 3,
    skippedCalls: 1,
    nameChanged: false,
    returnTypeChanged: false,
    renamedParams: 0,
    retypedParams: 0,
    paramOrderChanged: true,
    editCount: 12,
  },
  longPressMs: 200,
  maxImpactItems: 20,
  fileLine: 'src/format.cpp:42',
  subtitle: 'src/format.cpp:42 · std::string format_record(const Record &record, bool verbose, int indent)',
  previews: [
    { line: 88, status: 'reordered', before: 'format_record(r, 2, true)', after: 'format_record(r, true, 2)', detail: '' },
    { line: 129, status: 'reordered', before: 'format_record(item, 0, false)', after: 'format_record(item, false, 0)', detail: '' },
    { line: 157, status: 'skipped', before: 'format_record(entry)', after: '', detail: '只传了前 1 个实参，无法表达新的参数顺序' },
    { line: 201, status: 'reordered', before: 'format_record(*it, level, true)', after: 'format_record(*it, true, level)', detail: '' },
  ],
  warnings: [
    { message: '这个文件里有多个同名声明（可能是重载）。调用处按“名字 + 实参个数”匹配，请在预览列表里确认后再应用。' },
  ],
};

const nestedSource =
  'typedef int (*Function_Pointer)(int,int);\n' +
  'Function_Pointer Function_shift(int shift, Function_Pointer srcF) {\n' +
  '    return 0;\n' +
  '}\n';
const nestedAnalysis = analyzeAt(nestedSource, nestedSource.indexOf('Function_shift'), 'c');
const nestedDecl = nestedAnalysis.declarations[0];
const nestedStructure = buildHierarchy(nestedDecl, { typedefs: nestedAnalysis.typedefs });

const nestedState = {
  langLabel: 'C',
  style: 'cpp',
  returnTypePosition: 'before',
  syntax: 'function',
  canEditName: true,
  hasReturnType: true,
  name: nestedDecl.name,
  returnType: nestedDecl.returnType.text,
  params: nestedDecl.params.map((param) => ({
    id: param.index,
    name: param.name,
    type: param.type,
    mode: param.mode,
    variadic: param.variadic,
    optional: param.optional,
  })),
  stats: null,
  longPressMs: 200,
  maxImpactItems: 20,
  fileLine: 'samples/question.c:37',
  subtitle:
    'samples/question.c:37 · Function_Pointer Function_shift(int shift, Function_Pointer srcF)',
  previews: [
    {
      line: 67,
      status: 'unchanged',
      before: 'Function_Pointer shiftedFunc = Function_shift(shift, functionTable[i].func);',
      after: '',
      detail: '',
    },
  ],
  warnings: [],
  structure: nestedStructure,
  structureEnabled: true,
  structureOpen: true,
  structureForced: true,
  structureOnly: false,
  returnTypeReadonly: false,
  structuredSignature: nestedDecl.signatureText,
};

const tsState = {
  langLabel: 'TypeScript',
  style: 'ts',
  returnTypePosition: 'after',
  syntax: 'method',
  canEditName: true,
  hasReturnType: false,
  name: 'load',
  returnType: '',
  params: [
    { id: 0, name: 'id', type: 'number', mode: 'named', variadic: false, optional: false },
    { id: 1, name: 'options', type: 'LoadOptions', mode: 'named', variadic: false, optional: true },
    { id: 2, name: 'args', type: 'string[]', mode: 'named', variadic: true, optional: false },
  ],
  longPressMs: 200,
  maxImpactItems: 20,
  fileLine: 'src/store.ts:118',
  subtitle: 'src/store.ts:118 · load(id: number, options?: LoadOptions, ...args: string[])',
  previews: [
    { line: 140, status: 'reordered', before: 'this.load(7, opts, "a")', after: 'this.load("a", 7, opts)', detail: '' },
    { line: 152, status: 'unchanged', before: 'store.load(3)', after: '', detail: '' },
  ],
  warnings: [],
  errors: [{ message: '参数名 “options” 与函数名相同' }],
};

const wideState = {
  ...cppState,
  name: 'render_pipeline',
  returnType: 'void',
  params: [
    { id: 0, name: 'device', type: 'const VkDevice &', mode: 'named', variadic: false, optional: false },
    { id: 1, name: 'pipeline', type: 'Pipeline *', mode: 'named', variadic: false, optional: false },
    { id: 2, name: '', type: 'std::uint32_t', mode: 'unnamed', variadic: false, optional: false },
    { id: 3, name: 'flags', type: 'RenderFlags', mode: 'named', variadic: false, optional: false },
    { id: 4, name: '', type: '...', mode: 'unnamed', variadic: true, optional: false },
  ],
  subtitle: 'src/pipeline.cpp:207 · void render_pipeline(const VkDevice &device, Pipeline *pipeline, std::uint32_t, RenderFlags flags, ...)',
  previews: [
    { line: 233, status: 'reordered', before: 'render_pipeline(dev, &pipe, 3, RenderFlags::None, extra)', after: 'render_pipeline(dev, extra, &pipe, 3, RenderFlags::None)', detail: '' },
  ],
  warnings: [],
};

const emptyState = {
  langLabel: 'C',
  style: 'cpp',
  returnTypePosition: 'before',
  syntax: 'function',
  canEditName: true,
  hasReturnType: true,
  name: 'reset',
  returnType: 'void',
  params: [],
  longPressMs: 200,
  maxImpactItems: 20,
  fileLine: 'src/reset.c:12',
  subtitle: 'src/reset.c:12 · void reset(void)',
  previews: [],
  warnings: [],
};

const scenes = [
  { name: 'cpp-dark', state: cppState, theme: DARK, actions: '' },
  {
    name: 'cpp-light',
    state: cppState,
    theme: LIGHT,
    actions: "document.body.classList.add('vscode-light');",
  },
  { name: 'structure-dark', state: nestedState, theme: DARK, actions: '' },
  {
    name: 'structure-light',
    state: nestedState,
    theme: LIGHT,
    actions: "document.body.classList.add('vscode-light');",
  },
  {
    name: 'ts-light',
    state: tsState,
    theme: LIGHT,
    actions: "document.body.classList.add('vscode-light');",
  },
  {
    name: 'editing',
    state: cppState,
    theme: DARK,
    actions: `
      const chips = document.querySelectorAll('.group .chip-name');
      if (chips[1]) chips[1].click();
    `,
  },
  {
    name: 'dragging',
    state: cppState,
    theme: DARK,
    actions: `
      const groups = document.querySelectorAll('.group');
      if (groups[1]) {
        groups[1].classList.add('is-dragging');
        document.body.classList.add('is-dragging');
      }
      if (groups[0]) groups[0].classList.add('drop-after');
    `,
  },
  { name: 'wide', state: wideState, theme: DARK, actions: '' },
  { name: 'empty', state: emptyState, theme: LIGHT, actions: '' },
];

const previewUi = {
  locale: 'zh-cn',
  strings: getStrings('zh-cn'),
  fontFamily: '',
  fontSize: 13,
  codeFontFamily: '',
  codeFontSize: 0,
  colorTheme: 'auto',
  accentColor: '',
  groupBorderColor: '',
};

for (const scene of scenes) {
  const html = renderHtml({
    cspSource: pathToFileURL(root).toString(),
    nonce,
    cssUri: pathToFileURL(resolve(root, 'media/panel.css')).toString(),
    jsUri: pathToFileURL(resolve(root, 'media/panel.js')).toString(),
    state: { ...scene.state, ui: scene.ui || previewUi },
  });

  const themeVars = Object.entries(scene.theme)
    .map(([key, value]) => `${key}: ${value};`)
    .join('\n    ');

  const bootValidation = JSON.stringify({
    errors: scene.state.errors || [],
    warnings: scene.state.warnings || [],
    previews: scene.state.previews || [],
    stats: scene.state.stats || null,
    signature: '',
  }).replace(/</g, '\\u003c');

  const harness = `<script nonce="${nonce}">window.acquireVsCodeApi = function () {
  return { postMessage: function (msg) { console.log('[webview->host]', JSON.stringify(msg)); } };
};</script>
<style>
  :root {
    ${themeVars}
  }
  body { background: var(--vscode-editor-background); }
</style>`;

  const patched = html
    .replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, '')
    .replace('<script nonce="' + nonce + '" src=', harness + '\n<script nonce="' + nonce + '" src=')
    .replace('</body>', `<script nonce="${nonce}">window.addEventListener('load', function () {
      window.postMessage({ type: 'validation', payload: ${bootValidation} }, '*');
      ${scene.actions}
    });</script>\n</body>`);

  writeFileSync(resolve(outDir, `panel-${scene.name}.html`), patched, 'utf8');
  console.log('wrote', resolve(outDir, `panel-${scene.name}.html`));
}
