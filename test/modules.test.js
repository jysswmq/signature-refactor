import test from 'node:test';
import assert from 'node:assert/strict';

import { classifyCode } from '../src/core/lex.js';
import { langInfo } from '../src/core/lang.js';
import { analyzeAt, findDeclarations } from '../src/core/signature.js';
import { findCallSites } from '../src/core/callsites.js';
import {
  adaptedEditedForDeclaration,
  buildPlan,
  declarationsHaveSameSignature,
} from '../src/core/plan.js';
import {
  activeExportTransitions,
  isModuleSyntax,
  moduleMentionsSymbol,
  parseCppIncludes,
  parseModuleSyntax,
  planModuleBindings,
} from '../src/core/modules.js';
import { applyEdits } from '../src/core/text.js';

function offsetOf(text, needle) {
  const index = text.indexOf(needle);
  assert.ok(index >= 0, `needle not found: ${needle}`);
  const words = [...needle.matchAll(/[A-Za-z_$][A-Za-z0-9_$]*/g)];
  const last = words[words.length - 1];
  return index + last.index;
}

function analyze(text, needle, langId) {
  const analysis = analyzeAt(text, offsetOf(text, needle), langId);
  assert.equal(analysis.ok, true, analysis.message || 'analysis must parse');
  return analysis;
}

function findSites(text, mask, info, model, declarations = []) {
  return findCallSites(text, mask, info, model, declarations);
}

function tsEntry(uid, text, activeModel) {
  const mask = classifyCode(text, 'ts');
  const info = langInfo('typescript');
  return {
    uid,
    text,
    mask,
    info,
    module: parseModuleSyntax(text, mask),
    sites: activeModel ? findSites(text, mask, info, activeModel) : [],
  };
}

function link(entry, source, targetUid, index = 0) {
  const ref = entry.module.references[index];
  assert.equal(ref.source, source);
  ref.target = targetUid;
}

test('parseCppIncludes reads directive includes and ignores comments/strings', () => {
  const text = [
    '#include "a.h"',
    '  # include <b/c.hpp>',
    '// #include "comment.h"',
    '/*',
    '#include "block.h"',
    '*/',
    'const char* s = "#include <str.h>";',
    '#include MACRO',
    '#include "multi.h" // trailing',
    '',
  ].join('\n');
  const mask = classifyCode(text, 'cpp');
  const includes = parseCppIncludes(text, mask);
  assert.deepEqual(
    includes.map((item) => ({ specifier: item.specifier, quoted: item.quoted, line: item.line })),
    [
      { specifier: 'a.h', quoted: true, line: 1 },
      { specifier: 'b/c.hpp', quoted: false, line: 2 },
      { specifier: 'multi.h', quoted: true, line: 9 },
    ],
  );
  assert.deepEqual(parseCppIncludes('', mask), []);
  assert.deepEqual(parseCppIncludes(text, null), []);
});

