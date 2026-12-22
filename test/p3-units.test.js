import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inflateRawSync } from 'node:zlib';

import { FakeDocument, Uri, host, resetHost } from './fake-vscode.js';
import { createTempDir } from './temp.js';

const root = resolve(import.meta.dirname, '..');
const bundlePath = resolve(createTempDir('p3-units'), 'p3-units.mjs');

await build({
  stdin: {
    contents: `
      export * as workspaceCalls from './src/host/workspace-calls.js';
      export * as taskPool from './src/host/task-pool.js';
      export * as confidence from './src/host/confidence.js';
      export * as diff from './src/host/diff.js';
      export * as config from './src/host/config.js';
      export { analyzeText, initialPreviews, limitOf } from './src/host/session.js';
    `,
    resolveDir: root,
    loader: 'js',
  },
  outfile: bundlePath,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node18',
  logLevel: 'silent',
  alias: { vscode: resolve(root, 'test/fake-vscode.js') },
});

const units = await import(pathToFileURL(bundlePath).href);

const ACTIVE_CPP =
  'int combine(int a, int b) { return a + b; }\nvoid use() { combine(1, 2); }\n';

function callsText(count) {
  const calls = Array.from({ length: count }, (_, index) => `  combine(${index}, ${index + 1});`);
  return `void useMany() {\n${calls.join('\n')}\n}\n`;
}

function setupWorkspace(specs, options = {}) {
  resetHost();
  const activeFile = options.activeFile || '/ws/active.cpp';
  const activeLang = options.activeLang || 'cpp';
  const activeText = options.activeText || ACTIVE_CPP;
  const active = new FakeDocument({ text: activeText, languageId: activeLang, fileName: activeFile });
  const documents = [active];
  for (const spec of specs) {
    documents.push(
      new FakeDocument({
        text: spec.text,
        languageId: spec.languageId || activeLang,
        fileName: spec.fileName,
      }),
    );
  }
  host.documents = documents;
  host.workspaceFolders = [{ uri: Uri.file('/ws'), name: 'ws', index: 0 }];
  host.findFilesResult = options.findFilesResult || specs.map((spec) => Uri.file(spec.fileName));
  const analysis = units.analyzeText(
    activeText,
    options.offset === undefined ? activeText.indexOf('combine') : options.offset,
    activeLang,
  );
  assert.ok(analysis && analysis.model, 'active analysis succeeds');
  return { active, analysis };
}

/* ------------------------------------------------------------------ */
/* task-pool                                                           */
/* ------------------------------------------------------------------ */

test('task-pool keeps bounded concurrency, input order, defaults and cancellation', async () => {
  const { mapLimit, DEFAULT_CONCURRENCY, MAX_CONCURRENCY } = units.taskPool;
  assert.equal(DEFAULT_CONCURRENCY, 4);
  assert.equal(MAX_CONCURRENCY, 8);

  const items = Array.from({ length: 12 }, (_, index) => index);
  const track = (delayFor) => {
    let active = 0;
    let max = 0;
    return {
      get max() {
        return max;
      },
      worker: async (item) => {
        active++;
        max = Math.max(max, active);
        await new Promise((done) => setTimeout(done, delayFor(item)));
        active--;
        return `item-${item}`;
      },
    };
  };

  const limited = track((item) => (item % 3) * 3 + 1);
  const result = await mapLimit(items, 3, limited.worker);
  assert.equal(result.cancelled, false);
  assert.deepEqual(result.results, items.map((item) => `item-${item}`));
  assert.ok(limited.max <= 3, `max active ${limited.max} <= 3`);
  assert.ok(limited.max >= 2, 'pool actually runs tasks in parallel');

  const defaults = track(() => 4);
  await mapLimit(items, undefined, defaults.worker);
  assert.equal(defaults.max, 4);

  const invalid = track(() => 4);
  await mapLimit(items, 0, invalid.worker);
  assert.equal(invalid.max, 4);

  const clamped = track(() => 4);
  await mapLimit(Array.from({ length: 20 }, (_, index) => index), 999, clamped.worker);
  assert.equal(clamped.max, 8);

  let emptyCalls = 0;
  const empty = await mapLimit([], 3, async () => {
    emptyCalls++;
  });
  assert.deepEqual(empty, { results: [], cancelled: false });
  assert.equal(emptyCalls, 0);

  let preCalls = 0;
  const pre = await mapLimit(items, 2, async () => {
    preCalls++;
  }, () => true);
  assert.equal(pre.cancelled, true);
  assert.equal(preCalls, 0);

  let seen = 0;
  const mid = await mapLimit(
    items,
    1,
    async (item) => {
      seen++;
      return item * 2;
    },
    () => seen >= 2,
  );
  assert.equal(mid.cancelled, true);
  assert.equal(seen, 2);
  assert.equal(mid.results[0], 0);
  assert.equal(mid.results[1], 2);
});

/* ------------------------------------------------------------------ */
/* workspace scanner                                                   */
/* ------------------------------------------------------------------ */

