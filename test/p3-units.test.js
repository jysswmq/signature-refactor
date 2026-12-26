import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inflateRawSync } from 'node:zlib';

import { FakeDocument, Range, Uri, host, resetHost } from './fake-vscode.js';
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

test('workspace scanner filters Python files by extension, language family and name prefilter', async () => {
  const activeText = 'def combine(a: int, b: int):\n    return a + b\n\ncombine(1, 2)\n';
  const pySetup = setupWorkspace(
    [
      {
        fileName: '/ws/calls.py',
        languageId: 'python',
        text: 'x = combine(3, 4)\ny = combine(a=5, b=6)\nz = combine(*args)\n',
      },
      { fileName: '/ws/quiet.py', languageId: 'python', text: 'x = other(1)\n' },
      { fileName: '/ws/wrong.py', languageId: 'typescript', text: 'x = combine(7, 8)\n' },
    ],
    {
      activeFile: '/ws/main.py',
      activeLang: 'python',
      activeText,
      offset: activeText.indexOf('combine'),
    },
  );
  const result = await units.workspaceCalls.scanWorkspaceCallSites({
    document: pySetup.active,
    analysis: pySetup.analysis,
  });
  assert.equal(host.findFilesCalls[0].include, '**/*.{py}', 'Python scan asks for .py files only (.pyi excluded)');
  assert.equal(result.error, '');
  assert.equal(result.scannedFiles, 2, 'quiet.py and calls.py; language-mismatched files are skipped');
  assert.equal(result.files.length, 1);
  assert.deepEqual(result.files.map((file) => file.file), ['/ws/calls.py']);
  assert.equal(result.totalSites, 3, 'keyword and starred calls are collected as sites');
  assert.equal(result.files[0].languageId, 'python');
  assert.equal(result.files[0].sites.length, 3);
  assert.ok(result.files[0].mask instanceof Uint8Array);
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
  const resolved = await units.confidence.resolveCallSiteConfidence(document, analysis, {
    concurrency: 2,
  });
  assert.deepEqual(resolved.stats, {
    total: siteCount,
    semantic: 0,
    mismatch: 0,
    unverified: siteCount,
    timeouts: 0,
    aborted: false,
  });
  const results = resolved.items;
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
  assert.equal(limited.items.length, 2);
  assert.deepEqual(limited.items.map((item) => item.id), [0, 1]);
  assert.equal(limited.stats.total, 2);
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
  assert.equal(stopped.items.length, siteCount);
  assert.ok(stopped.items.every((item) => item.level === 'unverified'));
  assert.deepEqual(stopped.items.map((item) => item.id), analysis.sites.map((site) => site.index));
  assert.equal(stopped.stats.unverified, siteCount);
});

test('confidence requests time out, abort after eight consecutive timeouts and stay bounded', async () => {
  const { resolveCallSiteConfidence, SEMANTIC_TIMEOUT_ABORT_THRESHOLD, DEFAULT_SEMANTIC_TIMEOUT_MS } =
    units.confidence;
  assert.equal(SEMANTIC_TIMEOUT_ABORT_THRESHOLD, 8);
  assert.equal(DEFAULT_SEMANTIC_TIMEOUT_MS, 1500);

  const text = `int combine(int a, int b) { return a + b; }\n${callsText(30)}`;
  resetHost();
  const document = new FakeDocument({ text, languageId: 'cpp', fileName: '/ws/demo.cpp' });
  const analysis = units.analyzeText(text, text.indexOf('combine'), 'cpp');
  assert.equal(analysis.sites.length, 30);

  host.definitionHandler = () => new Promise(() => {});
  const started = Date.now();
  const aborted = await resolveCallSiteConfidence(document, analysis, {
    timeoutMs: 10,
    concurrency: 1,
  });
  const elapsed = Date.now() - started;
  assert.equal(aborted.items.length, 30);
  assert.ok(aborted.items.every((item) => item.level === 'unverified'));
  assert.deepEqual(aborted.stats, {
    total: 30,
    semantic: 0,
    mismatch: 0,
    unverified: 30,
    timeouts: 8,
    aborted: true,
  });
  assert.equal(host.definitionCalls.length, 8, 'no requests are sent after the breaker trips');
  assert.ok(elapsed < 1000, `breaker returned promptly (${elapsed} ms)`);

  // The default pool of four may have up to three extra requests in flight,
  // but must never walk all 50 sites one timeout at a time.
  resetHost();
  const manyText = `int combine(int a, int b) { return a + b; }\n${callsText(50)}`;
  const manyDocument = new FakeDocument({ text: manyText, languageId: 'cpp', fileName: '/ws/many.cpp' });
  const manyAnalysis = units.analyzeText(manyText, manyText.indexOf('combine'), 'cpp');
  host.definitionHandler = () => new Promise(() => {});
  const manyStarted = Date.now();
  const many = await resolveCallSiteConfidence(manyDocument, manyAnalysis, { timeoutMs: 10 });
  const manyElapsed = Date.now() - manyStarted;
  assert.equal(many.items.length, 50);
  assert.equal(many.stats.aborted, true);
  assert.ok(many.stats.timeouts >= 8);
  assert.ok(host.definitionCalls.length <= 12, `only ${host.definitionCalls.length} requests were sent`);
  assert.ok(host.definitionCalls.length < 50);
  assert.ok(manyElapsed < 1000, `concurrent breaker stayed fast (${manyElapsed} ms)`);
});