test('parseModuleSyntax parses imports, reexports, local exports and exported declarations', () => {
  const text = [
    "import def, { foo, bar as baz, type T } from './a';",
    "import * as ns from './b';",
    "import './side-effect';",
    "import type { X } from './types';",
    "import(",
    "  './dynamic'",
    ");",
    "import.meta.url;",
    "// import { nope } from './comment';",
    "const s = \"import { fake } from './str'\";",
    "export { foo, bar as pub } from './a';",
    "export * from './all';",
    "export * as space from './space';",
    "export type { Y } from './types';",
    'export { foo as localPub, baz };',
    'export function make(a) { return a; }',
    'export async function run() {}',
    'export const arrow = (x) => x;',
    'export default function defFn() {}',
    'const notExport = 1;',
    'export default notExport;',
    '',
  ].join('\n');
  const mask = classifyCode(text, 'ts');
  const module = parseModuleSyntax(text, mask);
  assert.equal(isModuleSyntax(module), true);
  assert.equal(isModuleSyntax(null), false);
  assert.equal(module.references.length, 8);

  const first = module.references[0];
  assert.equal(first.kind, 'import');
  assert.equal(first.source, './a');
  assert.equal(first.typeOnly, false);
  assert.equal(first.sideEffect, false);
  assert.deepEqual(
    first.bindings.map((binding) => ({
      kind: binding.kind,
      imported: binding.imported,
      local: binding.local,
      aliased: binding.aliased,
    })),
    [
      { kind: 'default', imported: 'default', local: 'def', aliased: false },
      { kind: 'named', imported: 'foo', local: 'foo', aliased: false },
      { kind: 'named', imported: 'bar', local: 'baz', aliased: true },
    ],
  );
  assert.equal(text.slice(first.bindings[2].importedStart, first.bindings[2].importedEnd), 'bar');
  assert.equal(text.slice(first.bindings[2].localStart, first.bindings[2].localEnd), 'baz');

  const namespace = module.references[1];
  assert.deepEqual(namespace.bindings.map((binding) => binding.kind), ['namespace']);
  assert.equal(namespace.bindings[0].local, 'ns');

  assert.equal(module.references[2].sideEffect, true);
  assert.deepEqual(module.references[2].bindings, []);
  assert.equal(module.references[3].typeOnly, true);
  assert.deepEqual(module.references[3].bindings, []);

  const reexport = module.references[4];
  assert.equal(reexport.kind, 'reexport');
  assert.deepEqual(
    reexport.bindings.map((binding) => ({
      imported: binding.imported,
      exported: binding.exported,
      aliased: binding.aliased,
    })),
    [
      { imported: 'foo', exported: 'foo', aliased: false },
      { imported: 'bar', exported: 'pub', aliased: true },
    ],
  );
  assert.equal(module.references[5].kind, 'exportAll');
  assert.equal(module.references[5].source, './all');
  assert.equal(module.references[6].kind, 'exportNamespace');
  assert.equal(module.references[6].exported, 'space');
  assert.equal(module.references[7].typeOnly, true);
  assert.deepEqual(module.references[7].bindings, []);

  assert.equal(module.localExports.length, 1);
  assert.deepEqual(
    module.localExports[0].bindings.map((binding) => ({
      local: binding.local,
      exported: binding.exported,
      aliased: binding.aliased,
    })),
    [
      { local: 'foo', exported: 'localPub', aliased: true },
      { local: 'baz', exported: 'baz', aliased: false },
    ],
  );
  assert.deepEqual(
    module.exportDecls.map((decl) => ({ name: decl.name, default: decl.default })),
    [
      { name: 'make', default: false },
      { name: 'run', default: false },
      { name: 'arrow', default: false },
      { name: 'defFn', default: true },
    ],
  );

  assert.equal(moduleMentionsSymbol(module, 'bar'), true);
  assert.equal(moduleMentionsSymbol(module, 'pub'), true);
  assert.equal(moduleMentionsSymbol(module, 'make'), true);
  assert.equal(moduleMentionsSymbol(module, 'def'), true);
  assert.equal(moduleMentionsSymbol(module, 'nope'), false);

  assert.deepEqual([...activeExportTransitions(module, 'make', 'build')], [['make', 'build']]);
  assert.equal(activeExportTransitions(module, 'foo', 'renamed').size, 0);
  assert.equal(activeExportTransitions(module, 'defFn', 'renamed').size, 0);
});