test('workspace scanner defaults, prefilter, language family and exclusion filters', async () => {
  const { scanWorkspaceCallSites, SCAN_EXCLUDE, MAX_SCAN_FILES, MAX_SCAN_SITES, MAX_SCAN_CHARS } =
    units.workspaceCalls;
  assert.equal(MAX_SCAN_FILES, 120);
  assert.equal(MAX_SCAN_SITES, 300);
  assert.equal(MAX_SCAN_CHARS, 2 * 1024 * 1024);

  const a = { fileName: '/ws/calls/a.cpp', languageId: 'cpp', text: callsText(2) };
  const b = { fileName: '/ws/other/b.cpp', languageId: 'cpp', text: 'int other() { return 1; }\n' };
  const c = { fileName: '/ws/calls/c.cpp', languageId: 'cpp', text: callsText(5) };
  const ts = { fileName: '/ws/not-ts.ts', languageId: 'typescript', text: callsText(1) };
  const java = { fileName: '/ws/not-java.java', languageId: 'java', text: callsText(1) };
  const h = { fileName: '/ws/include/d.hpp', languageId: 'cpp', text: callsText(1) };
  const { active, analysis } = setupWorkspace([a, b, c, ts, java, h]);
  host.findFilesResult = [active.uri, ...host.findFilesResult];

  const result = await scanWorkspaceCallSites({ document: active, analysis });
  assert.equal(result.error, '');
  assert.equal(result.cancelled, false);
  assert.equal(result.truncated, false);
  assert.equal(result.candidateFiles, 7);
  // Active file is skipped; b is scanned (prefilter pass) but yields no entry;
  // ts/java fail the language-family filter and are not counted as scanned.
  assert.equal(result.scannedFiles, 4);
  assert.equal(result.files.length, 3);
  assert.equal(result.totalSites, 2 + 5 + 1);
  assert.deepEqual(
    result.files.map((file) => file.file),
    ['/ws/calls/a.cpp', '/ws/calls/c.cpp', '/ws/include/d.hpp'],
  );
  for (const entry of result.files) {
    assert.ok(entry.uid && entry.uri && entry.document && entry.text && entry.mask);
    assert.equal(entry.version, 1);
    assert.deepEqual(entry.stat, { mtime: 1, size: 0 });
  }
  assert.equal(host.findFilesCalls.length, 1);
  const call = host.findFilesCalls[0];
  assert.ok(call.include.startsWith('**/*.{c,h,cc'));
  assert.equal(call.exclude, SCAN_EXCLUDE);
  assert.ok(SCAN_EXCLUDE.includes('node_modules'));
  assert.ok(SCAN_EXCLUDE.includes('dist'));
  assert.equal(call.maxResults, 121);
  assert.ok(!host.openDocumentCalls.some((uri) => uri.fsPath === active.uri.fsPath));
  assert.equal(host.openDocumentCalls.length, 6);
});

test('workspace path normalization folds case on Windows and macOS only', () => {
  const { normalizePath } = units.workspaceCalls;
  assert.equal(normalizePath('C:\\Work\\Project\\File.ts', 'win32'), 'c:/work/project/file.ts');
  assert.equal(normalizePath('/Users/Jin/Project/File.ts', 'darwin'), '/users/jin/project/file.ts');
  assert.equal(normalizePath('/Users/Jin/Project/', 'darwin'), '/users/jin/project');
  assert.equal(normalizePath('/Users/Jin/Project/File.ts', 'linux'), '/Users/Jin/Project/File.ts');
  assert.equal(normalizePath('', 'darwin'), '');
});

test('workspace scanner filters TypeScript and generic families by language id', async () => {
  const tsActive =
    'function combine(a: number, b: number) { return a + b; }\nfunction use() { combine(1, 2); }\n';
  const tsSetup = setupWorkspace(
    [
      { fileName: '/ws/a.ts', languageId: 'typescript', text: 'function ua() { combine(3, 4); }\n' },
      { fileName: '/ws/b.js', languageId: 'javascript', text: 'function ub() { combine(5, 6); }\n' },
      { fileName: '/ws/c.cpp', languageId: 'cpp', text: 'void uc() { combine(7, 8); }\n' },
    ],
    { activeFile: '/ws/active.ts', activeLang: 'typescript', activeText: tsActive },
  );
  const tsResult = await units.workspaceCalls.scanWorkspaceCallSites({
    document: tsSetup.active,
    analysis: tsSetup.analysis,
  });
  assert.equal(host.findFilesCalls[0].include, '**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}');
  assert.equal(tsResult.scannedFiles, 2);
  assert.deepEqual(
    tsResult.files.map((file) => file.file),
    ['/ws/a.ts', '/ws/b.js'],
  );
  assert.equal(tsResult.totalSites, 2);

  const javaActive =
    'class A { static int combine(int a, int b) { return a + b; } void use() { combine(1, 2); } }\n';
  const javaSetup = setupWorkspace(
    [
      { fileName: '/ws/B.java', languageId: 'java', text: 'class B { void use() { combine(3, 4); } }\n' },
      {
        fileName: '/ws/C.java',
        languageId: 'typescript',
        text: 'class C { void use() { combine(5, 6); } }\n',
      },
    ],
    { activeFile: '/ws/A.java', activeLang: 'java', activeText: javaActive },
  );
  const javaResult = await units.workspaceCalls.scanWorkspaceCallSites({
    document: javaSetup.active,
    analysis: javaSetup.analysis,
  });
  assert.equal(host.findFilesCalls[0].include, '**/*.{java}');
  assert.equal(javaResult.scannedFiles, 1);
  assert.deepEqual(javaResult.files.map((file) => file.file), ['/ws/B.java']);

  resetHost();
  const unsupported = await units.workspaceCalls.scanWorkspaceCallSites({
    document: new FakeDocument({ text: 'x', languageId: 'plaintext', fileName: '/ws/a.txt' }),
    analysis: { info: { id: 'plaintext', family: 'generic', style: 'cpp' }, model: { name: 'x' } },
  });
  assert.equal(host.findFilesCalls, undefined);
  assert.deepEqual(unsupported, {
    files: [],
    scannedFiles: 0,
    candidateFiles: 0,
    totalSites: 0,
    truncated: false,
    cancelled: false,
    error: '',
  });
});