test('a non-timeout response resets the consecutive timeout counter', async () => {
  resetHost();
  const text = `int combine(int a, int b) { return a + b; }\n${callsText(20)}`;
  const document = new FakeDocument({ text, languageId: 'cpp', fileName: '/ws/demo.cpp' });
  const analysis = units.analyzeText(text, text.indexOf('combine'), 'cpp');
  let call = 0;
  host.definitionHandler = () => {
    call++;
    // 7 timeouts, 1 success, 7 timeouts, then successes: never 8 in a row.
    const timeout = call <= 7 || (call >= 9 && call <= 15);
    return timeout ? new Promise(() => {}) : [];
  };
  const resolved = await units.confidence.resolveCallSiteConfidence(document, analysis, {
    timeoutMs: 5,
    concurrency: 1,
  });
  assert.equal(host.definitionCalls.length, 20, 'all sites are checked once the streak resets');
  assert.equal(resolved.stats.timeouts, 14);
  assert.equal(resolved.stats.aborted, false);
  assert.equal(resolved.stats.unverified, 20);
});

test('definition requests share one global gate (max 4) across resolvers and generations', async () => {
  const { resolveCallSiteConfidence, resolveRemoteCallSiteConfidence, GLOBAL_DEFINITION_CONCURRENCY } =
    units.confidence;
  assert.equal(GLOBAL_DEFINITION_CONCURRENCY, 4);
  resetHost();

  const sourceA = `int combine(int a, int b) { return a + b; }\n${callsText(8)}`;
  const sourceB = `int target(int a, int b) { return a + b; }\n${callsText(8).replaceAll('combine', 'target')}`;
  const remoteText = callsText(8);
  const docA = new FakeDocument({ text: sourceA, languageId: 'cpp', fileName: '/ws/a.cpp' });
  const docB = new FakeDocument({ text: sourceB, languageId: 'cpp', fileName: '/ws/b.cpp' });
  const remoteDoc = new FakeDocument({ text: remoteText, languageId: 'cpp', fileName: '/ws/use.cpp' });
  const analysisA = units.analyzeText(sourceA, sourceA.indexOf('combine'), 'cpp');
  const analysisB = units.analyzeText(sourceB, sourceB.indexOf('target'), 'cpp');
  assert.equal(analysisA.sites.length, 8);
  assert.equal(analysisB.sites.length, 8);
  const remoteSites = [];
  let searchFrom = 0;
  for (let index = 0; index < 8; index++) {
    const nameStart = remoteText.indexOf('combine', searchFrom);
    searchFrom = nameStart + 7;
    remoteSites.push({ index, nameStart });
  }
  const remoteFiles = [
    {
      uid: remoteDoc.uri.toString(),
      uri: remoteDoc.uri,
      document: remoteDoc,
      sites: remoteSites,
    },
  ];

  let active = 0;
  let max = 0;
  let total = 0;
  host.definitionHandler = async () => {
    active++;
    total++;
    max = Math.max(max, active);
    await new Promise((resolve) => setTimeout(resolve, 25));
    active--;
    return [];
  };

  // One local generation, a remote resolver and another local generation all
  // overlap; the shared gate must still keep the peak at four.
  const first = resolveCallSiteConfidence(docA, analysisA, { timeoutMs: 3000, concurrency: 4 });
  const second = resolveRemoteCallSiteConfidence(remoteFiles, docA, analysisA, {
    timeoutMs: 3000,
    concurrency: 4,
  });
  const third = resolveCallSiteConfidence(docB, analysisB, { timeoutMs: 3000, concurrency: 4 });
  const [r1, r2, r3] = await Promise.all([first, second, third]);

  assert.equal(total, 24);
  assert.equal(active, 0);
  assert.ok(max <= 4, `peak in-flight definition requests ${max} must be <= 4`);
  assert.equal(max, 4, 'the shared gate is saturated');
  assert.equal(r1.items.length, 8);
  assert.equal(r2.items.length, 8);
  assert.equal(r3.items.length, 8);
  assert.ok(r1.items.every((item) => item.level === 'unverified'));
  assert.ok(r2.items.every((item) => item.level === 'unverified'));
  assert.ok(r3.items.every((item) => item.level === 'unverified'));
});