test('planModuleBindings renames safe imports, preserves aliases and falls back for local values', () => {
  const activeText = 'export function foo(a: number): number {\n  return a;\n}\n';
  const active = analyze(activeText, 'function foo', 'typescript');
  const activeUid = 'file:///a.ts';
  const activeMask = classifyCode(activeText, 'ts');
  const activeEntry = {
    uid: activeUid,
    text: activeText,
    mask: activeMask,
    module: parseModuleSyntax(activeText, activeMask),
    sites: [],
    info: active.info,
  };

  const safeText = "import { foo } from './a';\nfoo(1);\n";
  const safe = tsEntry('file:///safe.ts', safeText, active.model);
  link(safe, './a', activeUid);

  const unsafeText =
    "import { foo } from './a';\nconst handler = foo;\nexport { handler };\nfoo(1);\n";
  const unsafe = tsEntry('file:///unsafe.ts', unsafeText, active.model);
  link(unsafe, './a', activeUid);

  const aliasText = "import { foo as f } from './a';\nf(1);\n";
  const alias = tsEntry('file:///alias.ts', aliasText);
  link(alias, './a', activeUid);

  const collisionText =
    "import { foo } from './a';\nfunction bar(): number {\n  return 0;\n}\nfoo(1);\n";
  const collision = tsEntry('file:///collision.ts', collisionText, active.model);
  link(collision, './a', activeUid);

  const reexportLocalText = "import { foo } from './a';\nexport { foo };\nfoo(1);\n";
  const reexportLocal = tsEntry('file:///local.ts', reexportLocalText, active.model);
  link(reexportLocal, './a', activeUid);

  const reexportBarrelText = "export { foo } from './a';\n";
  const reexportBarrel = tsEntry('file:///barrel.ts', reexportBarrelText);
  link(reexportBarrel, './a', activeUid);

  const exportAllText = "export * from './a';\n";
  const exportAll = tsEntry('file:///all.ts', exportAllText);
  link(exportAll, './a', activeUid);

  const consumerText = "import { foo } from './barrel';\nfoo(2);\n";
  const consumer = tsEntry('file:///consumer.ts', consumerText, active.model);
  link(consumer, './barrel', 'file:///barrel.ts');

  const consumerAllText = "import { foo } from './all';\nfoo(3);\n";
  const consumerAll = tsEntry('file:///consumer-all.ts', consumerAllText, active.model);
  link(consumerAll, './all', 'file:///all.ts');

  const files = new Map([
    [activeUid, activeEntry],
    [safe.uid, safe],
    [unsafe.uid, unsafe],
    [alias.uid, alias],
    [collision.uid, collision],
    [reexportLocal.uid, reexportLocal],
    [reexportBarrel.uid, reexportBarrel],
    [exportAll.uid, exportAll],
    [consumer.uid, consumer],
    [consumerAll.uid, consumerAll],
  ]);

  const plan = planModuleBindings({
    activeUid,
    oldName: 'foo',
    newName: 'bar',
    activeModule: activeEntry.module,
    files,
  });

  const safeResult = plan.byFile.get(safe.uid);
  assert.equal(safeResult.conflict, false);
  assert.equal(safeResult.changed, 1);
  assert.equal(safeResult.localName, null);
  assert.equal(applyEdits(safeText, safeResult.edits), "import { bar } from './a';\nfoo(1);\n");
  assert.equal(safeResult.rows[0].kind, 'binding');
  assert.equal(safeResult.rows[0].bindingKind, 'import');
  assert.equal(safeResult.rows[0].status, 'changed');
  assert.equal(safeResult.rows[0].before, "import { foo } from './a'");
  assert.equal(safeResult.rows[0].after, "import { bar } from './a'");

  const unsafeResult = plan.byFile.get(unsafe.uid);
  assert.equal(unsafeResult.localName, 'foo');
  assert.equal(unsafeResult.changed, 1);
  assert.equal(
    applyEdits(unsafeText, unsafeResult.edits),
    "import { bar as foo } from './a';\nconst handler = foo;\nexport { handler };\nfoo(1);\n",
  );

  const aliasResult = plan.byFile.get(alias.uid);
  assert.equal(aliasResult.localName, null);
  assert.equal(applyEdits(aliasText, aliasResult.edits), "import { bar as f } from './a';\nf(1);\n");

  const collisionResult = plan.byFile.get(collision.uid);
  assert.equal(collisionResult.localName, 'foo');
  assert.equal(
    applyEdits(collisionText, collisionResult.edits),
    "import { bar as foo } from './a';\nfunction bar(): number {\n  return 0;\n}\nfoo(1);\n",
  );

  const localResult = plan.byFile.get(reexportLocal.uid);
  assert.equal(localResult.localName, null);
  assert.equal(applyEdits(reexportLocalText, localResult.edits), "import { bar } from './a';\nexport { bar };\nfoo(1);\n");
  assert.deepEqual(
    localResult.rows.map((row) => [row.bindingKind, row.status]),
    [
      ['import', 'changed'],
      ['localExport', 'changed'],
    ],
  );

  const barrelResult = plan.byFile.get(reexportBarrel.uid);
  assert.equal(applyEdits(reexportBarrelText, barrelResult.edits), "export { bar } from './a';\n");
  assert.equal(barrelResult.changed, 1);
  assert.equal(consumerResult(plan, consumer.uid, consumerText), "import { bar } from './barrel';\nfoo(2);\n");

  const allResult = plan.byFile.get(exportAll.uid);
  assert.deepEqual(allResult.edits, []);
  assert.equal(allResult.changed, 0);
  assert.equal(consumerResult(plan, consumerAll.uid, consumerAllText), "import { bar } from './all';\nfoo(3);\n");
});

function consumerResult(plan, uid, text) {
  const result = plan.byFile.get(uid);
  assert.ok(result, `missing plan for ${uid}`);
  return applyEdits(text, result.edits);
}