test('workspace scanner caps files, sites and size at whole-file boundaries', async () => {
  const { scanWorkspaceCallSites } = units.workspaceCalls;

  // Explicit file cap: findFiles is asked for limit + 1 candidates.
  const manyFiles = [1, 2, 3, 4].map((n) => ({
    fileName: `/ws/f${n}.cpp`,
    languageId: 'cpp',
    text: callsText(1),
  }));
  const fileCapSetup = setupWorkspace(manyFiles);
  const fileCap = await scanWorkspaceCallSites({
    document: fileCapSetup.active,
    analysis: fileCapSetup.analysis,
    maxFiles: 2,
  });
  assert.equal(host.findFilesCalls[0].maxResults, 3);
  assert.equal(fileCap.candidateFiles, 3);
  assert.equal(fileCap.truncated, true);
  assert.equal(fileCap.scannedFiles, 2);
  assert.equal(fileCap.files.length, 2);
  assert.equal(host.openDocumentCalls.length, 2);

  // Default 120-file cap: 121 returned candidates are truncated to 120 opens.
  const defaultFileSetup = setupWorkspace([]);
  host.findFilesResult = Array.from({ length: 121 }, (_, index) => Uri.file(`/ws/missing/f${index}.cpp`));
  const defaultFileCap = await scanWorkspaceCallSites({
    document: defaultFileSetup.active,
    analysis: defaultFileSetup.analysis,
  });
  assert.equal(host.findFilesCalls[0].maxResults, 121);
  assert.equal(defaultFileCap.candidateFiles, 121);
  assert.equal(defaultFileCap.truncated, true);
  assert.equal(defaultFileCap.scannedFiles, 0);
  assert.equal(defaultFileCap.files.length, 0);
  assert.equal(host.openDocumentCalls.length, 120);

  // Explicit site cap stops after the whole file that crosses the cap.
  const siteCapSetup = setupWorkspace([
    { fileName: '/ws/a.cpp', languageId: 'cpp', text: callsText(2) },
    { fileName: '/ws/b.cpp', languageId: 'cpp', text: callsText(2) },
    { fileName: '/ws/c.cpp', languageId: 'cpp', text: callsText(3) },
  ]);
  const siteCap = await scanWorkspaceCallSites({
    document: siteCapSetup.active,
    analysis: siteCapSetup.analysis,
    maxSites: 3,
  });
  assert.equal(siteCap.totalSites, 4);
  assert.equal(siteCap.truncated, true);
  assert.equal(siteCap.files.length, 2);
  assert.deepEqual(
    siteCap.files.map((file) => file.sites.length),
    [2, 2],
  );
  assert.deepEqual(siteCap.files.map((file) => file.file), ['/ws/a.cpp', '/ws/b.cpp']);

  // Default 300-site cap triggers on a single 301-site file, keeping all 301 sites.
  const defaultSiteSetup = setupWorkspace([
    { fileName: '/ws/huge.cpp', languageId: 'cpp', text: callsText(301) },
  ]);
  const defaultSiteCap = await scanWorkspaceCallSites({
    document: defaultSiteSetup.active,
    analysis: defaultSiteSetup.analysis,
  });
  assert.equal(defaultSiteCap.totalSites, 301);
  assert.equal(defaultSiteCap.files.length, 1);
  assert.equal(defaultSiteCap.files[0].sites.length, 301);
  assert.equal(defaultSiteCap.truncated, true);

  // Size cap: oversized files are skipped without being counted as scanned;
  // the textual prefilter does not bypass the size check.
  const sizeSetup = setupWorkspace([
    { fileName: '/ws/short.cpp', languageId: 'cpp', text: 'void s() { combine(1, 2); }\n' },
    {
      fileName: '/ws/big.cpp',
      languageId: 'cpp',
      text: `void big() { combine(1, 2); }\n${'// padding line to exceed the limit\n'.repeat(4)}`,
    },
  ]);
  const sizeCap = await scanWorkspaceCallSites({
    document: sizeSetup.active,
    analysis: sizeSetup.analysis,
    maxChars: 64,
  });
  assert.equal(sizeCap.truncated, false);
  assert.equal(sizeCap.scannedFiles, 1);
  assert.deepEqual(sizeCap.files.map((file) => file.file), ['/ws/short.cpp']);
  assert.equal(sizeCap.totalSites, 1);
});

test('workspace scanner reports errors and cancels before or during the pool', async () => {
  const { scanWorkspaceCallSites } = units.workspaceCalls;

  const setup = setupWorkspace([
    { fileName: '/ws/a.cpp', languageId: 'cpp', text: callsText(1) },
    { fileName: '/ws/b.cpp', languageId: 'cpp', text: callsText(1) },
  ]);
  const bad = await scanWorkspaceCallSites({ document: setup.active, analysis: {} });
  assert.equal(bad.error, 'analysis');
  assert.equal(host.findFilesCalls, undefined);

  host.findFilesError = 'disk offline';
  const searched = await scanWorkspaceCallSites({
    document: setup.active,
    analysis: setup.analysis,
  });
  assert.equal(searched.error, 'search');
  assert.equal(searched.files.length, 0);
  assert.equal(host.openDocumentCalls, undefined);

  const cancelledSetup = setupWorkspace([
    { fileName: '/ws/a.cpp', languageId: 'cpp', text: callsText(1) },
    { fileName: '/ws/b.cpp', languageId: 'cpp', text: callsText(1) },
  ]);
  const preCancelled = await scanWorkspaceCallSites({
    document: cancelledSetup.active,
    analysis: cancelledSetup.analysis,
    isCancelled: () => true,
  });
  assert.equal(preCancelled.cancelled, true);
  assert.equal(preCancelled.files.length, 0);
  assert.equal(host.openDocumentCalls, undefined);

  const midSetup = setupWorkspace([
    { fileName: '/ws/a.cpp', languageId: 'cpp', text: callsText(1) },
    { fileName: '/ws/b.cpp', languageId: 'cpp', text: callsText(1) },
    { fileName: '/ws/c.cpp', languageId: 'cpp', text: callsText(1) },
    { fileName: '/ws/d.cpp', languageId: 'cpp', text: callsText(1) },
  ]);
  let checks = 0;
  const midCancelled = await scanWorkspaceCallSites({
    document: midSetup.active,
    analysis: midSetup.analysis,
    concurrency: 1,
    isCancelled: () => ++checks > 2,
  });
  assert.equal(midCancelled.cancelled, true);
  assert.equal(midCancelled.files.length, 0);
  assert.equal(midCancelled.scannedFiles, 0);
  assert.equal(host.openDocumentCalls.length, 2);
});

