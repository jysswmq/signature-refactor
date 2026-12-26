import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { LANGUAGE_IDS } from '../src/core/lang.js';
import { headlessBrowserArgs } from '../scripts/ui-browser.mjs';

const root = resolve(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
const nlsEn = JSON.parse(readFileSync(resolve(root, 'package.nls.json'), 'utf8'));
const nlsZh = JSON.parse(readFileSync(resolve(root, 'package.nls.zh-cn.json'), 'utf8'));
const lock = JSON.parse(readFileSync(resolve(root, 'package-lock.json'), 'utf8'));
const changelog = readFileSync(resolve(root, 'CHANGELOG.md'), 'utf8');
const workflow = readFileSync(resolve(root, '.github/workflows/publish.yml'), 'utf8');

test('manifest activation languages stay in sync with LANGUAGE_IDS', () => {
  const events = pkg.activationEvents;
  assert.ok(Array.isArray(events) && events.length > 0);
  assert.ok(
    events.every((event) => typeof event === 'string' && event.startsWith('onLanguage:')),
    'activationEvents only lists onLanguage events',
  );
  assert.equal(new Set(events).size, events.length, 'activationEvents has no duplicates');
  const ids = events.map((event) => event.slice('onLanguage:'.length));
  assert.deepEqual(ids.slice().sort(), [...LANGUAGE_IDS].slice().sort());
});

test('capabilities explicitly disable untrusted and virtual workspaces with localized reasons', () => {
  assert.ok(pkg.capabilities, 'manifest declares capabilities');
  const untrusted = pkg.capabilities.untrustedWorkspaces;
  const virtual = pkg.capabilities.virtualWorkspaces;
  assert.equal(untrusted?.supported, false);
  assert.equal(virtual?.supported, false);
  for (const [name, capability] of [
    ['untrustedWorkspaces', untrusted],
    ['virtualWorkspaces', virtual],
  ]) {
    const placeholder = capability.description;
    assert.match(placeholder, /^%.+%$/, `${name} description is an NLS placeholder`);
    const key = placeholder.slice(1, -1);
    for (const [locale, nls] of [['en', nlsEn], ['zh-cn', nlsZh]]) {
      assert.equal(typeof nls[key], 'string', `${locale} has ${key}`);
      assert.ok(nls[key].trim().length > 0, `${locale} ${key} is non-empty`);
    }
  }
});

test('manifest declares the Node.js requirement for build and packaging tooling', () => {
  assert.equal(pkg.engines.vscode, '^1.85.0');
  assert.equal(pkg.engines.node, '>=22');
});

test('headless UI browser args disable the sandbox only on Linux', () => {
  const windows = headlessBrowserArgs('/tmp/profile', [], 'win32');
  assert.ok(windows.includes('--headless=new'));
  assert.ok(windows.includes('--dump-dom'));
  assert.ok(windows.includes('--user-data-dir=/tmp/profile'));
  assert.ok(!windows.includes('--no-sandbox'));
  assert.ok(!windows.includes('--disable-dev-shm-usage'));

  const linux = headlessBrowserArgs('/tmp/profile', ['--allow-file-access-from-files'], 'linux');
  assert.ok(linux.includes('--no-sandbox'));
  assert.ok(linux.includes('--disable-dev-shm-usage'));
  assert.ok(linux.includes('--allow-file-access-from-files'));

  const mac = headlessBrowserArgs('/tmp/profile', [], 'darwin');
  assert.ok(!mac.includes('--no-sandbox'));
});

test('packaging and release workflow share the pinned local vsce', () => {
  const packageScript = readFileSync(resolve(root, 'scripts/package.mjs'), 'utf8');
  assert.match(pkg.devDependencies['@vscode/vsce'], /^\d+\.\d+\.\d+$/);
  assert.ok(packageScript.includes("require.resolve('@vscode/vsce/package.json')"));
  assert.ok(packageScript.includes("'--no-dependencies'"));
  assert.ok(workflow.includes('npm run vsix -- --out'));
  assert.ok(workflow.includes('npm exec -- vsce publish --oidc'));
  assert.ok(!workflow.includes('vsce@latest'));
  assert.ok(workflow.includes('actions/checkout@v4'));
  assert.ok(workflow.includes('actions/setup-node@v4'));
  assert.ok(!workflow.includes('actions/checkout@v5'));
  assert.ok(!workflow.includes('actions/setup-node@v5'));
});

test('manifest exposes semantic settings and the diagnostics command with localized strings', () => {
  const props = pkg.contributes.configuration.properties;
  const semantic = props['signatureRefactor.semanticCheck'];
  assert.deepEqual(semantic.enum, ['off', 'hint', 'filter']);
  assert.equal(semantic.default, 'hint');
  assert.equal(semantic.scope, 'window');
  assert.equal(semantic.enumDescriptions.length, 3);
  const timeout = props['signatureRefactor.semanticTimeoutMs'];
  assert.equal(timeout.type, 'number');
  assert.equal(timeout.default, 1500);
  assert.equal(timeout.minimum, 200);
  assert.equal(timeout.maximum, 10000);
  assert.equal(timeout.scope, 'window');
  const command = pkg.contributes.commands.find(
    (entry) => entry.command === 'signatureRefactor.showOutput',
  );
  assert.ok(command);
  assert.equal(command.category, 'Signature Refactor');
  assert.equal(command.title, '%command.showOutput.title%');
  assert.ok(pkg.keywords.includes('python'), 'Python support is advertised as a keyword');

  const placeholders = [
    semantic.description,
    ...semantic.enumDescriptions,
    timeout.description,
    command.title,
  ];
  for (const placeholder of placeholders) {
    assert.match(placeholder, /^%.+%$/);
    const key = placeholder.slice(1, -1);
    for (const [locale, nls] of [['en', nlsEn], ['zh-cn', nlsZh]]) {
      assert.equal(typeof nls[key], 'string', `${locale} has ${key}`);
      assert.ok(nls[key].trim().length > 0, `${locale} ${key} is non-empty`);
    }
  }
  assert.ok(nlsEn['config.maxImpactItems.description'].includes('preview'));
  assert.ok(nlsZh['config.maxImpactItems.description'].includes('预览'));
});

test('test:ui appends the Python webview script', () => {
  assert.match(pkg.scripts['test:ui'], /&& node scripts\/test-python-webview\.mjs$/);
});

test('release metadata matches the current package version', () => {
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.equal(lock.version, pkg.version, 'package-lock root version matches package.json');
  assert.equal(lock.packages[''].version, pkg.version, 'package-lock workspace version matches package.json');
  const heading = new RegExp(`^## ${pkg.version.replace(/\./g, '\\.')}$`, 'm');
  assert.match(changelog, heading, `CHANGELOG has a ${pkg.version} section`);
});
