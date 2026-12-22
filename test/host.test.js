import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { FakeDocument, Range, Uri, fireConfigurationChange, host, resetHost } from './fake-vscode.js';
import { readFixture } from './fixtures.js';
import { analyzeText, toEdited } from '../src/host/session.js';
import { createTempDir } from './temp.js';

const root = resolve(import.meta.dirname, '..');
const bundlePath = resolve(createTempDir('host-test'), 'host.mjs');

// Build the real extension entry point with `vscode` replaced by the fake host,
// so the command → panel → apply pipeline runs end to end in Node.
await build({
  entryPoints: [resolve(root, 'src/extension.js')],
  outfile: bundlePath,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node18',
  logLevel: 'silent',
  alias: { vscode: resolve(root, 'test/fake-vscode.js') },
});

const extension = await import(pathToFileURL(bundlePath).href);

const context = { subscriptions: [], extensionUri: Uri.file('/ext') };

function openAt(text, offset, { languageId = 'cpp', fileName = '/ws/demo.cpp' } = {}) {
  resetHost();
  const document = new FakeDocument({ text, languageId, fileName });
  host.documents = [document];
  host.activeTextEditor = { document, selection: { active: document.positionAt(offset) } };
  extension.activate(context);
  return { document, host };
}

function openOn(text, needle, { languageId = 'cpp', fileName = '/ws/demo.cpp' } = {}) {
  const index = text.indexOf(needle);
  assert.ok(index >= 0, `needle not found: ${needle}`);
  // Put the cursor on the *last* identifier of the needle, so `int combine`
  // lands on the function name rather than on the return type.
  const words = [...needle.matchAll(/[A-Za-z_$][A-Za-z0-9_$]*/g)];
  const offset = index + words[words.length - 1].index;
  return openAt(text, offset, { languageId, fileName });
}

async function runCommand(command = 'signatureRefactor.open') {
  await host.commands.get(command)();
}

function bootState(fake) {
  const match = fake.panel.webview.html.match(
    /<script[^>]*id="bootstrap"[^>]*>([\s\S]*?)<\/script>/,
  );
  assert.ok(match, 'bootstrap state found');
  return JSON.parse(match[1]);
}

function lastValidation() {
  const posted = (host.posted || []).filter((message) => message.type === 'validation');
  return posted[posted.length - 1];
}

/** Let fire-and-forget webview messages (confidence) settle. */
function flush() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Open the active file inside a fake workspace containing `remoteSpecs`. */
function openWorkspace(activeText, remoteSpecs, options = {}) {
  resetHost();
  const languageId = options.languageId || 'cpp';
  const document = new FakeDocument({
    text: activeText,
    languageId,
    fileName: options.fileName || '/ws/combine.cpp',
  });
  const remotes = remoteSpecs.map(
    (spec) =>
      new FakeDocument({
        text: spec.text,
        languageId: spec.languageId || languageId,
        fileName: spec.fileName,
      }),
  );
  host.documents = [document, ...remotes];
  const needle = options.needle || 'int combine';
  const index = document.text.indexOf(needle);
  assert.ok(index >= 0, 'active fixture contains the function name');
  const words = [...needle.matchAll(/[A-Za-z_$][A-Za-z0-9_$]*/g)];
  const offset = index + words[words.length - 1].index;
  host.activeTextEditor = { document, selection: { active: document.positionAt(offset) } };
  host.workspaceFolders = [{ uri: Uri.file(options.root || '/ws'), name: 'ws', index: 0 }];
  // findFiles normally includes the active file; the scanner must skip it.
  host.findFilesResult = [document.uri, ...remotes.map((remote) => remote.uri)];
  if (options.config) host.config = { ...options.config };
  extension.activate(context);
  return { document, remotes, host };
}