test('workspace scanner pairs C/C++ headers and implementations through #include', async () => {
  const { scanWorkspaceCallSites } = units.workspaceCalls;

  const sourceText = [
    '#include "defs.h"',
    '',
    'int combine(int a, int b) {',
    '  return a + b;',
    '}',
    '',
    'void runMain() {',
    '  combine(1, 2);',
    '}',
    '',
  ].join('\n');
  const headerText = 'int combine(int a, int b);\n';
  const otherText = [
    '#include "defs.h"',
    'void runOther() {',
    '  combine(3, 4);',
    '}',
    '',
  ].join('\n');
  const sourceSetup = setupWorkspace(
    [
      { fileName: '/ws/defs.h', languageId: 'cpp', text: headerText },
      { fileName: '/ws/other.cpp', languageId: 'cpp', text: otherText },
    ],
    { activeFile: '/ws/main.cpp', activeLang: 'cpp', activeText: sourceText },
  );
  const fromSource = await scanWorkspaceCallSites({
    document: sourceSetup.active,
    analysis: sourceSetup.analysis,
  });
  const byFile = new Map(fromSource.files.map((file) => [file.file, file]));
  const header = byFile.get('/ws/defs.h');
  assert.ok(header, 'the included header is scanned as a paired declaration file');
  assert.equal(header.paired, true);
  assert.equal(header.declarations.length, 1);
  assert.equal(header.declarations[0].name, 'combine');
  assert.deepEqual(header.sites, []);
  const other = byFile.get('/ws/other.cpp');
  assert.ok(other);
  assert.equal(other.paired, false, 'sharing the same header does not pair the active file');
  assert.equal(other.sites.length, 1);

  const headerSetup = setupWorkspace(
    [{ fileName: '/ws/main.cpp', languageId: 'cpp', text: sourceText }],
    { activeFile: '/ws/defs.h', activeLang: 'cpp', activeText: headerText },
  );
  const fromHeader = await scanWorkspaceCallSites({
    document: headerSetup.active,
    analysis: headerSetup.analysis,
  });
  const implementation = fromHeader.files.find((file) => file.file === '/ws/main.cpp');
  assert.ok(implementation, 'a file that includes the active header is paired');
  assert.equal(implementation.paired, true);
  assert.equal(implementation.declarations.length, 1);
  assert.equal(implementation.sites.length, 1);
});

test('workspace scanner resolves TS/JS module edges including .js to .ts and barrels', async () => {
  const { scanWorkspaceCallSites } = units.workspaceCalls;
  const activeText = 'export function combine(a: number, b: number): number {\n  return a + b;\n}\n';
  const useText = [
    "import { combine } from './a.js';",
    'export function run(): number {',
    '  return combine(1, 2);',
    '}',
    '',
  ].join('\n');
  const barrelText = "export * from './a';\n";
  const consumerText = "import { combine } from './barrel';\ncombine(3, 4);\n";
  const packageText = "import { combine } from 'some-pkg';\ncombine(5, 6);\n";
  const setup = setupWorkspace(
    [
      { fileName: '/ws/src/b.ts', languageId: 'typescript', text: useText },
      { fileName: '/ws/src/barrel.ts', languageId: 'typescript', text: barrelText },
      { fileName: '/ws/src/use-barrel.ts', languageId: 'typescript', text: consumerText },
      { fileName: '/ws/src/pkg.ts', languageId: 'typescript', text: packageText },
    ],
    { activeFile: '/ws/src/a.ts', activeLang: 'typescript', activeText },
  );
  const result = await scanWorkspaceCallSites({
    document: setup.active,
    analysis: setup.analysis,
  });
  const activeUid = setup.active.uri.toString();
  const barrelUid = Uri.file('/ws/src/barrel.ts').toString();
  assert.ok(result.activeModule, 'the active module syntax is returned');
  assert.equal(result.activeModule.exportDecls.some((decl) => decl.name === 'combine'), true);
  assert.ok(result.moduleMeta instanceof Map);

  const direct = result.moduleMeta.get(Uri.file('/ws/src/b.ts').toString());
  assert.ok(direct && direct.module);
  assert.equal(direct.module.references[0].source, './a.js');
  assert.equal(direct.module.references[0].target, activeUid);

  const barrel = result.moduleMeta.get(barrelUid);
  assert.ok(barrel && barrel.module);
  assert.equal(barrel.module.references[0].kind, 'exportAll');
  assert.equal(barrel.module.references[0].target, activeUid);

  const consumer = result.moduleMeta.get(Uri.file('/ws/src/use-barrel.ts').toString());
  assert.ok(consumer && consumer.module);
  assert.equal(consumer.module.references[0].target, barrelUid);

  const pkg = result.moduleMeta.get(Uri.file('/ws/src/pkg.ts').toString());
  assert.ok(pkg && pkg.module);
  assert.equal(pkg.module.references[0].target, null, 'non-relative package specifiers stay unresolved');

  const scannedFiles = new Set(result.files.map((file) => file.file));
  assert.equal(scannedFiles.has('/ws/src/b.ts'), true);
  assert.equal(scannedFiles.has('/ws/src/use-barrel.ts'), true);
  assert.equal(scannedFiles.has('/ws/src/pkg.ts'), true);
  assert.equal(scannedFiles.has('/ws/src/barrel.ts'), false, 'a pure barrel needs no call rows');
});