test('planModuleBindings falls back to an alias when a call site is excluded', () => {
  const activeText = 'export function foo(a: number, b: number): number {\n  return a + b;\n}\n';
  const active = analyze(activeText, 'function foo', 'typescript');
  const activeUid = 'file:///a.ts';
  const activeMask = classifyCode(activeText, 'ts');
  const activeEntry = {
    uid: activeUid,
    text: activeText,
    mask: activeMask,
    module: parseModuleSyntax(activeText, activeMask),
    sites: [],
    info: active.info,
  };

  const useText = "import { foo } from './a';\nfoo(1, 2);\nfoo(3, 4);\n";
  const use = tsEntry('file:///use.ts', useText, active.model);
  link(use, './a', activeUid);
  assert.deepEqual(use.sites.map((site) => site.callText), ['foo(1, 2)', 'foo(3, 4)']);

  const files = new Map([
    [activeUid, activeEntry],
    [use.uid, use],
  ]);
  const baseInput = {
    activeUid,
    oldName: 'foo',
    newName: 'bar',
    activeModule: activeEntry.module,
    files,
  };

  // Without exclusions the import is renamed locally (no regression).
  const plain = planModuleBindings(baseInput);
  const plainResult = plain.byFile.get(use.uid);
  assert.equal(plainResult.conflict, false);
  assert.equal(plainResult.localName, null);
  assert.equal(
    applyEdits(useText, plainResult.edits),
    "import { bar } from './a';\nfoo(1, 2);\nfoo(3, 4);\n",
  );

  // Excluding one call must keep the old local binding alive via an alias.
  for (const excluded of [new Set([1]), [1]]) {
    const plan = planModuleBindings({
      ...baseInput,
      excludedByFile: new Map([[use.uid, excluded]]),
    });
    const result = plan.byFile.get(use.uid);
    assert.equal(result.conflict, false);
    assert.equal(result.localName, 'foo');
    assert.equal(
      applyEdits(useText, result.edits),
      "import { bar as foo } from './a';\nfoo(1, 2);\nfoo(3, 4);\n",
      'the excluded call still resolves through the alias',
    );
    assert.equal(result.rows[0].after, "import { bar as foo } from './a'");
  }

  // A local re-export of the same binding also keeps the alias instead of
  // turning into a dangling identifier.
  const localText = "import { foo } from './a';\nexport { foo };\nfoo(1, 2);\nfoo(3, 4);\n";
  const local = tsEntry('file:///local.ts', localText, active.model);
  link(local, './a', activeUid);
  const localPlan = planModuleBindings({
    activeUid,
    oldName: 'foo',
    newName: 'bar',
    activeModule: activeEntry.module,
    files: new Map([
      [activeUid, activeEntry],
      [local.uid, local],
    ]),
    excludedByFile: new Map([[local.uid, [1]]]),
  });
  const localResult = localPlan.byFile.get(local.uid);
  assert.equal(localResult.localName, 'foo');
  assert.equal(
    applyEdits(localText, localResult.edits),
    "import { bar as foo } from './a';\nexport { foo };\nfoo(1, 2);\nfoo(3, 4);\n",
  );
});

test('planModuleBindings leaves unchanged identity rows and keeps default imports local', () => {
  const normalText = "import { foo } from './a';\nfoo(1);\n";
  const normal = tsEntry('file:///normal.ts', normalText);
  link(normal, './a', 'file:///a.ts');
  const activeText = 'export function foo(a: number): number {\n  return a;\n}\n';
  const active = analyze(activeText, 'function foo', 'typescript');
  const activeMask = classifyCode(activeText, 'ts');
  const activeEntry = {
    uid: 'file:///a.ts',
    text: activeText,
    mask: activeMask,
    module: parseModuleSyntax(activeText, activeMask),
    sites: [],
    info: active.info,
  };
  const identityPlan = planModuleBindings({
    activeUid: 'file:///a.ts',
    oldName: 'foo',
    newName: 'foo',
    activeModule: activeEntry.module,
    files: new Map([
      ['file:///a.ts', activeEntry],
      [normal.uid, normal],
    ]),
  });
  const normalResult = identityPlan.byFile.get(normal.uid);
  assert.equal(normalResult.changed, 0);
  assert.deepEqual(normalResult.edits, []);
  assert.equal(normalResult.rows.length, 1);
  assert.equal(normalResult.rows[0].status, 'unchanged');
  assert.equal(normalResult.rows[0].before, "import { foo } from './a'");
  assert.equal(normalResult.rows[0].after, "import { foo } from './a'");
  assert.equal(normalResult.localName, null);

  const defaultActiveText = 'export default function foo(a: number): number {\n  return a;\n}\n';
  const defaultActive = analyze(defaultActiveText, 'function foo', 'typescript');
  const defaultActiveMask = classifyCode(defaultActiveText, 'ts');
  const defaultActiveEntry = {
    uid: 'file:///a.ts',
    text: defaultActiveText,
    mask: defaultActiveMask,
    module: parseModuleSyntax(defaultActiveText, defaultActiveMask),
    sites: [],
    info: defaultActive.info,
  };
  const defaultText = "import foo from './a';\nfoo(1);\n";
  const defaultEntry = tsEntry('file:///default.ts', defaultText, defaultActive.model);
  link(defaultEntry, './a', 'file:///a.ts');
  assert.equal(defaultActiveEntry.module.references.length, 0);
  const defaultPlan = planModuleBindings({
    activeUid: 'file:///a.ts',
    oldName: 'foo',
    newName: 'bar',
    activeModule: defaultActiveEntry.module,
    files: new Map([
      ['file:///a.ts', defaultActiveEntry],
      [defaultEntry.uid, defaultEntry],
    ]),
  });
  const defaultResult = defaultPlan.byFile.get(defaultEntry.uid);
  assert.equal(defaultResult.paired, true);
  assert.equal(defaultResult.localName, 'foo');
  assert.equal(defaultResult.changed, 0);
  assert.deepEqual(defaultResult.edits, []);
  assert.equal(defaultResult.rows.length, 1);
  assert.equal(defaultResult.rows[0].status, 'unchanged');
});