/** Wait until the last message of `type` satisfies `predicate`. */
async function waitForPosted(fake, type, predicate, timeout = 1500) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const messages = (fake.posted || []).filter((message) => message.type === type);
    if (messages.length > 0 && (!predicate || predicate(messages[messages.length - 1]))) {
      return messages[messages.length - 1];
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for a ${type} message`);
}

const CPP_SOURCE = [
  'int combine(int a, int b) {',
  '  int total = a - b;',
  '  return total;',
  '}',
  '',
  'void use() {',
  '  int x = combine(1, 2);',
  '  int y = combine(3, 4);',
  '}',
  '',
].join('\n');

test('opens a panel for a C++ function and boots the webview', async () => {
  const { host: fake } = openOn(CPP_SOURCE, 'int combine');
  await runCommand();

  assert.ok(fake.panel, 'panel created');
  assert.equal(fake.panel.title, '重构 combine()');
  assert.equal(fake.panel.options.enableScripts, true);
  assert.ok(fake.panel.webview.html.includes('"name":"combine"'), 'bootstrap state embedded');
  assert.ok(fake.panel.webview.html.includes('panel.css'));
  assert.ok(fake.panel.webview.html.includes('nonce-'), 'CSP nonce present');
  assert.equal(fake.disposed, undefined, 'panel stays open');
});

test('webview CSP allows only extension styles and uses a random nonce', async () => {
  const { host: fake } = openOn(CPP_SOURCE, 'int combine');
  await runCommand();
  const html = fake.panel.webview.html;
  const csp = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/)[1];

  assert.ok(!csp.includes("'unsafe-inline'"), 'CSP has no unsafe-inline');
  assert.match(csp, /style-src [^;]+;/, 'style-src lists the extension source');
  assert.ok(!/\sstyle="/.test(html), 'no inline style attribute in the shell');

  const cspNonce = csp.match(/script-src 'nonce-([^']+)'/)[1];
  const scriptNonce = html.match(/<script nonce="([^"]+)" src=/)[1];
  assert.equal(cspNonce, scriptNonce, 'script tag carries the CSP nonce');
  assert.match(cspNonce, /^[A-Za-z0-9+/]{22}==$/, 'nonce is 16 random bytes, base64 encoded');
});

test('opening on a call resolves the declaration, not the preceding comment', async () => {
  const text = readFixture('commented-prototype.c');
  const callAt = text.indexOf('render_pipeline(', text.indexOf('int main'));
  const { host: fake } = openAt(text, callAt, {
    languageId: 'c',
    fileName: '/ws/commented-prototype.c',
  });
  await runCommand();
  const boot = bootState(fake);
  const prototypeLine = text.slice(0, text.indexOf('void render_pipeline')).split('\n').length;

  assert.ok(boot.fileLine.endsWith(`:${prototypeLine}`), boot.fileLine);
  assert.equal(boot.returnType, 'void');
  assert.deepEqual(boot.params.map((param) => param.name), ['stage', 'handler', 'flags']);
  assert.deepEqual(boot.params.map((param) => param.type), [
    'int (*)(StageCallback, int)',
    'PipelineHandler',
    'int',
  ]);
  assert.ok(!boot.subtitle.includes('//'), 'the preceding comment is not shown as a return type');
  assert.ok(
    boot.warnings.some((warning) => warning.key === 'host.warn.fromCallSite'),
    'the panel tells the user it resolved a call site',
  );
  const linked = boot.warnings.find((warning) => warning.key === 'host.warn.linkedDeclarations');
  assert.equal(linked && linked.params && linked.params.count, 1);
  assert.ok(
    !boot.warnings.some((warning) => warning.key === 'host.warn.multipleDeclarations'),
    'a matching prototype/definition pair is linked, not reported as an overload',
  );
  assert.equal(boot.previews[0].line, text.slice(0, callAt).split('\n').length);
});

test('boot state separates linked declarations from different-signature overloads', async () => {
  const text = [
    'int combine(int a, int b) {',
    '  return a + b;',
    '}',
    'int combine(int a);',
    'int combine(int x, int y);',
    '',
  ].join('\n');
  const { host: fake } = openOn(text, 'int combine');
  await runCommand();
  const boot = bootState(fake);

  const linked = boot.warnings.find((warning) => warning.key === 'host.warn.linkedDeclarations');
  const unsynced = boot.warnings.find((warning) => warning.key === 'host.warn.multipleDeclarations');
  assert.equal(linked && linked.params && linked.params.count, 1);
  assert.equal(unsynced && unsynced.params && unsynced.params.count, 1);
});

test('apply synchronizes same-file prototype and definition and reports the count', async () => {
  const text = readFixture('commented-prototype.c');
  const { document, host: fake } = openOn(text, 'void render_pipeline', {
    languageId: 'c',
    fileName: '/ws/commented-prototype.c',
  });
  await runCommand();

  const editedPayload = {
    name: 'render_pipeline',
    returnType: 'void',
    params: [
      { id: 2, name: 'flags', type: 'int' },
      { id: 0, name: 'stage', type: 'int (*)(StageCallback, int)' },
      { id: 1, name: 'handler', type: 'PipelineHandler' },
    ],
  };

  await fake.messageHandler({ type: 'preview', edited: editedPayload });
  const validation = lastValidation();
  assert.deepEqual(validation.payload.errors, []);
  assert.equal(validation.payload.stats.syncedDeclarations, 1);

  await fake.messageHandler({ type: 'apply', edited: editedPayload });
  const updated = document.text;
  assert.equal((updated.match(/int flags/g) || []).length, 2, 'both declarations were reordered');
  assert.ok(updated.includes('render_pipeline(1, NULL, NULL)'));
  assert.ok(
    updated.includes(
      [
        'void render_pipeline(',
        '    int flags,',
        '    int (*stage)(StageCallback, int),',
        '    PipelineHandler handler',
        ') {',
      ].join('\n'),
    ),
    'the definition was synchronized with its own layout',
  );
  assert.ok(
    fake.statusBarMessages.some((message) => /同文件 1 处声明/.test(message)),
    'the apply summary mentions the synchronized declaration count',
  );
  assert.equal(fake.applyEditCalls, 1);
  assert.equal(fake.disposed, true);
});

test('preview message returns validation with call-site impact', async () => {
  const { host: fake } = openOn(CPP_SOURCE, 'int combine');
  await runCommand();

  await fake.messageHandler({
    type: 'preview',
    edited: {
      name: 'combine',
      returnType: 'int',
      params: [
        { id: 1, name: 'b', type: 'int' },
        { id: 0, name: 'a', type: 'int' },
      ],
    },
  });

  const validation = lastValidation();
  assert.ok(validation, 'validation posted');
  assert.deepEqual(validation.payload.errors, []);
  assert.equal(validation.payload.stats.changed, true);
  assert.equal(validation.payload.stats.reorderedCalls, 2);
  assert.equal(validation.payload.previews.length, 2);
  assert.equal(validation.payload.previews[0].after, 'combine(2, 1)');
});

test('unchecked call sites stay untouched in the diff and in apply', async () => {
  const { document, host: fake } = openOn(CPP_SOURCE, 'int combine');
  await runCommand();

  const edited = {
    name: 'combine',
    returnType: 'int',
    params: [
      { id: 1, name: 'b', type: 'int' },
      { id: 0, name: 'a', type: 'int' },
    ],
  };
  await fake.messageHandler({ type: 'preview', edited, excluded: [1, 99, -1, 'x'] });

  const validation = lastValidation();
  assert.deepEqual(validation.payload.excluded, [1], 'stale/invalid ids are dropped');
  assert.equal(validation.payload.stats.reorderedCalls, 1);
  assert.equal(validation.payload.stats.excludedCalls, 1);
  const excludedRow = validation.payload.previews.find((row) => row.id === 1);
  assert.equal(excludedRow.status, 'excluded');
  assert.equal(excludedRow.selected, false);
  assert.equal(excludedRow.selectable, true);
  assert.ok(
    validation.payload.warnings.some((warning) => /未勾选/.test(warning.message)),
    'the user is warned that a call site is intentionally left alone',
  );

  await fake.messageHandler({ type: 'diff', edited, excluded: [1] });
  assert.ok(fake.diffCalls && fake.diffCalls.length === 1, 'vscode.diff was opened');
  assert.match(fake.diffCalls[0].title, /combine/);
  const provider = fake.contentProviders.get('signature-refactor-preview');
  assert.ok(provider, 'virtual document provider registered');
  const before = provider.provideTextDocumentContent(fake.diffCalls[0].left);
  const after = provider.provideTextDocumentContent(fake.diffCalls[0].right);
  assert.equal(before, CPP_SOURCE, 'the left side is the untouched file');
  assert.match(after, /combine\(2, 1\)/, 'selected call site reordered');
  assert.match(after, /combine\(3, 4\)/, 'unchecked call site unchanged');
  assert.equal(document.text, CPP_SOURCE, 'opening a diff never writes to the document');

  await fake.messageHandler({ type: 'apply', edited, excluded: [1] });
  assert.match(document.text, /combine\(2, 1\)/);
  assert.match(document.text, /combine\(3, 4\)/);
  assert.ok(
    (fake.warningMessages || []).some((message) => /未勾选/.test(message)),
    'the apply warning mentions the skipped selection',
  );
  assert.equal(fake.disposed, true);
});

test('labels call sites with language-server confidence', async () => {
  const { document, host: fake } = openOn(CPP_SOURCE, 'int combine');
  const declarationName = document.text.indexOf('int combine') + 'int '.length;
  const firstCall = document.text.indexOf('combine(1, 2)');
  const secondCall = document.text.indexOf('combine(3, 4)');
  fake.definitionHandler = (uri, position) => {
    const offset = document.offsetAt(position);
    if (offset === firstCall) {
      return [
        {
          uri: document.uri,
          range: new Range(
            document.positionAt(declarationName),
            document.positionAt(declarationName + 'combine'.length),
          ),
        },
      ];
    }
    if (offset === secondCall) {
      return [
        {
          uri: document.uri,
          range: new Range(document.positionAt(0), document.positionAt(0)),
        },
      ];
    }
    return [];
  };

  await runCommand();
  await flush();

  const confidence = (fake.posted || [])
    .filter((message) => message.type === 'confidence')
    .map((message) => message.payload.items);
  const items = confidence.find((list) =>
    list.some((item) => item.level === 'semantic'),
  );
  assert.ok(items, 'confidence message posted');
  assert.deepEqual(
    items.map((item) => [item.id, item.level]),
    [
      [0, 'semantic'],
      [1, 'mismatch'],
    ],
  );
  assert.ok(
    (fake.definitionCalls || []).length >= 2,
    'the definition provider was asked about each call site',
  );
});

test('offers the signature refactor as a code action on the declaration', async () => {
  const { document, host: fake } = openOn(CPP_SOURCE, 'int combine');
  const registration = (fake.codeActionProviders || [])[0];
  assert.ok(registration, 'code action provider registered');
  assert.ok(
    registration.selector.some((filter) => filter.language === 'cpp'),
    'provider covers C++',
  );
  assert.equal(
    registration.metadata.providedCodeActionKinds[0].value,
    'refactor.rewrite',
  );

  const offset = document.text.indexOf('combine');
  const actions = registration.provider.provideCodeActions(
    document,
    new Range(document.positionAt(offset), document.positionAt(offset)),
    {},
    { isCancellationRequested: false },
  );

  assert.equal(actions.length, 1);
  assert.equal(actions[0].kind.value, 'refactor.rewrite');
  assert.equal(actions[0].command.command, 'signatureRefactor.open');
  assert.equal(actions[0].command.title, actions[0].title);
  assert.match(actions[0].title, /编辑函数签名/);
});

test('no code action on call sites, whitespace, or unrelated identifiers', async () => {
  const { document, host: fake } = openOn(CPP_SOURCE, 'int combine');
  const registration = (fake.codeActionProviders || [])[0];
  const codeActionsAt = (offset) =>
    registration.provider.provideCodeActions(
      document,
      new Range(document.positionAt(offset), document.positionAt(offset)),
      {},
      { isCancellationRequested: false },
    );

  const callOffset = document.text.indexOf('combine(1, 2)');
  assert.deepEqual(codeActionsAt(callOffset), [], 'call sites stay unadvertised');

  const whitespace = document.text.indexOf('  int total');
  assert.deepEqual(codeActionsAt(whitespace), [], 'whitespace has no word');

  const local = document.text.indexOf('total = a - b');
  assert.deepEqual(codeActionsAt(local), [], 'a local variable is not a signature');

  const cancelled = registration.provider.provideCodeActions(
    document,
    new Range(document.positionAt(document.text.indexOf('combine')), document.positionAt(document.text.indexOf('combine'))),
    {},
    { isCancellationRequested: true },
  );
  assert.deepEqual(cancelled, []);
});

test('code action title follows the configured locale', async () => {
  resetHost();
  host.language = 'en';
  const document = new FakeDocument({ text: CPP_SOURCE });
  host.documents = [document];
  const nameOffset = document.text.indexOf('combine');
  host.activeTextEditor = {
    document,
    selection: { active: document.positionAt(nameOffset) },
  };
  extension.activate(context);

  const registration = host.codeActionProviders[0];
  const actions = registration.provider.provideCodeActions(
    document,
    new Range(document.positionAt(nameOffset), document.positionAt(nameOffset)),
    {},
    { isCancellationRequested: false },
  );
  assert.equal(actions.length, 1);
  assert.match(actions[0].title, /Edit function signature/);
});

test('apply rewrites declaration, body and every call site', async () => {
  const { document, host: fake } = openOn(CPP_SOURCE, 'int combine');
  await runCommand();

  await fake.messageHandler({
    type: 'apply',
    edited: {
      name: 'subtract',
      returnType: 'long',
      params: [
        { id: 1, name: 'lhs', type: 'long' },
        { id: 0, name: 'rhs', type: 'long' },
      ],
    },
  });

  assert.match(document.text, /long subtract\(long lhs, long rhs\) \{/);
  assert.match(document.text, /int total = rhs - lhs;/, 'local variable types are left alone');
  assert.match(document.text, /subtract\(2, 1\)/);
  assert.match(document.text, /subtract\(4, 3\)/);
  assert.equal(fake.disposed, true, 'panel closed after apply');
  assert.match(fake.statusBarMessages[0], /已修改/);
  assert.equal((fake.infoMessages || []).length, 0, 'success uses the status bar, not a notification');
});

test('invalid names are reported and never applied', async () => {
  const { document, host: fake } = openOn(CPP_SOURCE, 'int combine');
  await runCommand();
  const original = document.text;

  await fake.messageHandler({
    type: 'preview',
    edited: {
      name: '2bad',
      returnType: 'int',
      params: [
        { id: 0, name: 'a', type: 'int' },
        { id: 1, name: 'b', type: 'int' },
      ],
    },
  });

  const validation = lastValidation();
  assert.ok(validation.payload.errors.length > 0);
  assert.equal(validation.payload.stats.changed, false);

  await fake.messageHandler({
    type: 'apply',
    edited: {
      name: '2bad',
      returnType: 'int',
      params: [
        { id: 0, name: 'a', type: 'int' },
        { id: 1, name: 'b', type: 'int' },
      ],
    },
  });

  assert.equal(document.text, original, 'document untouched');
  assert.ok(fake.errorMessages.length > 0, 'host reports the error');
  assert.notEqual(fake.disposed, true, 'panel stays open so the user can fix it');
});

test('cancel closes the panel without touching the document', async () => {
  const { document, host: fake } = openOn(CPP_SOURCE, 'int combine');
  const original = document.text;
  await runCommand();
  await fake.messageHandler({ type: 'cancel' });

  assert.equal(fake.disposed, true);
  assert.equal(document.text, original);
});

test('warns when the cursor is not on a function', async () => {
  resetHost();
  const text = 'int counter = 0;\n';
  const document = new FakeDocument({ text, languageId: 'cpp', fileName: '/ws/demo.cpp' });
  host.documents = [document];
  host.activeTextEditor = { document, selection: { active: document.positionAt(0) } };
  extension.activate(context);
  await host.commands.get('signatureRefactor.open')();

  assert.equal(host.panel, undefined, 'no panel for a non-function');
  assert.ok((host.warningMessages || []).length > 0);
});

test('works for TypeScript with types, rename and reorder', async () => {
  const source = [
    'export function send(to: string, body: string): boolean {',
    '  return to.length > 0;',
    '}',
    'const ok = send("a", "b");',
    '',
  ].join('\n');
  const { document, host: fake } = openOn(source, 'function send', {
    languageId: 'typescript',
    fileName: '/ws/demo.ts',
  });
  await runCommand();

  assert.ok(fake.panel.webview.html.includes('"style":"ts"'));
  await fake.messageHandler({
    type: 'apply',
    edited: {
      name: 'deliver',
      returnType: 'void',
      params: [
        { id: 1, name: 'content', type: 'string' },
        { id: 0, name: 'recipient', type: 'string' },
      ],
    },
  });

  assert.match(document.text, /function deliver\(content: string, recipient: string\): void \{/);
  assert.match(document.text, /return recipient\.length > 0;/);
  assert.match(document.text, /deliver\("b", "a"\)/);
});

test('boots with the auto locale and a complete string dictionary', async () => {
  const { host: fake } = openOn(CPP_SOURCE, 'int combine');
  await runCommand();

  const html = fake.panel.webview.html;
  assert.ok(html.includes('"locale":"zh-cn"'));
  assert.ok(html.includes('"panel.heading":"重构函数原型"'));
  assert.ok(html.includes('data-i18n="panel.apply"'));
});

test('sanitises invalid UI settings before they reach the webview', async () => {
  const { host: fake } = openOn(CPP_SOURCE, 'int combine');
  fake.config = {
    fontSize: 200,
    codeFontSize: 1,
    codeFontFamily: 'Fira Code; } body { color: red',
    colorTheme: 'neon',
    accentColor: 'red',
    groupBorderColor: '#12345',
    language: 'xx',
  };
  await runCommand();

  const html = fake.panel.webview.html;
  const match = html.match(/<script[^>]*id="bootstrap"[^>]*>([\s\S]*?)<\/script>/);
  assert.ok(match, 'bootstrap state found');
  const state = JSON.parse(match[1]);

  assert.equal(state.ui.fontSize, 32, 'font size is clamped');
  assert.equal(state.ui.codeFontSize, 1);
  assert.equal(state.ui.colorTheme, 'auto', 'unknown theme falls back');
  assert.equal(state.ui.accentColor, '', 'non-hex accent is dropped');
  assert.equal(state.ui.groupBorderColor, '', 'invalid hex is dropped');
  assert.ok(!/[;{}]/.test(state.ui.codeFontFamily), 'font family cannot inject CSS declarations');
  assert.equal(state.ui.locale, 'zh-cn', 'unknown language falls back to auto');
});

test('configuration changes update the open panel live', async () => {
  const { host: fake } = openOn(CPP_SOURCE, 'int combine');
  await runCommand();

  fake.posted = [];
  fireConfigurationChange(
    {
      language: 'en',
      fontSize: 18,
      accentColor: '#ff0000',
      colorTheme: 'light',
      showHierarchy: false,
      expandHierarchy: true,
    },
    ['language', 'fontSize', 'accentColor', 'colorTheme', 'showHierarchy', 'expandHierarchy'],
  );

  assert.equal(fake.panel.title, 'Refactor combine()', 'panel title follows the locale');
  const settings = fake.posted.find((message) => message.type === 'settings');
  assert.ok(settings, 'settings message posted');
  assert.equal(settings.payload.locale, 'en');
  assert.equal(settings.payload.strings['panel.heading'], 'Refactor function signature');
  assert.equal(settings.payload.fontSize, 18);
  assert.equal(settings.payload.accentColor, '#ff0000');
  assert.equal(settings.payload.colorTheme, 'light');
  assert.equal(settings.payload.showHierarchy, false);
  assert.equal(settings.payload.expandHierarchy, true);
  assert.ok(
    (fake.infoMessages || []).some((message) => /language/i.test(message)),
    'reload hint for manifest strings',
  );
});

test('core validation messages switch language with the setting', async () => {
  const { host: fake } = openOn(CPP_SOURCE, 'int combine');
  await runCommand();

  fireConfigurationChange({ language: 'en' }, ['language']);
  await fake.messageHandler({
    type: 'preview',
    edited: {
      name: '2bad',
      returnType: 'int',
      params: [
        { id: 0, name: 'a', type: 'int' },
        { id: 1, name: 'b', type: 'int' },
      ],
    },
  });

  const validation = lastValidation();
  assert.ok(validation.payload.errors.length > 0);
  assert.match(validation.payload.errors[0].message, /not a valid/);
  assert.doesNotMatch(validation.payload.errors[0].message, /不是合法/);
});

test('turning off call-site reordering applies to the open panel', async () => {
  const { host: fake } = openOn(CPP_SOURCE, 'int combine');
  await runCommand();

  fireConfigurationChange({ applyRecursivelyToCalls: false }, ['applyRecursivelyToCalls']);
  await fake.messageHandler({
    type: 'preview',
    edited: {
      name: 'combine',
      returnType: 'int',
      params: [
        { id: 1, name: 'b', type: 'int' },
        { id: 0, name: 'a', type: 'int' },
      ],
    },
  });

  const validation = lastValidation();
  assert.equal(validation.payload.stats.reorderedCalls, 0);
  assert.equal(validation.payload.stats.skippedCalls, 2);
  assert.equal(validation.payload.previews[0].code, 'disabled');
  assert.ok(validation.payload.previews[0].detail.length > 0);
});

test('re-analyses after the document changed, and refuses when the function is gone', async () => {
  const { document, host: fake } = openOn(CPP_SOURCE, 'int combine');
  await runCommand();

  // Simulate the user typing above the function while the panel is open.
  document.applyOffsets([{ start: 0, end: 0, newText: '// header\n' }]);

  await fake.messageHandler({
    type: 'preview',
    edited: {
      name: 'combine',
      returnType: 'int',
      params: [
        { id: 1, name: 'b', type: 'int' },
        { id: 0, name: 'a', type: 'int' },
      ],
    },
  });

  const validation = lastValidation();
  assert.ok(validation, 're-analysed and validated');
  assert.deepEqual(validation.payload.errors, []);
  assert.equal(validation.payload.stats.reorderedCalls, 2);
});

test('showStructure boots the hierarchy focused for nested returns', async () => {
  const sample = readFixture('fn-pointer-return.c');
  const { host: fake } = openOn(sample, 'int (*Function_shift', {
    languageId: 'c',
    fileName: '/ws/fn-pointer-return.c',
  });
  await runCommand('signatureRefactor.showStructure');

  const state = bootState(fake);
  assert.equal(state.name, 'Function_shift');
  assert.equal(state.returnType, 'int (*)(int, int)');
  assert.equal(state.structureOnly, false, 'the name token is editable');
  assert.equal(state.returnTypeReadonly, true, 'only the return type is read-only');
  assert.equal(state.canEditName, true);
  assert.equal(state.reorderEnabled, true);
  assert.equal(state.params[0].nameEditable, true);
  assert.equal(state.params[0].typeEditable, false, 'nested parameter type stays read-only');
  assert.equal(state.structureOpen, true, 'showStructure forces the section open');
  assert.equal(state.structureForced, true);
  assert.equal(
    state.structuredSignature,
    'int (*Function_shift(int (*srcF)(int,int), int shift))(int,int)',
  );
  assert.equal(state.structure.nestedCount, 2);
  assert.equal(state.structure.root.name, 'Function_shift');
  assert.equal(state.structure.root.children[0].kind, 'return');
  assert.equal(state.structure.root.children[0].shape, 'fn-pointer');
  assert.equal(state.structure.root.children[1].children[0].name, 'srcF');
  assert.ok(!state.warnings.some((warning) => warning.key === 'host.warn.structureOnly'));
  assert.equal(state.ui.showHierarchy, true);
  assert.equal(state.ui.expandHierarchy, false);
});

test('complex declarations rename in place and refuse return-type edits', async () => {
  const sample = readFixture('fn-pointer-return.c');
  const first = openOn(sample, 'int (*Function_shift', {
    languageId: 'c',
    fileName: '/ws/fn-pointer-return.c',
  });
  await runCommand('signatureRefactor.open');

  await first.host.messageHandler({
    type: 'apply',
    edited: {
      name: 'UseShift',
      returnType: 'int (*)(int, int)',
      params: [
        { id: 0, name: 'srcF', type: 'int (*)(int, int)' },
        { id: 1, name: 'shift', type: 'int' },
      ],
    },
  });

  assert.match(first.document.text, /int \(\*UseShift\(int \(\*srcF\)\(int,int\), int shift\)\)\(int,int\)/);
  assert.match(first.document.text, /UseShift\(functionTable\[i\]\.func, shift\)/);
  assert.equal(first.host.disposed, true, 'panel closed after a successful rename');
  assert.ok((first.host.statusBarMessages || []).length > 0, 'success is reported');

  const second = openOn(sample, 'int (*Function_shift', {
    languageId: 'c',
    fileName: '/ws/fn-pointer-return.c',
  });
  await runCommand('signatureRefactor.open');

  await second.host.messageHandler({
    type: 'apply',
    edited: {
      name: 'Function_shift',
      returnType: 'long',
      params: [
        { id: 0, name: 'srcF', type: 'int (*)(int, int)' },
        { id: 1, name: 'shift', type: 'int' },
      ],
    },
  });

  assert.equal(second.host.disposed, undefined, 'the panel is not closed by a refused edit');
  assert.ok(
    (second.host.errorMessages || []).some((message) => /返回类型|return type|只读|read-only/i.test(message)),
    'a readable read-only message is shown',
  );
  assert.equal((second.host.statusBarMessages || []).length, 0, 'nothing was applied');
  assert.equal(second.document.text, sample, 'the document is untouched');
});

test('showStructure warns when there is no nested structure to show', async () => {
  const { host: fake } = openOn(CPP_SOURCE, 'int combine');
  await runCommand('signatureRefactor.showStructure');

  const state = bootState(fake);
  assert.equal(state.structure, null);
  assert.equal(state.structureForced, true);
  assert.ok(state.warnings.some((warning) => warning.key === 'host.warn.noStructure'));
});

test('typedef-returning declarations boot editable with expanded alias rows', async () => {
  const sample = readFixture('typedef-fn-pointer.c');
  const { host: fake } = openOn(sample, 'Function_Pointer Function_shift', {
    languageId: 'c',
    fileName: '/ws/typedef-fn-pointer.c',
  });
  await runCommand('signatureRefactor.open');

  const state = bootState(fake);
  assert.equal(state.structureOnly, false);
  assert.equal(state.returnTypeReadonly, false, 'a typedef alias can be replaced by name');
  assert.equal(state.canEditName, true);
  assert.equal(state.structure.available, true);
  assert.equal(state.structure.nestedCount, 2);

  const returnRow = state.structure.root.children[0];
  assert.equal(returnRow.kind, 'return');
  assert.equal(returnRow.aliasName, 'Function_Pointer');
  assert.equal(returnRow.expandedTypeText, 'int (*)(int, int)');

  const paramsGroup = state.structure.root.children[1];
  const srcF = paramsGroup.children[1];
  assert.equal(srcF.name, 'srcF');
  assert.equal(srcF.aliasName, 'Function_Pointer');
  assert.equal(srcF.expandedTypeText, 'int (*)(int, int)');
});

const TYPEDEF_SOURCE = [
  'void consume(void (*handler)(int), int count) {',
  '  handler(count);',
  '}',
  '',
].join('\n');

test('typedef extraction accepts the suggested name in one atomic WorkspaceEdit', async () => {
  const { document, host: fake } = openOn(TYPEDEF_SOURCE, 'void consume', {
    languageId: 'c',
    fileName: '/ws/typedef-demo.c',
  });
  await runCommand();

  const state = bootState(fake);
  assert.equal(state.params[0].canExtractTypedef, true);
  assert.equal(state.params[1].canExtractTypedef, false);

  fake.inputBoxHandler = (options) => options.value;
  await fake.messageHandler({ type: 'extractTypedef', paramId: 0 });

  assert.ok(fake.lastInputBox, 'input box opened');
  assert.equal(fake.lastInputBox.value, 'HandlerType', 'default alias is prefilled');
  assert.equal(fake.applyEditCalls, 1, 'exactly one WorkspaceEdit is applied');
  assert.equal(fake.lastWorkspaceEdit.entries.length, 2, 'insert + replace stay atomic');
  assert.match(document.text, /typedef void \(\*HandlerType\)\(int\);/);
  assert.match(document.text, /void consume\(HandlerType handler, int count\) \{/);
  assert.equal(fake.disposed, true, 'panel closes after a successful extraction');
  assert.ok(
    (fake.statusBarMessages || []).some((message) => /HandlerType/.test(message)),
    'success reports the new alias',
  );
});

test('typedefExtractPrompt=never applies the suggested name without an input box', async () => {
  const { document, host: fake } = openOn(TYPEDEF_SOURCE, 'void consume', {
    languageId: 'c',
    fileName: '/ws/typedef-demo.c',
  });
  fake.config = { typedefExtractPrompt: 'never' };
  await runCommand();

  await fake.messageHandler({ type: 'extractTypedef', paramId: 0 });

  assert.equal(fake.inputBoxCalls, undefined, 'no input box is opened');
  assert.equal(fake.applyEditCalls, 1, 'the extraction is applied immediately');
  assert.equal(fake.lastWorkspaceEdit.entries.length, 2, 'insert + replace stay atomic');
  assert.match(document.text, /typedef void \(\*HandlerType\)\(int\);/);
  assert.match(document.text, /void consume\(HandlerType handler, int count\) \{/);
  assert.equal(fake.disposed, true);
});

test('typedefPlacement=top inserts below includes and leading typedefs', async () => {
  const text = readFixture('typedef-placement.c');
  const { document, host: fake } = openOn(text, 'render_pipeline', {
    languageId: 'c',
    fileName: '/ws/typedef-placement.c',
  });
  fake.config = { typedefExtractPrompt: 'never', typedefPlacement: 'top' };
  await runCommand();

  await fake.messageHandler({ type: 'extractTypedef', paramId: 0 });

  const generated = document.text.indexOf('typedef int (*StageCallbackType)(StageCallback, int);');
  assert.ok(generated > document.text.indexOf('typedef StageCallback (*PipelineHandler)'));
  assert.ok(generated <= document.text.indexOf('void unrelated'));
  assert.ok(generated < document.text.indexOf('void render_pipeline'));
  assert.match(
    document.text,
    /void render_pipeline\(\s*StageCallbackType stage,\s*int flags\s*\);/,
  );
});

test('typedef extraction writes a trimmed custom alias', async () => {
  const { document, host: fake } = openOn(TYPEDEF_SOURCE, 'void consume', {
    languageId: 'c',
    fileName: '/ws/typedef-demo.c',
  });
  await runCommand();

  fake.inputBoxHandler = () => '  HandlerFn  ';
  await fake.messageHandler({ type: 'extractTypedef', paramId: 0 });

  assert.equal(fake.lastWorkspaceEdit.entries.length, 2);
  assert.match(document.text, /typedef void \(\*HandlerFn\)\(int\);/);
  assert.match(document.text, /void consume\(HandlerFn handler, int count\) \{/);
  assert.equal(fake.disposed, true);
});

test('cancelling typedef extraction leaves the panel and document untouched', async () => {
  const { document, host: fake } = openOn(TYPEDEF_SOURCE, 'void consume', {
    languageId: 'c',
    fileName: '/ws/typedef-demo.c',
  });
  await runCommand();
  const original = document.text;

  fake.inputBoxHandler = () => undefined;
  await fake.messageHandler({ type: 'extractTypedef', paramId: 0 });

  assert.equal(document.text, original);
  assert.equal(fake.applyEditCalls, undefined, 'no WorkspaceEdit was applied');
  assert.notEqual(fake.disposed, true, 'the panel stays open');
  assert.equal((fake.errorMessages || []).length, 0, 'cancel is not an error');
});

test('typedef extraction rejects invalid and conflicting names without writing', async () => {
  const { document, host: fake } = openOn(TYPEDEF_SOURCE, 'void consume', {
    languageId: 'c',
    fileName: '/ws/typedef-demo.c',
  });
  await runCommand();
  // The previous test intentionally left its panel open; opening this one
  // disposed that old instance, which the shared fake reports as `disposed`.
  fake.disposed = undefined;
  const original = document.text;

  let box;
  fake.inputBoxHandler = (options) => {
    box = options;
    return undefined;
  };
  await fake.messageHandler({ type: 'extractTypedef', paramId: 0 });
  assert.ok(box, 'input box opened');

  assert.equal(box.validateInput(''), '请输入 typedef 名称。');
  assert.match(box.validateInput('2bad'), /不是合法的 typedef 名字/);
  assert.match(box.validateInput('consume'), /已被使用/);

  fake.inputBoxHandler = () => 'consume';
  await fake.messageHandler({ type: 'extractTypedef', paramId: 0 });

  assert.equal(document.text, original, 'conflict never touches the document');
  assert.equal(fake.applyEditCalls, undefined, 'conflict produces no WorkspaceEdit');
  assert.notEqual(fake.disposed, true, 'the panel stays open');
  assert.ok(
    (fake.errorMessages || []).some((message) => /已被使用/.test(message)),
    'the host reports the conflict',
  );
});

test('extractTypedef command quick-picks a nested parameter and extracts it', async () => {
  const { document, host: fake } = openOn(TYPEDEF_SOURCE, 'void consume', {
    languageId: 'c',
    fileName: '/ws/typedef-demo.c',
  });
  await runCommand();

  fake.quickPickHandler = (items) => items.find((item) => item.index === 0);
  fake.inputBoxHandler = (options) => options.value;
  await runCommand('signatureRefactor.extractTypedef');

  assert.ok(fake.lastQuickPick, 'quick pick opened');
  assert.equal(fake.lastQuickPick.items.length, 1, 'only nested parameters are listed');
  assert.match(fake.lastQuickPick.items[0].label, /handler: void \(\*\)\(int\)/);
  assert.equal(fake.applyEditCalls, 1);
  assert.equal(fake.lastWorkspaceEdit.entries.length, 2);
  assert.match(document.text, /void consume\(HandlerType handler, int count\) \{/);
});

test('extractTypedef command asks for an open panel when none exists', async () => {
  resetHost();
  extension.activate(context);
  await host.commands.get('signatureRefactor.extractTypedef')();

  assert.equal(host.quickPickCalls, undefined, 'no quick pick without a panel');
  assert.ok(
    (host.warningMessages || []).some((message) => /请先在目标函数上打开重构面板/.test(message)),
    'the user is told to open the panel first',
  );
});

test('showHierarchy=false hides the section but expandHierarchy still opens it', async () => {
  const { host: fake } = openOn(
    'void (*signal(int signo, void (*handler)(int)))(int);\n',
    'signal',
    { languageId: 'c', fileName: '/ws/signal.c' },
  );
  fake.config = { showHierarchy: false, expandHierarchy: true };
  await runCommand();

  const state = bootState(fake);
  assert.equal(state.structureEnabled, false);
  assert.equal(state.structureOpen, true);
  assert.equal(state.structureForced, false);
  assert.equal(state.structure.nestedCount, 2);
});

test('deleting an unused parameter needs no confirmation', async () => {
  const text = [
    'int combine(int a, int b) {',
    '  return a;',
    '}',
    'void use() {',
    '  combine(1, 2);',
    '}',
    '',
  ].join('\n');
  const { host: fake } = openOn(text, 'int combine');
  await runCommand();

  const boot = bootState(fake);
  assert.ok(boot.params.every((param) => param.canDelete === true), 'both parameters expose deletion');

  await fake.messageHandler({ type: 'deleteParam', paramId: 1 });
  assert.equal(fake.warningCalls, undefined, 'an unused parameter is removed without a prompt');
  const posted = (fake.posted || []).filter((message) => message.type === 'removeParam');
  assert.equal(posted.length, 1);
  assert.deepEqual(posted[0].payload, { paramId: 1 });
});

test('deleting a used parameter asks first and cancel is a no-op', async () => {
  const { host: fake } = openOn(CPP_SOURCE, 'int combine');
  await runCommand();

  fake.warningHandler = () => undefined;
  await fake.messageHandler({ type: 'deleteParam', paramId: 1 });

  assert.equal(fake.warningCalls.length, 1);
  const warning = fake.warningCalls[0];
  assert.match(warning.message, /“b”/);
  assert.match(warning.message, /1 次/);
  assert.deepEqual(warning.items, ['删除形参']);
  assert.equal(warning.options.modal, true);
  assert.equal(
    (fake.posted || []).some((message) => message.type === 'removeParam'),
    false,
    'cancel leaves the webview untouched',
  );

  fake.warningHandler = () => '删除形参';
  await fake.messageHandler({ type: 'deleteParam', paramId: 1 });
  const posted = (fake.posted || []).filter((message) => message.type === 'removeParam');
  assert.equal(posted.length, 1);
  assert.deepEqual(posted[0].payload, { paramId: 1 });
});

test('preview and apply delete a confirmed parameter everywhere', async () => {
  const { document, host: fake } = openOn(CPP_SOURCE, 'int combine');
  await runCommand();

  const edited = {
    name: 'combine',
    returnType: 'int',
    params: [{ id: 0, name: 'a', type: 'int' }],
    removed: [1],
  };

  await fake.messageHandler({ type: 'preview', edited });
  const validation = lastValidation();
  assert.equal(validation.payload.stats.paramsRemoved, 1);
  assert.equal(validation.payload.stats.paramOrderChanged, false);
  assert.match(validation.payload.signature, /int combine\(int a\)/);
  const rows = validation.payload.previews.filter((row) => row.selectable);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => row.after === 'combine(1)' || row.after === 'combine(3)'));

  await fake.messageHandler({ type: 'apply', edited });
  assert.match(document.text, /int combine\(int a\) \{/);
  assert.match(document.text, /combine\(1\)/);
  assert.match(document.text, /combine\(3\)/);
  assert.equal(fake.applyEditCalls, 1, 'one atomic WorkspaceEdit');
  assert.ok(
    (fake.statusBarMessages || []).some((message) => /删除 1 个形参/.test(message)),
    'the status bar reports the removal',
  );
  assert.equal(fake.disposed, true);
});

test('deleting an unused variadic parameter warns about extra arguments', async () => {
  const text = 'void log(const char *fmt, ...) {}\nvoid use() { log("%d", 1, 2); }\n';
  const { host: fake } = openOn(text, 'void log');
  await runCommand();

  fake.warningHandler = () => undefined;
  await fake.messageHandler({ type: 'deleteParam', paramId: 1 });
  assert.equal(fake.warningCalls.length, 1);
  assert.match(fake.warningCalls[0].message, /可变参数/);
  assert.deepEqual(fake.warningCalls[0].items, ['删除形参']);
  assert.equal(
    (fake.posted || []).some((message) => message.type === 'removeParam'),
    false,
  );
});


/* ------------------------------------------------------------------ */
/* adding parameters                                                   */
/* ------------------------------------------------------------------ */

test('boot state exposes parameter addition and default support', async () => {
  const cpp = openOn(CPP_SOURCE, 'int combine');
  await runCommand();
  const cppBoot = bootState(cpp.host);
  assert.equal(cppBoot.canAddParam, true);
  assert.equal(cppBoot.defaultsEnabled, true);

  const javaSource = 'int combine(int a, int b) {\n  return a;\n}\n';
  const java = openOn(javaSource, 'int combine', { languageId: 'java', fileName: '/ws/Demo.java' });
  await runCommand();
  const javaBoot = bootState(java.host);
  assert.equal(javaBoot.canAddParam, true, 'Java uses the same list shape');
  assert.equal(javaBoot.defaultsEnabled, false, 'Java has no default arguments');
});

test('previewing an added defaulted parameter leaves calls untouched', async () => {
  const { host: fake } = openOn(CPP_SOURCE, 'int combine');
  await runCommand();

  await fake.messageHandler({
    type: 'preview',
    edited: {
      name: 'combine',
      returnType: 'int',
      params: [
        { id: 0, name: 'a', type: 'int' },
        { id: 1, name: 'b', type: 'int' },
        { id: -1, name: 'x', type: 'int', defaultValue: '0', callArg: '' },
      ],
    },
  });
  const validation = lastValidation();
  assert.equal(validation.payload.stats.paramsAdded, 1);
  assert.equal(validation.payload.stats.reorderedCalls, 0);
  assert.equal(validation.payload.signature, 'int combine(int a, int b, int x = 0)');
  assert.equal(
    validation.payload.previews.filter((row) => row.selectable).length,
    0,
    'calls that only rely on the default are not rewritten',
  );
  assert.equal(validation.payload.errors.length, 0);
});

test('applying an added required parameter atomically updates declaration and calls', async () => {
  const { document, host: fake } = openOn(CPP_SOURCE, 'int combine');
  await runCommand();

  const edited = {
    name: 'combine',
    returnType: 'int',
    params: [
      { id: 0, name: 'a', type: 'int' },
      { id: 1, name: 'b', type: 'int' },
      { id: -1, name: 'trace', type: 'const char *', callArg: '"demo"' },
    ],
  };

  await fake.messageHandler({ type: 'apply', edited });
  assert.match(document.text, /int combine\(int a, int b, const char \*trace\) \{/);
  assert.match(document.text, /combine\(1, 2, "demo"\)/);
  assert.match(document.text, /combine\(3, 4, "demo"\)/);
  assert.equal(fake.applyEditCalls, 1, 'one atomic WorkspaceEdit');
  assert.equal(fake.lastWorkspaceEdit.entries.length, 3, 'declaration plus both calls');
  assert.ok(
    (fake.statusBarMessages || []).some((message) => /新增 1 个形参/.test(message)),
    'the status bar reports the addition',
  );
  assert.equal(fake.disposed, true);
});

test('an empty draft is rejected with a validation message', async () => {
  const { host: fake } = openOn(CPP_SOURCE, 'int combine');
  await runCommand();

  await fake.messageHandler({
    type: 'preview',
    edited: {
      name: 'combine',
      returnType: 'int',
      params: [
        { id: 0, name: 'a', type: 'int' },
        { id: 1, name: 'b', type: 'int' },
        { id: -1, name: '', type: '', defaultValue: '', callArg: '' },
      ],
    },
  });
  const validation = lastValidation();
  assert.ok(
    validation.payload.errors.some((error) => error.message === '新形参必须有名字'),
    JSON.stringify(validation.payload.errors),
  );
});

test('toEdited keeps additions and inserts defensive survivors before them', () => {
  const text = 'void f(int a, int b);\n';
  const analysis = analyzeText(text, text.indexOf('f('), 'cpp');
  assert.equal(analysis.ok, true);

  const edited = toEdited(analysis.model, {
    name: 'f',
    returnType: 'void',
    params: [
      { id: 0, name: 'a', type: 'int' },
      { id: -1, name: 'x', type: 'int', defaultValue: '0', callArg: '1' },
    ],
  });
  assert.deepEqual(
    edited.params.map((param) => param.id),
    [0, 1, -1],
    'the missing survivor lands before the addition',
  );
  assert.equal(edited.params[2].defaultValue, '0');
  assert.equal(edited.params[2].callArg, '1');

  const deduped = toEdited(analysis.model, {
    name: 'f',
    returnType: 'void',
    params: [
      { id: -1, name: 'x', type: 'int' },
      { id: -1, name: 'y', type: 'int' },
    ],
  });
  assert.deepEqual(
    deduped.params.map((param) => param.id),
    [0, 1, -1],
    'duplicate draft ids are ignored once',
  );

  const removed = toEdited(analysis.model, {
    name: 'f',
    returnType: 'void',
    params: [{ id: 0, name: 'a', type: 'int' }],
    removed: [1],
  });
  assert.deepEqual(removed.params.map((param) => param.id), [0]);
  assert.deepEqual(removed.removed, [1]);
});

/* ------------------------------------------------------------------ */
/* project layer: cross-file call sites                                */
/* ------------------------------------------------------------------ */

const REMOTE_USE = [
  'void run() {',
  '  int x = combine(5, 6);',
  '  int y = combine(7, 8);',
  '}',
  '',
].join('\n');

const REMOTE_USE_ONE = [
  'void run() {',
  '  int x = combine(5, 6);',
  '}',
  '',
].join('\n');

function reorderEdited() {
  return {
    name: 'combine',
    returnType: 'int',
    params: [
      { id: 1, name: 'b', type: 'int' },
      { id: 0, name: 'a', type: 'int' },
    ],
  };
}

test('scans other workspace files and updates them in one atomic edit', async () => {
  const { document, remotes, host: fake } = openWorkspace(CPP_SOURCE, [
    { text: REMOTE_USE, fileName: '/ws/use.cpp' },
  ]);
  await runCommand();

  const ready = await waitForPosted(
    fake,
    'remote',
    (message) => message.payload && message.payload.status === 'ready',
  );
  assert.equal(ready.payload.files.length, 1, 'one remote file');
  assert.equal(ready.payload.files[0].file, '/ws/use.cpp');
  assert.equal(ready.payload.files[0].rows.length, 2);
  assert.equal(ready.payload.stats.sites, 2);
  assert.equal(ready.payload.files[0].rows[0].selectable, false, 'baseline rows are informational');

  await fake.messageHandler({ type: 'preview', edited: reorderEdited() });
  const validation = lastValidation();
  assert.equal(validation.payload.remoteFiles.length, 1);
  assert.deepEqual(
    validation.payload.remoteFiles[0].rows.map((row) => row.status),
    ['reordered', 'reordered'],
  );
  assert.equal(validation.payload.remoteFiles[0].rows[0].after, 'combine(6, 5)');
  assert.equal(validation.payload.remoteStats.reorderedCalls, 2);

  await fake.messageHandler({ type: 'apply', edited: reorderEdited() });
  assert.match(document.text, /combine\(2, 1\)/);
  assert.match(remotes[0].text, /combine\(6, 5\)/);
  assert.match(remotes[0].text, /combine\(8, 7\)/);
  assert.equal(fake.applyEditCalls, 1, 'one WorkspaceEdit covers both files');

  const paths = new Set(fake.lastWorkspaceEdit.entries.map((entry) => entry.uri.fsPath));
  assert.deepEqual(
    [...paths].sort(),
    ['/ws/combine.cpp', '/ws/use.cpp'],
    'both URIs are part of the same edit',
  );
  assert.ok(
    (fake.statusBarMessages || []).some((message) => /跨文件 1 个文件/.test(message)),
    'the summary mentions the remote file',
  );
  assert.equal(fake.disposed, true);
});

test('remote exclusions apply to the diff and to apply', async () => {
  const { remotes, host: fake } = openWorkspace(CPP_SOURCE, [
    { text: REMOTE_USE, fileName: '/ws/use.cpp' },
  ]);
  await runCommand();
  await waitForPosted(fake, 'remote', (message) => message.payload.status === 'ready');

  const remoteFile = remotes[0].uri.toString();
  const excludedRemote = [{ file: remoteFile, id: 0 }];
  await fake.messageHandler({
    type: 'preview',
    edited: reorderEdited(),
    excludedRemote,
  });
  const validation = lastValidation();
  const rows = validation.payload.remoteFiles[0].rows;
  assert.equal(rows[0].status, 'excluded');
  assert.equal(rows[0].selected, false);
  assert.equal(rows[1].status, 'reordered');
  assert.equal(validation.payload.remoteStats.excludedCalls, 1);

  await fake.messageHandler({
    type: 'diff',
    edited: reorderEdited(),
    excludedRemote,
  });
  const provider = fake.contentProviders.get('signature-refactor-preview');
  const before = provider.provideTextDocumentContent(fake.diffCalls[0].left);
  const after = provider.provideTextDocumentContent(fake.diffCalls[0].right);
  assert.match(before, /=== \/ws\/combine\.cpp ===/);
  assert.match(before, /=== \/ws\/use\.cpp ===/);
  assert.match(after, /combine\(5, 6\)/, 'the unchecked remote call stays unchanged');
  assert.match(after, /combine\(8, 7\)/, 'the checked remote call is reordered');

  await fake.messageHandler({
    type: 'apply',
    edited: reorderEdited(),
    excludedRemote,
  });
  assert.match(remotes[0].text, /combine\(5, 6\)/);
  assert.match(remotes[0].text, /combine\(8, 7\)/);
  assert.ok(
    (fake.warningMessages || []).some((message) => /未勾选/.test(message)),
    'the warning includes the unselected remote call',
  );
});

test('refuses atomically when a remote file changed after the scan', async () => {
  const { document, remotes, host: fake } = openWorkspace(CPP_SOURCE, [
    { text: REMOTE_USE_ONE, fileName: '/ws/use.cpp' },
  ]);
  await runCommand();
  await waitForPosted(fake, 'remote', (message) => message.payload.status === 'ready');

  const remote = remotes[0];
  remote.text = remote.text.replace('combine(5, 6)', 'combine(5, 99)');
  remote.version += 1;
  remote.isDirty = true;

  await fake.messageHandler({ type: 'apply', edited: reorderEdited() });
  assert.equal(document.text, CPP_SOURCE, 'the active file was not touched');
  assert.equal(fake.applyEditCalls, undefined, 'no WorkspaceEdit was applied');
  assert.ok(
    (fake.warningMessages || []).some((message) => /发生了变化/.test(message)),
    'the user is told a file changed',
  );
  assert.equal(fake.disposed, undefined, 'the panel stays open for a retry');
});

test('crossFileCallSites=false keeps the project layer out of the flow', async () => {
  const { document, remotes, host: fake } = openWorkspace(
    CPP_SOURCE,
    [{ text: REMOTE_USE, fileName: '/ws/use.cpp' }],
    { config: { crossFileCallSites: false } },
  );
  await runCommand();
  const boot = bootState(fake);
  assert.equal(boot.remote.status, 'off');
  await flush();
  assert.equal(fake.findFilesCalls, undefined, 'no workspace scan is started');

  await fake.messageHandler({ type: 'preview', edited: reorderEdited() });
  assert.deepEqual(lastValidation().payload.remoteFiles, []);

  await fake.messageHandler({ type: 'apply', edited: reorderEdited() });
  assert.match(document.text, /combine\(2, 1\)/);
  assert.equal(remotes[0].text, REMOTE_USE, 'remote file untouched');
});

test('remote confidence compares the definition with the active declaration', async () => {
  const { document, remotes, host: fake } = openWorkspace(CPP_SOURCE, [
    { text: REMOTE_USE, fileName: '/ws/use.cpp' },
  ]);
  const activeName = document.text.indexOf('int combine') + 'int '.length;
  const remote = remotes[0];
  const firstCall = remote.text.indexOf('combine(5, 6)');
  const secondCall = remote.text.indexOf('combine(7, 8)');
  fake.definitionHandler = (uri, position) => {
    if (uri.fsPath !== remote.uri.fsPath) return [];
    const offset = remote.offsetAt(position);
    if (offset === firstCall) {
      return [
        {
          uri: document.uri,
          range: new Range(
            document.positionAt(activeName),
            document.positionAt(activeName + 'combine'.length),
          ),
        },
      ];
    }
    if (offset === secondCall) {
      return [
        {
          uri: remote.uri,
          range: new Range(remote.positionAt(0), remote.positionAt(0)),
        },
      ];
    }
    return [];
  };

  await runCommand();
  const message = await waitForPosted(
    fake,
    'remoteConfidence',
    (item) => item.payload && item.payload.items.length === 2,
  );
  assert.deepEqual(
    message.payload.items.map((item) => [item.file, item.id, item.level]),
    [
      [remote.uri.toString(), 0, 'semantic'],
      [remote.uri.toString(), 1, 'mismatch'],
    ],
  );
});

/* ------------------------------------------------------------------ */
/* project layer: header/implementation and module pairing            */
/* ------------------------------------------------------------------ */

const HEADER_PROTOTYPE = 'int combine(int a, int b);\n';

const PAIRED_SOURCE = [
  '#include "combine.h"',
  '',
  'int combine(int a, int b) {',
  '  return a - b;',
  '}',
  '',
  'void run() {',
  '  int x = combine(5, 6);',
  '}',
  '',
].join('\n');

function renameAndReorderEdited() {
  return {
    name: 'add',
    returnType: 'int',
    params: [
      { id: 1, name: 'b', type: 'int' },
      { id: 0, name: 'a', type: 'int' },
    ],
  };
}

test('C++ active header pairs with the implementation that includes it', async () => {
  const { document, remotes, host: fake } = openWorkspace(
    HEADER_PROTOTYPE,
    [{ text: PAIRED_SOURCE, fileName: '/ws/combine.cpp', languageId: 'cpp' }],
    { fileName: '/ws/combine.h', needle: 'int combine' },
  );
  await runCommand();
  const ready = await waitForPosted(
    fake,
    'remote',
    (message) => message.payload && message.payload.status === 'ready',
  );
  assert.equal(ready.payload.files.length, 1);
  const readyFile = ready.payload.files[0];
  assert.equal(readyFile.file, '/ws/combine.cpp');
  assert.equal(readyFile.sync.length, 1);
  assert.equal(readyFile.sync[0].kind, 'declaration');
  assert.equal(readyFile.sync[0].line, 3);
  assert.equal(readyFile.sync[0].status, 'unchanged');
  assert.equal(readyFile.sync[0].before, 'int combine(int a, int b)');
  assert.equal(readyFile.rows.length, 1, 'baseline call rows are included');

  const edited = {
    name: 'add',
    returnType: 'int',
    params: [
      { id: 1, name: 'b', type: 'int' },
      { id: 0, name: 'a', type: 'int' },
    ],
  };
  await fake.messageHandler({ type: 'preview', edited });
  const validation = lastValidation();
  assert.deepEqual(validation.payload.errors, []);
  const remoteFile = validation.payload.remoteFiles.find(
    (file) => file.file === '/ws/combine.cpp',
  );
  assert.ok(remoteFile);
  assert.equal(remoteFile.sync[0].status, 'changed');
  assert.equal(remoteFile.sync[0].before, 'int combine(int a, int b)');
  assert.equal(remoteFile.sync[0].after, 'int add(int b, int a)');
  assert.equal(remoteFile.rows[0].before, 'combine(5, 6)');
  assert.equal(remoteFile.rows[0].after, 'add(6, 5)');
  assert.equal(validation.payload.remoteStats.syncedDeclarations, 1);
  assert.equal(validation.payload.remoteStats.reorderedCalls, 1);
  assert.equal(validation.payload.remoteStats.filesWithEdits, 1);
  assert.equal(validation.payload.remoteStats.changed, true);

  await fake.messageHandler({ type: 'apply', edited });
  assert.match(document.text, /int add\(int b, int a\);/);
  assert.ok(remotes[0].text.includes('#include "combine.h"'));
  assert.match(remotes[0].text, /int add\(int b, int a\) \{/);
  assert.ok(remotes[0].text.includes('return a - b;'), 'the body stays intact');
  assert.ok(remotes[0].text.includes('add(6, 5)'));
  assert.equal(fake.applyEditCalls, 1);
  assert.deepEqual(
    [...new Set(fake.lastWorkspaceEdit.entries.map((entry) => entry.uri.fsPath))].sort(),
    ['/ws/combine.cpp', '/ws/combine.h'],
  );
  assert.ok(
    (fake.statusBarMessages || []).some(
      (message) => /跨文件 1 处声明/.test(message) && /跨文件 1 个文件/.test(message),
    ),
    'the apply summary reports the paired declaration and remote file',
  );
  assert.equal(fake.disposed, true);
});

test('C++ active implementation syncs an included header and skips a divergent overload', async () => {
  const sourceText = [
    '#include "combine.h"',
    '',
    'int combine(int a, int b) {',
    '  return a + b;',
    '}',
    '',
    'void run() {',
    '  combine(1, 2);',
    '}',
    '',
  ].join('\n');
  const headerText = 'int combine(int a, int b);\nint combine(int a);\n';
  const { document, remotes, host: fake } = openWorkspace(
    sourceText,
    [{ text: headerText, fileName: '/ws/combine.h', languageId: 'cpp' }],
    { fileName: '/ws/combine.cpp', needle: 'int combine' },
  );
  await runCommand();
  const ready = await waitForPosted(
    fake,
    'remote',
    (message) => message.payload && message.payload.status === 'ready',
  );
  assert.equal(ready.payload.files.length, 1);
  const readyRows = ready.payload.files[0].sync;
  assert.deepEqual(
    readyRows.map((row) => [row.line, row.status]),
    [
      [1, 'unchanged'],
      [2, 'skipped'],
    ],
  );

  const edited = renameAndReorderEdited();
  await fake.messageHandler({ type: 'preview', edited });
  const validation = lastValidation();
  assert.deepEqual(validation.payload.errors, []);
  const remoteFile = validation.payload.remoteFiles.find(
    (file) => file.file === '/ws/combine.h',
  );
  assert.ok(remoteFile);
  assert.deepEqual(
    remoteFile.sync.map((row) => [row.line, row.kind, row.status]),
    [
      [1, 'declaration', 'changed'],
      [2, 'declaration', 'skipped'],
    ],
  );
  assert.equal(remoteFile.sync[0].before, 'int combine(int a, int b)');
  assert.equal(remoteFile.sync[0].after, 'int add(int b, int a)');
  assert.ok(remoteFile.sync[1].detail.length > 0);
  assert.equal(validation.payload.remoteStats.syncedDeclarations, 1);

  await fake.messageHandler({ type: 'apply', edited });
  assert.match(document.text, /int add\(int b, int a\) \{/);
  assert.ok(document.text.includes('add(2, 1)'));
  assert.equal(remotes[0].text, 'int add(int b, int a);\nint combine(int a);\n');
  assert.equal(fake.applyEditCalls, 1);
  assert.deepEqual(
    [...new Set(fake.lastWorkspaceEdit.entries.map((entry) => entry.uri.fsPath))].sort(),
    ['/ws/combine.cpp', '/ws/combine.h'],
  );
  assert.equal(fake.disposed, true);
});

test('C++ paired file with only a different signature stays untouched', async () => {
  const sourceText = [
    '#include "combine.h"',
    '',
    'int combine(int a, int b) {',
    '  return a + b;',
    '}',
    '',
  ].join('\n');
  const headerText = 'int combine(int a);\n';
  const { document, remotes, host: fake } = openWorkspace(
    sourceText,
    [{ text: headerText, fileName: '/ws/combine.h', languageId: 'cpp' }],
    { fileName: '/ws/combine.cpp', needle: 'int combine' },
  );
  await runCommand();
  await waitForPosted(
    fake,
    'remote',
    (message) => message.payload && message.payload.status === 'ready',
  );

  const edited = renameAndReorderEdited();
  await fake.messageHandler({ type: 'preview', edited });
  const validation = lastValidation();
  const remoteFile = validation.payload.remoteFiles.find(
    (file) => file.file === '/ws/combine.h',
  );
  assert.ok(remoteFile);
  assert.equal(remoteFile.sync.length, 1);
  assert.equal(remoteFile.sync[0].status, 'skipped');
  assert.equal(remoteFile.sync[0].before, 'int combine(int a)');
  assert.equal(remoteFile.sync[0].after, 'int combine(int a)');
  assert.equal(validation.payload.remoteStats.syncedDeclarations, 0);
  assert.equal(validation.payload.remoteStats.filesWithEdits, 0);

  await fake.messageHandler({ type: 'apply', edited });
  assert.match(document.text, /int add\(int b, int a\) \{/);
  assert.equal(remotes[0].text, headerText, 'the divergent header is left untouched');
  assert.deepEqual(
    [...new Set(fake.lastWorkspaceEdit.entries.map((entry) => entry.uri.fsPath))],
    ['/ws/combine.cpp'],
  );
  assert.equal(fake.disposed, true);
});

const TS_ACTIVE =
  'export function combine(a: number, b: number): number {\n  return a + b;\n}\n';

test('TS importers sync the import specifier and call sites in one atomic edit', async () => {
  const useText = [
    "import { combine } from './math';",
    '',
    'export function run(): number {',
    '  return combine(1, 2);',
    '}',
    '',
  ].join('\n');
  const { document, remotes, host: fake } = openWorkspace(
    TS_ACTIVE,
    [{ text: useText, fileName: '/ws/use.ts', languageId: 'typescript' }],
    { fileName: '/ws/math.ts', languageId: 'typescript', needle: 'function combine' },
  );
  await runCommand();
  const ready = await waitForPosted(
    fake,
    'remote',
    (message) => message.payload && message.payload.status === 'ready',
  );
  assert.equal(ready.payload.files.length, 1);
  const readyFile = ready.payload.files[0];
  assert.equal(readyFile.file, '/ws/use.ts');
  assert.equal(readyFile.sync.length, 1);
  assert.equal(readyFile.sync[0].kind, 'binding');
  assert.equal(readyFile.sync[0].bindingKind, 'import');
  assert.equal(readyFile.sync[0].status, 'unchanged');
  assert.equal(readyFile.sync[0].before, "import { combine } from './math'");
  assert.equal(readyFile.sync[0].after, "import { combine } from './math'");

  const edited = {
    name: 'add',
    returnType: 'number',
    params: [
      { id: 1, name: 'b', type: 'number' },
      { id: 0, name: 'a', type: 'number' },
    ],
  };
  await fake.messageHandler({ type: 'preview', edited });
  const validation = lastValidation();
  assert.deepEqual(validation.payload.errors, []);
  const remoteFile = validation.payload.remoteFiles.find((file) => file.file === '/ws/use.ts');
  assert.ok(remoteFile);
  assert.equal(remoteFile.sync[0].status, 'changed');
  assert.equal(remoteFile.sync[0].before, "import { combine } from './math'");
  assert.equal(remoteFile.sync[0].after, "import { add } from './math'");
  assert.equal(remoteFile.rows[0].before, 'combine(1, 2)');
  assert.equal(remoteFile.rows[0].after, 'add(2, 1)');
  assert.equal(validation.payload.remoteStats.syncedBindings, 1);
  assert.equal(validation.payload.remoteStats.reorderedCalls, 1);
  assert.equal(validation.payload.remoteStats.changed, true);

  await fake.messageHandler({ type: 'apply', edited });
  assert.match(document.text, /export function add\(b: number, a: number\): number/);
  assert.equal(
    remotes[0].text,
    [
      "import { add } from './math';",
      '',
      'export function run(): number {',
      '  return add(2, 1);',
      '}',
      '',
    ].join('\n'),
  );
  assert.equal(fake.applyEditCalls, 1);
  assert.deepEqual(
    [...new Set(fake.lastWorkspaceEdit.entries.map((entry) => entry.uri.fsPath))].sort(),
    ['/ws/math.ts', '/ws/use.ts'],
  );
  assert.ok(
    (fake.statusBarMessages || []).some(
      (message) => /跨文件 1 处 import\/export/.test(message) && /跨文件 1 个文件/.test(message),
    ),
    'the apply summary reports the synced import binding',
  );
  assert.equal(fake.disposed, true);
});

test('TS barrel reexports propagate the rename through the module chain', async () => {
  const barrelText = "export { combine } from './math';\n";
  const consumerText = [
    "import { combine } from './index';",
    '',
    'export function run(): number {',
    '  return combine(1, 2);',
    '}',
    '',
  ].join('\n');
  const { document, remotes, host: fake } = openWorkspace(
    TS_ACTIVE,
    [
      { text: barrelText, fileName: '/ws/index.ts', languageId: 'typescript' },
      { text: consumerText, fileName: '/ws/use.ts', languageId: 'typescript' },
    ],
    { fileName: '/ws/math.ts', languageId: 'typescript', needle: 'function combine' },
  );
  await runCommand();
  await waitForPosted(
    fake,
    'remote',
    (message) => message.payload && message.payload.status === 'ready',
  );

  const edited = {
    name: 'add',
    returnType: 'number',
    params: [
      { id: 0, name: 'a', type: 'number' },
      { id: 1, name: 'b', type: 'number' },
    ],
  };
  await fake.messageHandler({ type: 'preview', edited });
  const validation = lastValidation();
  assert.deepEqual(validation.payload.errors, []);
  const barrel = validation.payload.remoteFiles.find((file) => file.file === '/ws/index.ts');
  const consumer = validation.payload.remoteFiles.find((file) => file.file === '/ws/use.ts');
  assert.ok(barrel);
  assert.ok(consumer);
  assert.equal(barrel.sync[0].bindingKind, 'reexport');
  assert.equal(barrel.sync[0].status, 'changed');
  assert.equal(barrel.sync[0].before, "export { combine } from './math'");
  assert.equal(barrel.sync[0].after, "export { add } from './math'");
  assert.equal(consumer.sync[0].status, 'changed');
  assert.equal(consumer.sync[0].after, "import { add } from './index'");
  assert.equal(consumer.rows[0].after, 'add(1, 2)');
  assert.equal(validation.payload.remoteStats.syncedBindings, 2);
  assert.equal(validation.payload.remoteStats.filesWithEdits, 2);

  await fake.messageHandler({ type: 'apply', edited });
  assert.match(document.text, /export function add\(a: number, b: number\): number/);
  assert.equal(remotes[0].text, "export { add } from './math';\n");
  assert.equal(
    remotes[1].text,
    [
      "import { add } from './index';",
      '',
      'export function run(): number {',
      '  return add(1, 2);',
      '}',
      '',
    ].join('\n'),
  );
  assert.equal(fake.applyEditCalls, 1);
  assert.equal(
    new Set(fake.lastWorkspaceEdit.entries.map((entry) => entry.uri.fsPath)).size,
    3,
  );
  assert.equal(fake.disposed, true);
});

test('TS importer with a local value reference falls back to an explicit alias', async () => {
  const useText = [
    "import { combine } from './math';",
    '',
    'export const alias = combine;',
    '',
    'export function run(): number {',
    '  return alias(1);',
    '}',
    '',
  ].join('\n');
  const { document, remotes, host: fake } = openWorkspace(
    TS_ACTIVE,
    [{ text: useText, fileName: '/ws/use.ts', languageId: 'typescript' }],
    { fileName: '/ws/math.ts', languageId: 'typescript', needle: 'function combine' },
  );
  await runCommand();
  await waitForPosted(
    fake,
    'remote',
    (message) => message.payload && message.payload.status === 'ready',
  );

  const edited = {
    name: 'add',
    returnType: 'number',
    params: [
      { id: 0, name: 'a', type: 'number' },
      { id: 1, name: 'b', type: 'number' },
    ],
  };
  await fake.messageHandler({ type: 'preview', edited });
  const validation = lastValidation();
  assert.deepEqual(validation.payload.errors, []);
  const remoteFile = validation.payload.remoteFiles.find((file) => file.file === '/ws/use.ts');
  assert.ok(remoteFile);
  assert.equal(remoteFile.rows.length, 0);
  assert.equal(remoteFile.sync.length, 1);
  assert.equal(remoteFile.sync[0].kind, 'binding');
  assert.equal(remoteFile.sync[0].status, 'changed');
  assert.equal(remoteFile.sync[0].before, "import { combine } from './math'");
  assert.equal(remoteFile.sync[0].after, "import { add as combine } from './math'");
  assert.equal(validation.payload.remoteStats.syncedBindings, 1);
  assert.equal(validation.payload.remoteStats.changed, true);

  await fake.messageHandler({ type: 'apply', edited });
  assert.match(document.text, /export function add\(a: number, b: number\): number/);
  assert.equal(
    remotes[0].text,
    [
      "import { add as combine } from './math';",
      '',
      'export const alias = combine;',
      '',
      'export function run(): number {',
      '  return alias(1);',
      '}',
      '',
    ].join('\n'),
  );
  assert.equal(fake.applyEditCalls, 1);
  assert.equal(fake.disposed, true);
});

test('TS default importer keeps its local call name when the default export is renamed', async () => {
  const activeText = 'export default function combine(a: number): number {\n  return a;\n}\n';
  const useText = [
    "import combine from './math';",
    '',
    'export function run(): number {',
    '  return combine(1);',
    '}',
    '',
  ].join('\n');
  const { document, remotes, host: fake } = openWorkspace(
    activeText,
    [{ text: useText, fileName: '/ws/use.ts', languageId: 'typescript' }],
    { fileName: '/ws/math.ts', languageId: 'typescript', needle: 'function combine' },
  );
  await runCommand();
  const ready = await waitForPosted(
    fake,
    'remote',
    (message) => message.payload && message.payload.status === 'ready',
  );
  assert.equal(ready.payload.files.length, 1);
  assert.equal(ready.payload.files[0].sync.length, 1);
  assert.equal(ready.payload.files[0].sync[0].status, 'unchanged');

  const edited = {
    name: 'add',
    returnType: 'number',
    params: [{ id: 0, name: 'a', type: 'number' }],
  };
  await fake.messageHandler({ type: 'preview', edited });
  const validation = lastValidation();
  assert.deepEqual(validation.payload.errors, []);
  const remoteFile = validation.payload.remoteFiles.find((file) => file.file === '/ws/use.ts');
  assert.ok(remoteFile);
  assert.equal(remoteFile.sync[0].status, 'unchanged');
  assert.equal(remoteFile.sync[0].after, "import combine from './math'");
  assert.equal(remoteFile.rows[0].status, 'unchanged');
  assert.equal(remoteFile.rows[0].after, 'combine(1)');
  assert.equal(validation.payload.remoteStats.changed, false);
  assert.equal(validation.payload.remoteStats.filesWithEdits, 0);

  await fake.messageHandler({ type: 'apply', edited });
  assert.match(document.text, /export default function add\(a: number\): number/);
  assert.equal(remotes[0].text, useText, 'the default importer keeps its local binding');
  assert.deepEqual(
    [...new Set(fake.lastWorkspaceEdit.entries.map((entry) => entry.uri.fsPath))],
    ['/ws/math.ts'],
  );
  assert.equal(fake.disposed, true);
});

/* ------------------------------------------------------------------ */
/* optimization batch 1: limits, scan errors, apply reentrancy         */
/* ------------------------------------------------------------------ */

const LARGE_CALLS = Array.from(
  { length: 25 },
  (_, i) => `  int v${i} = combine(${i}, ${i + 1});`,
).join('\n');

const MANY_CALLS_SOURCE = [
  'int combine(int a, int b) {',
  '  return a - b;',
  '}',
  '',
  'void use() {',
  LARGE_CALLS,
  '}',
  '',
].join('\n');

test('maxImpactItems=0 means "all": previews and confidence include every call site', async () => {
  const { host: fake } = openWorkspace(MANY_CALLS_SOURCE, [], {
    config: { maxImpactItems: 0 },
  });
  await runCommand();

  const boot = bootState(fake);
  assert.equal(boot.maxImpactItems, 0);
  assert.equal(boot.previews.length, 25, 'baseline previews are not truncated to zero rows');

  const confidence = await waitForPosted(
    fake,
    'confidence',
    (message) => message.payload && message.payload.items.length > 0,
  );
  assert.equal(confidence.payload.items.length, 25, 'confidence covers every call site');
  assert.equal((fake.definitionCalls || []).length, 25);

  await fake.messageHandler({ type: 'preview', edited: reorderEdited() });
  const validation = lastValidation();
  assert.equal(validation.payload.previews.length, 25, 'validation does not slice to zero');
  assert.equal(validation.payload.stats.reorderedCalls, 25);
});

test('a positive maxImpactItems still caps previews and confidence requests', async () => {
  const { host: fake } = openWorkspace(MANY_CALLS_SOURCE, [], {
    config: { maxImpactItems: 3 },
  });
  await runCommand();

  const boot = bootState(fake);
  assert.equal(boot.previews.length, 3);
  const confidence = await waitForPosted(
    fake,
    'confidence',
    (message) => message.payload && message.payload.items.length > 0,
  );
  assert.equal(confidence.payload.items.length, 3);

  await fake.messageHandler({ type: 'preview', edited: reorderEdited() });
  assert.equal(lastValidation().payload.previews.length, 3);
});

test('changing maxImpactItems to 0 while the panel is open checks every call site', async () => {
  const { host: fake } = openWorkspace(MANY_CALLS_SOURCE, []);
  await runCommand();
  const initial = await waitForPosted(
    fake,
    'confidence',
    (message) => message.payload && message.payload.items.length > 0,
  );
  assert.equal(initial.payload.items.length, 20, 'default cap applies first');

  fireConfigurationChange({ maxImpactItems: 0 });
  const expanded = await waitForPosted(
    fake,
    'confidence',
    (message) => message.payload && message.payload.items.length === 25,
  );
  assert.equal(expanded.payload.items.length, 25);
});

test('refuses apply when the workspace scan failed instead of skipping other files', async () => {
  const { document, remotes, host: fake } = openWorkspace(CPP_SOURCE, [
    { text: REMOTE_USE_ONE, fileName: '/ws/use.cpp' },
  ]);
  fake.findFilesError = 'permission denied';
  await runCommand();
  // A stale panel from an earlier test may have been disposed while opening
  // this one; only track disposal from here on.
  fake.disposed = undefined;

  const failed = await waitForPosted(
    fake,
    'remote',
    (message) => message.payload && message.payload.status === 'error',
  );
  assert.equal(failed.payload.error, 'search');

  await fake.messageHandler({ type: 'apply', edited: reorderEdited() });
  assert.equal(document.text, CPP_SOURCE, 'the active file is left untouched');
  assert.equal(remotes[0].text, REMOTE_USE_ONE, 'the remote file is left untouched');
  assert.equal(fake.applyEditCalls, undefined, 'no WorkspaceEdit was applied');
  assert.ok(
    (fake.warningMessages || []).some((message) => /扫描失败/.test(message)),
    'the user is told the scan failed',
  );
  assert.equal(fake.disposed, undefined, 'the panel stays open');
});

test('ignores a duplicate apply while the first apply is still running', async () => {
  const { document, host: fake } = openOn(CPP_SOURCE, 'int combine');
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let entered;
  const reached = new Promise((resolve) => {
    entered = resolve;
  });
  fake.beforeApplyEdit = async () => {
    entered();
    await gate;
  };
  await runCommand();

  const first = fake.messageHandler({ type: 'apply', edited: reorderEdited() });
  await reached;
  assert.equal(fake.applyEditCalls, 1);

  const second = fake.messageHandler({ type: 'apply', edited: reorderEdited() });
  await flush();
  assert.equal(fake.applyEditCalls, 1, 'the concurrent apply never reaches WorkspaceEdit');

  release();
  await Promise.all([first, second]);
  assert.equal(fake.applyEditCalls, 1);
  assert.match(document.text, /combine\(2, 1\)/);
  assert.equal(fake.disposed, true);
});

test('releases the apply lock after a rejected request so a retry can proceed', async () => {
  const { document, host: fake } = openOn(CPP_SOURCE, 'int combine');
  await runCommand();

  await fake.messageHandler({
    type: 'apply',
    edited: {
      name: '2bad',
      returnType: 'int',
      params: [
        { id: 0, name: 'a', type: 'int' },
        { id: 1, name: 'b', type: 'int' },
      ],
    },
  });
  assert.equal(fake.applyEditCalls, undefined, 'the invalid request was rejected');
  assert.ok((fake.errorMessages || []).length > 0);
  assert.notEqual(fake.disposed, true, 'the panel stays open');

  await fake.messageHandler({ type: 'apply', edited: reorderEdited() });
  assert.equal(fake.applyEditCalls, 1, 'the retry is not blocked by a stuck lock');
  assert.match(document.text, /combine\(2, 1\)/);
  assert.equal(fake.disposed, true);
});