/* ------------------------------------------------------------------ */
/* confidence pool                                                     */
/* ------------------------------------------------------------------ */

test('confidence resolver uses the bounded pool, preserves site order and honours limits', async () => {
  const text = `int combine(int a, int b) { return a + b; }\n${callsText(6)}`;
  resetHost();
  const document = new FakeDocument({ text, languageId: 'cpp', fileName: '/ws/demo.cpp' });
  const analysis = units.analyzeText(text, text.indexOf('combine'), 'cpp');
  const siteCount = analysis.sites.length;
  assert.equal(siteCount, 6);

  let active = 0;
  let max = 0;
  host.definitionHandler = async () => {
    active++;
    max = Math.max(max, active);
    await new Promise((done) => setTimeout(done, active === 1 ? 10 : 2));
    active--;
    return [];
  };
  const results = await units.confidence.resolveCallSiteConfidence(document, analysis, {
    concurrency: 2,
  });
  assert.equal(results.length, siteCount);
  assert.deepEqual(results.map((item) => item.id), analysis.sites.map((site) => site.index));
  assert.deepEqual(results.map((item) => item.level), Array(siteCount).fill('unverified'));
  assert.ok(max <= 2, `max active ${max} <= 2`);
  assert.equal(max, 2);
  assert.equal(host.definitionCalls.length, siteCount);
  assert.equal(host.definitionCalls[0].uri, document.uri);
  assert.deepEqual(host.definitionCalls[0].position, document.positionAt(analysis.sites[0].nameStart));

  resetHost();
  host.definitionHandler = async () => [];
  const limited = await units.confidence.resolveCallSiteConfidence(document, analysis, {
    limit: 2,
    concurrency: 2,
  });
  assert.equal(limited.length, 2);
  assert.deepEqual(limited.map((item) => item.id), [0, 1]);
  assert.equal(host.definitionCalls.length, 2);

  resetHost();
  let calls = 0;
  let cancelled = false;
  host.definitionHandler = async () => {
    calls++;
    if (calls === 1) cancelled = true;
    return [];
  };
  const stopped = await units.confidence.resolveCallSiteConfidence(document, analysis, {
    concurrency: 1,
    isCancelled: () => cancelled,
  });
  assert.equal(calls, 1);
  assert.equal(stopped.length, siteCount);
  assert.ok(stopped.every((item) => item.level === 'unverified'));
  assert.deepEqual(stopped.map((item) => item.id), analysis.sites.map((site) => site.index));
});

/* ------------------------------------------------------------------ */
/* diff virtual documents                                              */
/* ------------------------------------------------------------------ */

test('diff helper serves virtual before/after content and appends extras', async () => {
  const { registerPreviewSupport, showSignatureDiff, DIFF_SCHEME } = units.diff;
  resetHost();
  const subscriptions = [];
  registerPreviewSupport({ subscriptions });
  assert.equal(subscriptions.length, 1);
  const provider = host.contentProviders.get(DIFF_SCHEME);
  assert.equal(typeof provider.provideTextDocumentContent, 'function');

  const document = new FakeDocument({ text: 'before body', fileName: '/ws/demo.cpp' });
  const ok = await showSignatureDiff(document, { newText: 'after body' }, 'Preview title');
  assert.equal(ok, true);
  assert.equal(document.getText(), 'before body');
  assert.equal(host.applyEditCalls, undefined);
  assert.equal(host.diffCalls.length, 1);
  const single = host.diffCalls[0];
  assert.equal(single.title, 'Preview title');
  assert.deepEqual(single.options, { preview: true });
  assert.ok(single.left.toString().startsWith(`${DIFF_SCHEME}:/before/`));
  assert.ok(single.right.toString().startsWith(`${DIFF_SCHEME}:/after/`));
  assert.ok(single.left.toString().endsWith('/demo.cpp'));
  assert.ok(single.right.toString().endsWith('/demo.cpp'));
  assert.equal(provider.provideTextDocumentContent(single.left), 'before body');
  assert.equal(provider.provideTextDocumentContent(single.right), 'after body');
  assert.equal(provider.provideTextDocumentContent(Uri.parse(`${DIFF_SCHEME}:/missing`)), '');

  const extrasDocument = new FakeDocument({ text: 'active before', fileName: '/ws/a.cpp' });
  const extraOk = await showSignatureDiff(
    extrasDocument,
    { newText: 'active after' },
    'Multi preview',
    {
      activeLabel: 'a.cpp',
      extras: [
        { label: 'b.cpp', before: 'b before', after: 'b after' },
        { label: 'c.cpp', before: 'c before\n', after: 'c after\n' },
      ],
    },
  );
  assert.equal(extraOk, true);
  const multi = host.diffCalls[1];
  assert.equal(multi.title, 'Multi preview');
  assert.ok(multi.left.toString().endsWith('/a.cpp-and-2-more'));
  assert.ok(multi.right.toString().endsWith('/a.cpp-and-2-more'));
  const before = provider.provideTextDocumentContent(multi.left);
  const after = provider.provideTextDocumentContent(multi.right);
  assert.ok(before.startsWith('=== a.cpp ===\n\nactive before\n\n'));
  assert.ok(after.startsWith('=== a.cpp ===\n\nactive after\n\n'));
  for (const [side, expected] of [
    [before, ['=== b.cpp ===', 'b before', '=== c.cpp ===', 'c before\n']],
    [after, ['=== b.cpp ===', 'b after', '=== c.cpp ===', 'c after\n']],
  ]) {
    let last = -1;
    for (const piece of expected) {
      const at = side.indexOf(piece);
      assert.ok(at > last, `piece ${JSON.stringify(piece)} appears in order`);
      last = at;
    }
  }
  assert.equal(extrasDocument.getText(), 'active before');

  const callsBeforeInvalid = host.diffCalls.length;
  assert.equal(await showSignatureDiff(extrasDocument, { newText: 42 }, 'Bad'), false);
  assert.equal(await showSignatureDiff(null, { newText: 'x' }, 'Bad'), false);
  assert.equal(host.diffCalls.length, callsBeforeInvalid);
});