test('renameOccurrences=false renames the declaration and calls but leaves other value references', () => {
  const text = [
    'int combine(int a) {',
    '  return a;',
    '}',
    '',
    'int (*pick())(int) {',
    '  return &combine;',
    '}',
    '',
    'void use() {',
    '  combine(1);',
    '}',
    '',
  ].join('\n');
  const analysis = analyze(text, 'int combine', 'cpp');
  const info = langInfo('cpp');
  const mask = classifyCode(text, 'cpp');
  const declarations = findDeclarations(text, mask, info, 'combine');
  const sites = findSites(text, mask, info, analysis.model, declarations);
  const edited = {
    name: 'add',
    returnType: 'int',
    params: [{ id: 0, name: 'a', type: 'int' }],
  };

  const limited = buildPlan({
    text,
    mask,
    info,
    model: analysis.model,
    edited,
    sites,
    declarations,
    langId: 'cpp',
    options: { renameOccurrences: false },
  });
  assert.equal(limited.ok, true, JSON.stringify(limited.errors));
  assert.match(limited.newText, /int add\(int a\)/);
  assert.match(limited.newText, /add\(1\)/);
  assert.match(limited.newText, /return &combine;/);

  const full = buildPlan({
    text,
    mask,
    info,
    model: analysis.model,
    edited,
    sites,
    declarations,
    langId: 'cpp',
  });
  assert.equal(full.ok, true, JSON.stringify(full.errors));
  assert.match(full.newText, /return &add;/);
});

test('adaptedEditedForDeclaration maps target parameter names and added arguments', () => {
  const sourceText = 'int combine(int a, int b);\n';
  const targetText = 'int combine(int x, int y);\n';
  const source = analyze(sourceText, 'int combine', 'cpp');
  const target = analyze(targetText, 'int combine', 'cpp');
  assert.equal(declarationsHaveSameSignature(source.model, target.model), true);

  const reordered = {
    name: 'combine',
    returnType: 'int',
    params: [
      { id: 1, name: 'b', type: 'int' },
      { id: 0, name: 'a', type: 'int' },
    ],
  };
  const adapted = adaptedEditedForDeclaration(source.model, target.model, reordered);
  assert.deepEqual(
    adapted.params.map((param) => ({ id: param.id, name: param.name, type: param.type })),
    [
      { id: 1, name: 'y', type: 'int' },
      { id: 0, name: 'x', type: 'int' },
    ],
  );

  const explicitlyRenamed = adaptedEditedForDeclaration(source.model, target.model, {
    name: 'add',
    returnType: 'int',
    params: [
      { id: 0, name: 'left', type: 'int' },
      { id: 1, name: 'b', type: 'int' },
    ],
  });
  assert.equal(explicitlyRenamed.name, 'add');
  assert.deepEqual(
    explicitlyRenamed.params.map((param) => param.name),
    ['left', 'y'],
  );

  const added = adaptedEditedForDeclaration(source.model, target.model, {
    name: 'combine',
    returnType: 'int',
    params: [
      { id: 0, name: 'a', type: 'int' },
      { id: 1, name: 'b', type: 'int' },
      { id: -1, name: 'c', type: 'int', defaultValue: '0', callArg: '42' },
    ],
    removed: [1],
  });
  const addition = added.params[2];
  assert.deepEqual(addition, {
    id: -1,
    name: 'c',
    type: 'int',
    defaultValue: '',
    callArg: '42',
  });
  assert.deepEqual(added.removed, [1]);
});