test('waiting for a global slot respects timeout, cancellation and releases slots', async () => {
  const { resolveCallSiteConfidence } = units.confidence;
  resetHost();
  const sourceA = `int combine(int a, int b) { return a + b; }\n${callsText(4)}`;
  const sourceB = `int target(int a, int b) { return a + b; }\n${callsText(8).replaceAll('combine', 'target')}`;
  const docA = new FakeDocument({ text: sourceA, languageId: 'cpp', fileName: '/ws/a.cpp' });
  const docB = new FakeDocument({ text: sourceB, languageId: 'cpp', fileName: '/ws/b.cpp' });
  const analysisA = units.analyzeText(sourceA, sourceA.indexOf('combine'), 'cpp');
  const analysisB = units.analyzeText(sourceB, sourceB.indexOf('target'), 'cpp');
  assert.equal(analysisA.sites.length, 4);
  assert.equal(analysisB.sites.length, 8);

  let callsA = 0;
  let callsB = 0;
  host.definitionHandler = (uri) => {
    if (uri.fsPath === docA.uri.fsPath) {
      callsA++;
      return new Promise(() => {});
    }
    callsB++;
    return [];
  };

  // Occupy all four slots with a hung generation (times out after 200 ms).
  const blocker = resolveCallSiteConfidence(docA, analysisA, {
    timeoutMs: 200,
    concurrency: 4,
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(callsA, 4, 'all four slots are occupied by the hung generation');

  // A second resolver waits for slots; its own timeout must still apply and
  // it must trip the breaker without sending any provider requests.
  const queuedStarted = Date.now();
  const queued = await resolveCallSiteConfidence(docB, analysisB, {
    timeoutMs: 30,
    concurrency: 4,
  });
  const queuedElapsed = Date.now() - queuedStarted;
  assert.ok(queuedElapsed < 180, `slot wait stayed bounded (${queuedElapsed} ms)`);
  assert.equal(callsB, 0, 'queued requests never reached the provider');
  assert.equal(queued.items.length, 8);
  assert.ok(queued.items.every((item) => item.level === 'unverified'));
  assert.equal(queued.stats.aborted, true);
  assert.equal(queued.stats.timeouts, 8);

  const blocked = await blocker;
  assert.equal(blocked.stats.timeouts, 4);
  assert.equal(blocked.stats.aborted, false);

  // Cancellation while queued must also resolve promptly and send nothing.
  host.definitionHandler = (uri) => {
    if (uri.fsPath === docA.uri.fsPath) {
      callsA++;
      return new Promise(() => {});
    }
    callsB++;
    return [];
  };
  callsA = 0;
  callsB = 0;
  const blocker2 = resolveCallSiteConfidence(docA, analysisA, {
    timeoutMs: 200,
    concurrency: 4,
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
  let cancelled = false;
  setTimeout(() => {
    cancelled = true;
  }, 15);
  const cancelStarted = Date.now();
  const cancelledResult = await resolveCallSiteConfidence(docB, analysisB, {
    timeoutMs: 1000,
    concurrency: 4,
    isCancelled: () => cancelled,
  });
  const cancelElapsed = Date.now() - cancelStarted;
  assert.ok(cancelElapsed < 180, `queued cancellation stayed prompt (${cancelElapsed} ms)`);
  assert.equal(callsB, 0, 'cancelled queued requests never reached the provider');
  assert.equal(cancelledResult.stats.timeouts, 0);
  assert.equal(cancelledResult.stats.aborted, false);
  assert.equal(cancelledResult.items.length, 8);
  assert.ok(cancelledResult.items.every((item) => item.level === 'unverified'));
  await blocker2;

  // After all timeouts/cancellations the gate is healthy and slots are free.
  host.definitionHandler = async () => [];
  const callsBeforeRecovery = (host.definitionCalls || []).length;
  const recovered = await resolveCallSiteConfidence(docB, analysisB, {
    timeoutMs: 500,
    concurrency: 4,
  });
  assert.equal((host.definitionCalls || []).length - callsBeforeRecovery, 8);
  assert.equal(recovered.items.length, 8);
  assert.equal(recovered.stats.aborted, false);
});

test('local confidence accepts synchronized same-file declaration ranges', async () => {
  const text = [
    'int combine(int a, int b);',
    'int combine(int a, int b) {',
    '  return a - b;',
    '}',
    'void use() {',
    '  combine(1, 2);',
    '  combine(3, 4);',
    '  combine(5, 6);',
    '  combine(7, 8);',
    '}',
    '',
  ].join('\n');
  resetHost();
  const document = new FakeDocument({ text, languageId: 'cpp', fileName: '/ws/demo.cpp' });
  const offsetOf = (needle, occurrence = 0) => {
    let index = -1;
    for (let i = 0; i <= occurrence; i++) index = text.indexOf(needle, index + 1);
    return index;
  };
  const protoName = offsetOf('combine');
  const defName = offsetOf('combine', 1);
  const analysis = units.analyzeText(text, defName, 'cpp');
  assert.equal(analysis.sites.length, 4);
  const callOffsets = [0, 1, 2, 3].map((i) => offsetOf('combine', 2 + i));
  const otherDocument = new FakeDocument({ text: 'void x() {}\n', fileName: '/ws/other.cpp' });
  host.definitionHandler = (uri, position) => {
    const offset = document.offsetAt(position);
    if (offset === callOffsets[0]) {
      return [
        {
          uri: document.uri,
          range: new Range(document.positionAt(protoName), document.positionAt(protoName + 7)),
        },
      ];
    }
    if (offset === callOffsets[1]) {
      return [
        {
          uri: document.uri,
          range: new Range(document.positionAt(defName), document.positionAt(defName + 7)),
        },
      ];
    }
    if (offset === callOffsets[2]) {
      const start = text.indexOf('void use');
      return [
        {
          uri: document.uri,
          range: new Range(document.positionAt(start), document.positionAt(start + 4)),
        },
      ];
    }
    if (offset === callOffsets[3]) {
      return [
        {
          uri: otherDocument.uri,
          range: new Range(otherDocument.positionAt(0), otherDocument.positionAt(4)),
        },
      ];
    }
    return [];
  };

  const plain = await units.confidence.resolveCallSiteConfidence(document, analysis, {});
  assert.deepEqual(
    plain.items.map((item) => item.level),
    ['mismatch', 'semantic', 'mismatch', 'unverified'],
    'without acceptedRanges only the active declaration itself is accepted',
  );
  assert.deepEqual(plain.stats, {
    total: 4,
    semantic: 1,
    mismatch: 2,
    unverified: 1,
    timeouts: 0,
    aborted: false,
  });

  const accepted = await units.confidence.resolveCallSiteConfidence(document, analysis, {
    acceptedRanges: [{ start: protoName, end: protoName + 7 }],
  });
  assert.deepEqual(
    accepted.items.map((item) => item.level),
    ['semantic', 'semantic', 'mismatch', 'unverified'],
  );
  assert.deepEqual(accepted.stats, {
    total: 4,
    semantic: 2,
    mismatch: 1,
    unverified: 1,
    timeouts: 0,
    aborted: false,
  });
});

test('remote confidence accepts active and paired declaration ranges', async () => {
  const activeText = 'int combine(int a, int b) { return a + b; }\n';
  const headerText = 'int combine(int a, int b);\n';
  const useText = [
    'void use() {',
    '  combine(1, 2);',
    '  combine(3, 4);',
    '  combine(5, 6);',
    '  combine(7, 8);',
    '}',
    '',
  ].join('\n');
  resetHost();
  const activeDoc = new FakeDocument({ text: activeText, languageId: 'cpp', fileName: '/ws/impl.cpp' });
  const headerDoc = new FakeDocument({ text: headerText, languageId: 'cpp', fileName: '/ws/combine.h' });
  const useDoc = new FakeDocument({ text: useText, languageId: 'cpp', fileName: '/ws/use.cpp' });
  const activeAnalysis = units.analyzeText(activeText, activeText.indexOf('combine'), 'cpp');
  const headerAnalysis = units.analyzeText(headerText, headerText.indexOf('combine'), 'cpp');
  const otherDoc = new FakeDocument({ text: 'void other() {}\n', fileName: '/ws/other.cpp' });

  const callOffsets = [0, 1, 2, 3].map((i) => {
    let index = -1;
    for (let n = 0; n <= i; n++) index = useText.indexOf('combine', index + 1);
    return index;
  });
  const files = [
    {
      uid: useDoc.uri.toString(),
      uri: useDoc.uri,
      document: useDoc,
      sites: callOffsets.map((nameStart, index) => ({ index, nameStart })),
    },
  ];

  host.definitionHandler = (uri, position) => {
    const remoteOffset = useDoc.offsetAt(position);
    if (remoteOffset === callOffsets[0]) {
      return [
        {
          uri: activeDoc.uri,
          range: new Range(
            activeDoc.positionAt(activeAnalysis.model.nameStart),
            activeDoc.positionAt(activeAnalysis.model.nameEnd),
          ),
        },
      ];
    }
    if (remoteOffset === callOffsets[1]) {
      return [
        {
          uri: headerDoc.uri,
          range: new Range(
            headerDoc.positionAt(headerAnalysis.model.nameStart),
            headerDoc.positionAt(headerAnalysis.model.nameEnd),
          ),
        },
      ];
    }
    if (remoteOffset === callOffsets[2]) {
      return [
        {
          uri: useDoc.uri,
          range: new Range(useDoc.positionAt(0), useDoc.positionAt(4)),
        },
      ];
    }
    if (remoteOffset === callOffsets[3]) {
      return [
        {
          uri: otherDoc.uri,
          range: new Range(otherDoc.positionAt(0), otherDoc.positionAt(4)),
        },
      ];
    }
    return [];
  };

  const fallback = await units.confidence.resolveRemoteCallSiteConfidence(
    files,
    activeDoc,
    activeAnalysis,
  );
  assert.deepEqual(
    fallback.items.map((item) => item.level),
    ['semantic', 'unverified', 'mismatch', 'unverified'],
    'omitting accepted keeps the active declaration as the only accepted range',
  );

  const accepted = await units.confidence.resolveRemoteCallSiteConfidence(
    files,
    activeDoc,
    activeAnalysis,
    {
      accepted: [
        {
          document: activeDoc,
          ranges: [
            { start: activeAnalysis.model.nameStart, end: activeAnalysis.model.nameEnd },
          ],
        },
        {
          document: headerDoc,
          ranges: [
            { start: headerAnalysis.model.nameStart, end: headerAnalysis.model.nameEnd },
          ],
        },
      ],
    },
  );
  assert.deepEqual(
    accepted.items.map((item) => item.level),
    ['semantic', 'semantic', 'mismatch', 'unverified'],
  );
  assert.deepEqual(accepted.stats, {
    total: 4,
    semantic: 2,
    mismatch: 1,
    unverified: 1,
    timeouts: 0,
    aborted: false,
  });
});

test('workspace scanner is deterministic, reports progress and honours file caps in sorted order', async () => {
  const { scanWorkspaceCallSites } = units.workspaceCalls;
  const specs = [
    { fileName: '/ws/a.cpp', languageId: 'cpp', text: callsText(2) },
    { fileName: '/ws/b.cpp', languageId: 'cpp', text: callsText(2) },
    { fileName: '/ws/c.cpp', languageId: 'cpp', text: callsText(3) },
    { fileName: '/ws/d.cpp', languageId: 'cpp', text: 'void d() { return; }\n' },
  ];
  const shuffled = [
    Uri.file('/ws/d.cpp'),
    Uri.file('/ws/missing.cpp'),
    Uri.file('/ws/c.cpp'),
    Uri.file('/ws/b.cpp'),
    Uri.file('/ws/a.cpp'),
  ];

  const setupA = setupWorkspace(specs, { findFilesResult: shuffled });
  const progressA = [];
  const resultA = await scanWorkspaceCallSites({
    document: setupA.active,
    analysis: setupA.analysis,
    maxSites: 3,
    onProgress: (progress) => progressA.push(progress),
  });
  assert.deepEqual(resultA.files.map((file) => file.file), ['/ws/a.cpp', '/ws/b.cpp']);
  assert.deepEqual(resultA.files.map((file) => file.sites.length), [2, 2]);
  assert.equal(resultA.totalSites, 4);
  assert.equal(resultA.truncated, true);
  assert.deepEqual(
    progressA.map((progress) => progress.done),
    [1, 2, 3, 4, 5],
    'every candidate (including unreadable and prefiltered files) reports once',
  );
  assert.ok(progressA.every((progress) => progress.total === 5));
  assert.equal(progressA[progressA.length - 1].done, progressA[progressA.length - 1].total);
  const maxFilesCallsBefore = host.findFilesCalls.length;
  // File cap: the sorted prefix wins regardless of findFiles order.
  const capA = await scanWorkspaceCallSites({
    document: setupA.active,
    analysis: setupA.analysis,
    maxFiles: 5,
  });
  assert.deepEqual(capA.files.map((file) => file.file), ['/ws/a.cpp', '/ws/b.cpp', '/ws/c.cpp']);
  assert.equal(capA.candidateFiles, 5);
  assert.equal(host.findFilesCalls.length, maxFilesCallsBefore + 1);
  const capASorted = await scanWorkspaceCallSites({
    document: setupA.active,
    analysis: setupA.analysis,
    maxFiles: 2,
  });
  assert.equal(capASorted.candidateFiles, 3, 'findFiles is asked for maxFiles + 1 candidates');
  assert.equal(capASorted.truncated, true);

  const setupB = setupWorkspace(specs, {
    findFilesResult: [Uri.file('/ws/c.cpp'), Uri.file('/ws/a.cpp'), Uri.file('/ws/d.cpp'), Uri.file('/ws/b.cpp')],
  });
  const resultB = await scanWorkspaceCallSites({
    document: setupB.active,
    analysis: setupB.analysis,
    maxSites: 3,
  });
  assert.deepEqual(resultB.files.map((file) => file.file), resultA.files.map((file) => file.file));
  assert.equal(resultB.totalSites, resultA.totalSites);
  assert.equal(resultB.truncated, true);

  const setupC = setupWorkspace(specs, {
    findFilesResult: [Uri.file('/ws/d.cpp'), Uri.file('/ws/c.cpp'), Uri.file('/ws/b.cpp'), Uri.file('/ws/a.cpp')],
  });
  const capC = await scanWorkspaceCallSites({
    document: setupC.active,
    analysis: setupC.analysis,
    maxFiles: 2,
  });
  assert.deepEqual(capC.files.map((file) => file.file), ['/ws/b.cpp', '/ws/c.cpp']);
  assert.equal(capC.candidateFiles, 3);
  assert.equal(capC.truncated, true);
  assert.equal(host.openDocumentCalls.length, 2);

  // Cancellation: progress only covers tasks that actually completed.
  const setupCancel = setupWorkspace(
    ['/ws/a.cpp', '/ws/b.cpp', '/ws/e.cpp', '/ws/f.cpp'].map((fileName) => ({
      fileName,
      languageId: 'cpp',
      text: callsText(1),
    })),
  );
  const cancelProgress = [];
  let checks = 0;
  const cancelled = await scanWorkspaceCallSites({
    document: setupCancel.active,
    analysis: setupCancel.analysis,
    concurrency: 1,
    isCancelled: () => ++checks > 2,
    onProgress: (progress) => cancelProgress.push(progress),
  });
  assert.equal(cancelled.cancelled, true);
  assert.deepEqual(cancelProgress.map((progress) => progress.done), [1, 2]);
  assert.ok(cancelProgress.every((progress) => progress.total === 4));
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
    semanticCheck: 'hint',
    semanticTimeoutMs: 1500,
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

  assert.equal(read({ semanticTimeoutMs: 1 }).semanticTimeoutMs, 200);
  assert.equal(read({ semanticTimeoutMs: 999999 }).semanticTimeoutMs, 10000);
  assert.equal(read({ semanticTimeoutMs: 1500.6 }).semanticTimeoutMs, 1501);
  assert.equal(read({ semanticTimeoutMs: 'nope' }).semanticTimeoutMs, 1500);
});

test('config validates semanticCheck enum with a hint default', () => {
  const read = (value) => {
    resetHost();
    host.config = value === undefined ? {} : { semanticCheck: value };
    return units.config.readConfig().semanticCheck;
  };
  assert.equal(read(undefined), 'hint');
  assert.equal(read('off'), 'off');
  assert.equal(read('hint'), 'hint');
  assert.equal(read('filter'), 'filter');
  assert.equal(read('auto'), 'hint');
  assert.equal(read(42), 'hint');
  assert.equal(read(null), 'hint');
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