test('diff virtual document cache evicts entries beyond 40', async () => {
  const { registerPreviewSupport, showSignatureDiff, DIFF_SCHEME } = units.diff;
  resetHost();
  registerPreviewSupport({ subscriptions: [] });
  const provider = host.contentProviders.get(DIFF_SCHEME);
  const document = new FakeDocument({ text: 'cache before', fileName: '/ws/cache.cpp' });
  for (let index = 0; index < 21; index++) {
    const ok = await showSignatureDiff(document, { newText: `cache after ${index}` }, `Cache ${index}`);
    assert.equal(ok, true);
  }
  assert.equal(host.diffCalls.length, 21);
  const first = host.diffCalls[0];
  const second = host.diffCalls[1];
  const last = host.diffCalls[20];
  assert.equal(provider.provideTextDocumentContent(first.left), '');
  assert.equal(provider.provideTextDocumentContent(first.right), '');
  assert.equal(provider.provideTextDocumentContent(second.left), 'cache before');
  assert.equal(provider.provideTextDocumentContent(second.right), 'cache after 1');
  assert.equal(provider.provideTextDocumentContent(last.left), 'cache before');
  assert.equal(provider.provideTextDocumentContent(last.right), 'cache after 20');
  let served = 0;
  for (const call of host.diffCalls) {
    if (provider.provideTextDocumentContent(call.left) !== '') served++;
    if (provider.provideTextDocumentContent(call.right) !== '') served++;
  }
  assert.equal(served, 40);
});

/* ------------------------------------------------------------------ */
/* session preview limits                                              */
/* ------------------------------------------------------------------ */

test('initialPreviews treats maxItems as a hard row cap, including zero', () => {
  const activeText = [
    'int combine(int a, int b) { return a + b; }',
    'void use() { combine(1, 2); combine(3, 4); combine(5, 6); }',
    '',
  ].join('\n');
  const { analysis } = setupWorkspace([], { activeText });
  assert.equal(units.initialPreviews(analysis, 0).length, 0);
  assert.equal(units.initialPreviews(analysis, 2).length, 2);
  assert.equal(units.initialPreviews(analysis, 10).length, 3);
  assert.equal(units.initialPreviews(analysis).length, 3);
  assert.equal(units.limitOf(0), Infinity);
});

/* ------------------------------------------------------------------ */
/* config sanitisation                                                 */
/* ------------------------------------------------------------------ */

test('config defaults and numeric boundaries are clamped safely', () => {
  const read = (values) => {
    resetHost();
    host.config = values;
    return units.config.readConfig();
  };

  const defaults = read({});
  assert.deepEqual(defaults, {
    longPressMs: 200,
    maxImpactItems: 20,
    applyRecursivelyToCalls: true,
    crossFileCallSites: true,
    scanMaxFiles: 120,
    scanMaxSites: 300,
    scanMaxFileSizeKB: 2048,
    scanTimeoutMs: 5000,
    fontFamily: '',
    fontSize: 13,
    codeFontFamily: '',
    codeFontSize: 0,
    language: 'auto',
    colorTheme: 'auto',
    accentColor: '',
    groupBorderColor: '',
    showHierarchy: true,
    expandHierarchy: false,
    typedefExtractPrompt: 'always',
    typedefPlacement: 'declaration',
  });

  assert.equal(read({ longPressMs: 50 }).longPressMs, 120);
  assert.equal(read({ longPressMs: 120 }).longPressMs, 120);
  assert.equal(read({ longPressMs: 2000 }).longPressMs, 2000);
  assert.equal(read({ longPressMs: 99999 }).longPressMs, 2000);
  assert.equal(read({ longPressMs: '150' }).longPressMs, 150);
  assert.equal(read({ longPressMs: 'abc' }).longPressMs, 200);
  assert.equal(read({ longPressMs: Number.NaN }).longPressMs, 200);

  assert.equal(read({ fontSize: 1 }).fontSize, 9);
  assert.equal(read({ fontSize: 9 }).fontSize, 9);
  assert.equal(read({ fontSize: 32 }).fontSize, 32);
  assert.equal(read({ fontSize: 99 }).fontSize, 32);
  assert.equal(read({ fontSize: 'large' }).fontSize, 13);

  assert.equal(read({ codeFontSize: -5 }).codeFontSize, 0);
  assert.equal(read({ codeFontSize: 0 }).codeFontSize, 0);
  assert.equal(read({ codeFontSize: 32 }).codeFontSize, 32);
  assert.equal(read({ codeFontSize: 99 }).codeFontSize, 32);
  assert.equal(read({ codeFontSize: 'x' }).codeFontSize, 0);

  const smallScan = read({
    scanMaxFiles: 0,
    scanMaxSites: 0,
    scanMaxFileSizeKB: 1,
    scanTimeoutMs: 1,
  });
  assert.equal(smallScan.scanMaxFiles, 1);
  assert.equal(smallScan.scanMaxSites, 1);
  assert.equal(smallScan.scanMaxFileSizeKB, 64);
  assert.equal(smallScan.scanTimeoutMs, 500);

  const hugeScan = read({
    scanMaxFiles: 999999,
    scanMaxSites: 999999999,
    scanMaxFileSizeKB: 999999999,
    scanTimeoutMs: 999999999,
  });
  assert.equal(hugeScan.scanMaxFiles, 2000);
  assert.equal(hugeScan.scanMaxSites, 10000);
  assert.equal(hugeScan.scanMaxFileSizeKB, 65536);
  assert.equal(hugeScan.scanTimeoutMs, 60000);

  const roundedScan = read({
    scanMaxFiles: 12.6,
    scanMaxSites: 10.2,
    scanMaxFileSizeKB: 100.4,
    scanTimeoutMs: 1000.6,
  });
  assert.equal(roundedScan.scanMaxFiles, 13);
  assert.equal(roundedScan.scanMaxSites, 10);
  assert.equal(roundedScan.scanMaxFileSizeKB, 100);
  assert.equal(roundedScan.scanTimeoutMs, 1001);
  const fallbackScan = read({
    scanMaxFiles: 'no',
    scanMaxSites: 'no',
    scanMaxFileSizeKB: 'no',
    scanTimeoutMs: 'no',
  });
  assert.equal(fallbackScan.scanMaxFiles, 120);
  assert.equal(fallbackScan.scanMaxSites, 300);
  assert.equal(fallbackScan.scanMaxFileSizeKB, 2048);
  assert.equal(fallbackScan.scanTimeoutMs, 5000);

  const maxImpact = read({ maxImpactItems: -10 }).maxImpactItems;
  assert.equal(maxImpact, 0);
  assert.equal(read({ maxImpactItems: 999 }).maxImpactItems, 200);
  assert.equal(read({ maxImpactItems: 10.4 }).maxImpactItems, 10);
  assert.equal(read({ maxImpactItems: 10.6 }).maxImpactItems, 11);
});

test('config sanitises colors, font families, enums and booleans', () => {
  const read = (values) => {
    resetHost();
    host.config = values;
    return units.config.readConfig();
  };

  for (const valid of ['#fff', '#FFFF', '#A1b2C3', '  #11223344  ']) {
    const config = read({ accentColor: valid, groupBorderColor: valid });
    assert.equal(config.accentColor, valid.trim());
    assert.equal(config.groupBorderColor, valid.trim());
  }
  for (const invalid of ['', '#ab', '#ggg', 'fff', 'red', '#12345', '#1234567', '#123456789', 42, null]) {
    const config = read({ accentColor: invalid, groupBorderColor: invalid });
    assert.equal(config.accentColor, '');
    assert.equal(config.groupBorderColor, '');
  }

  const family = read({
    fontFamily: '  Fira   Code;  color:red { } ',
    codeFontFamily: 'JetBrains Mono; }',
  });
  assert.equal(family.fontFamily, 'Fira Code color:red');
  assert.equal(family.codeFontFamily, 'JetBrains Mono');
  assert.ok(!/[;{}]/.test(family.fontFamily));
  assert.equal(read({ fontFamily: 'x'.repeat(250) }).fontFamily.length, 200);
  assert.equal(read({ fontFamily: 123, codeFontFamily: null }).fontFamily, '');
  assert.equal(read({ fontFamily: 123, codeFontFamily: null }).codeFontFamily, '');

  assert.equal(read({ language: 'zh-cn' }).language, 'zh-cn');
  assert.equal(read({ language: 'fr' }).language, 'auto');
  assert.equal(read({ colorTheme: 'dark' }).colorTheme, 'dark');
  assert.equal(read({ colorTheme: 'neon' }).colorTheme, 'auto');
  assert.equal(read({ typedefExtractPrompt: 'never' }).typedefExtractPrompt, 'never');
  assert.equal(read({ typedefExtractPrompt: 'sometimes' }).typedefExtractPrompt, 'always');
  assert.equal(read({ typedefPlacement: 'top' }).typedefPlacement, 'top');
  assert.equal(read({ typedefPlacement: 'bottom' }).typedefPlacement, 'declaration');

  const flags = read({
    applyRecursivelyToCalls: false,
    crossFileCallSites: false,
    showHierarchy: false,
    expandHierarchy: true,
  });
  assert.equal(flags.applyRecursivelyToCalls, false);
  assert.equal(flags.crossFileCallSites, false);
  assert.equal(flags.showHierarchy, false);
  assert.equal(flags.expandHierarchy, true);
  const nonBoolean = read({
    applyRecursivelyToCalls: 0,
    crossFileCallSites: 'false',
    showHierarchy: null,
    expandHierarchy: 'yes',
  });
  assert.equal(nonBoolean.applyRecursivelyToCalls, true);
  assert.equal(nonBoolean.crossFileCallSites, true);
  assert.equal(nonBoolean.showHierarchy, true);
  assert.equal(nonBoolean.expandHierarchy, false);
});

/* ------------------------------------------------------------------ */
/* VSIX artifact and .vscodeignore consistency                         */
/* ------------------------------------------------------------------ */

function readZip(buffer) {
  let eocd = buffer.length - 22;
  while (eocd >= 0 && buffer.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  assert.ok(eocd >= 0, 'zip end-of-central-directory found');
  const count = buffer.readUInt16LE(eocd + 10);
  let cursor = buffer.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let index = 0; index < count; index++) {
    assert.equal(buffer.readUInt32LE(cursor), 0x02014b50, 'central directory header');
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength);
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const payload = buffer.subarray(dataStart, dataStart + compressedSize);
    const data = method === 8 ? inflateRawSync(payload) : payload;
    entries.set(name, data);
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function ignoreMatcher(lines) {
  const regexes = lines
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((pattern) => {
      let source = '^';
      for (let index = 0; index < pattern.length; index++) {
        const char = pattern[index];
        if (char === '*') {
          if (pattern[index + 1] === '*') {
            if (pattern[index + 2] === '/') {
              source += '(?:.*/)?';
              index += 2;
            } else {
              source += '.*';
              index += 1;
            }
          } else {
            source += '[^/]*';
          }
        } else if (char === '?') {
          source += '[^/]';
        } else if ('\\^$+.|[](){}'.includes(char)) {
          source += `\\${char}`;
        } else {
          source += char;
        }
      }
      return new RegExp(`${source}$`);
    });
  return (relative) => regexes.some((regex) => regex.test(relative));
}

test('packaging produces the expected VSIX entries and agrees with .vscodeignore', () => {
  const distFile = resolve(root, 'dist/extension.js');
  const panelFile = resolve(root, 'media/panel.js');
  if (!existsSync(distFile) || !existsSync(panelFile)) {
    const built = spawnSync(process.execPath, [resolve(root, 'scripts/build.mjs')], {
      cwd: root,
      encoding: 'utf8',
    });
    assert.equal(built.status, 0, built.stderr || built.stdout);
  }

  const outDir = createTempDir('p3-package');
  const outFile = resolve(outDir, 'artifact.vsix');
  try {
    const packaged = spawnSync(
      process.execPath,
      ['scripts/package.mjs', '--out', outFile],
      { cwd: root, encoding: 'utf8' },
    );
    assert.equal(packaged.status, 0, packaged.stderr || packaged.stdout);
    assert.ok(existsSync(outFile), 'custom --out path was written');

    const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
    const entries = readZip(readFileSync(outFile));
    // vsce normalises these document names inside the VSIX (LICENSE →
    // LICENSE.txt, README.md → readme.md, CHANGELOG.md → changelog.md).
    const extensionFiles = [
      'package.json',
      'package.nls.json',
      'package.nls.zh-cn.json',
      'readme.md',
      'changelog.md',
      'LICENSE.txt',
      'SUPPORT.md',
      'dist/extension.js',
      'media/panel.css',
      'media/panel.js',
      'media/icon.png',
    ];
    const expected = [
      '[Content_Types].xml',
      'extension.vsixmanifest',
      ...extensionFiles.map((file) => `extension/${file}`),
    ];
    assert.deepEqual([...entries.keys()].sort(), expected.slice().sort());

    const manifestXml = entries.get('extension.vsixmanifest').toString('utf8');
    assert.ok(manifestXml.includes(`Id="${pkg.name}"`));
    assert.ok(manifestXml.includes(`Version="${pkg.version}"`));
    assert.ok(manifestXml.includes(`Publisher="${pkg.publisher}"`));
    assert.ok(manifestXml.includes('<Icon>extension/media/icon.png</Icon>'));
    const assetPaths = [...manifestXml.matchAll(/Path="([^"]+)"/g)].map((match) => match[1]);
    assert.ok(assetPaths.length >= 5);
    for (const assetPath of assetPaths) assert.ok(entries.has(assetPath), assetPath);
    assert.ok(entries.get('[Content_Types].xml').toString('utf8').includes('vsixmanifest'));

    const packagedPkg = JSON.parse(entries.get('extension/package.json').toString('utf8'));
    assert.equal(packagedPkg.name, pkg.name);
    assert.equal(packagedPkg.version, pkg.version);
    assert.equal(packagedPkg.main, './dist/extension.js');
    assert.ok(entries.has(`extension/${packagedPkg.main.replace(/^\.\//, '')}`));
    assert.ok(entries.get('extension/dist/extension.js').length > 10000);
    const panelBundle = entries.get('extension/media/panel.js').toString('utf8');
    assert.ok(panelBundle.startsWith('/* signature-refactor'));
    assert.ok(panelBundle.includes('acquireVsCodeApi'));

    for (const forbidden of [
      'extension/src/extension.js',
      'extension/src/webview/client/main.js',
      'extension/test/host.test.js',
      'extension/scripts/build.mjs',
      'extension/node_modules/vscode/index.js',
      'extension/docs/release-audit.md',
      'extension/samples/demo.cpp',
      'extension/package-lock.json',
      'extension/self_report.txt',
      'extension/tsconfig.json',
      'extension/eslint.config.mjs',
      'extension/dist/extension.js.map',
    ]) {
      assert.ok(!entries.has(forbidden), `${forbidden} is not packaged`);
    }
    for (const name of entries.keys()) {
      assert.ok(!name.endsWith('.map'), `${name} is not a source map`);
      assert.ok(!name.endsWith('.vsix'), `${name} is not nested vsix`);
    }

    const ignoreLines = readFileSync(resolve(root, '.vscodeignore'), 'utf8').split(/\r?\n/);
    const isIgnored = ignoreMatcher(ignoreLines);
    for (const name of entries.keys()) {
      if (!name.startsWith('extension/')) continue;
      const relative = name.slice('extension/'.length);
      assert.ok(!isIgnored(relative), `${relative} is packaged and not ignored`);
    }
    for (const ignored of [
      'src/extension.js',
      'src/webview/client/main.js',
      'test/host.test.js',
      'scripts/package.mjs',
      'node_modules/vscode/index.js',
      'docs/release-audit.md',
      'samples/demo.cpp',
      '.vscode/settings.json',
      '.github/workflows/publish.yml',
      '.qoder/repowiki/wiki_plan.yaml',
      '.preview/panel.html',
      'dist/extension.js.map',
      '.gitignore',
      'self_report.txt',
      'tsconfig.json',
      'eslint.config.mjs',
      `signature-refactor-${pkg.version}.vsix`,
      'package-lock.json',
    ]) {
      assert.ok(isIgnored(ignored), `${ignored} is ignored`);
    }
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});
