import test from 'node:test';
import assert from 'node:assert/strict';

import { readFixture } from './fixtures.js';
import { classifyCode, KIND } from '../src/core/lex.js';
import {
  applyEdits,
  findWordAt,
  matchClose,
  splitParamListChunks,
  splitTopLevel,
} from '../src/core/text.js';
import { analyzeAt, findDeclarations, listDeclarations } from '../src/core/signature.js';
import { findCallSites } from '../src/core/callsites.js';
import {
  buildCallSitePlan,
  buildPlan,
  canAddParameter,
  canDeleteParameter,
  describeEditable,
  previewSignature,
  verifyRendered,
} from '../src/core/plan.js';
import { buildHierarchy } from '../src/core/hierarchy.js';
import { findParameterUsages } from '../src/core/usage.js';
import { langInfo, supportsParameterDefaults } from '../src/core/lang.js';
import { analyzeText, initialPreviews } from '../src/host/session.js';
import {
  classifyPyChunks,
  collectFStringSpans,
  fstringInterpolationHasIdentifier,
  keywordLabelAt,
} from '../src/core/pyargs.js';

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

/**
 * Offset of the *last identifier* inside `needle`, so tests can write
 * `'void f'` and have the cursor end up on the function name `f`.
 */
function offsetOf(text, needle) {
  const index = text.indexOf(needle);
  assert.ok(index >= 0, `needle not found: ${needle}`);
  const words = [...needle.matchAll(/[A-Za-z_$][A-Za-z0-9_$]*/g)];
  const last = words[words.length - 1];
  return index + last.index;
}

function analyze(text, needle, langId) {
  const offset = offsetOf(text, needle);
  const analysis = analyzeAt(text, offset, langId);
  return analysis;
}

function mustAnalyze(text, needle, langId) {
  const analysis = analyze(text, needle, langId);
  assert.equal(analysis.ok, true, analysis.message);
  return analysis;
}

function planFor(text, needle, langId, edit, options = {}) {
  const analysis = mustAnalyze(text, needle, langId);
  const sites = findCallSites(text, analysis.mask, analysis.info, analysis.model, analysis.declarations);
  const plan = buildPlan({
    text,
    mask: analysis.mask,
    info: analysis.info,
    model: analysis.model,
    edited: edit(analysis.model),
    sites,
    options,
  });
  return { analysis, sites, plan };
}

function planAt(text, offset, langId, edit, options = {}) {
  const analysis = analyzeAt(text, offset, langId);
  assert.equal(analysis.ok, true, analysis.message);
  const sites = findCallSites(text, analysis.mask, analysis.info, analysis.model, analysis.declarations);
  const plan = buildPlan({
    text,
    mask: analysis.mask,
    info: analysis.info,
    model: analysis.model,
    edited: edit(analysis.model),
    sites,
    options,
  });
  return { analysis, sites, plan };
}

/** Shorthand: rename/reorder/delete helper producing the `edited` payload. */
function edited(model, { name, returnType, names = {}, types = {}, order, removed = [], add = [] } = {}) {
  const removedIds = new Set(removed);
  const params = model.params
    .filter((param) => !removedIds.has(param.index))
    .map((param) => ({
      id: param.index,
      name: names[param.index] !== undefined ? names[param.index] : param.name,
      type: types[param.index] !== undefined ? types[param.index] : param.type,
    }));
  const byId = new Map(params.map((param) => [param.id, param]));
  const ordered = order ? order.map((id) => byId.get(id)).filter(Boolean) : params;
  if (add.length > 0) {
    const additions = add.map((entry, position) => ({
      id: -1 - position,
      name: entry.name,
      type: entry.type,
      defaultValue: entry.defaultValue !== undefined ? entry.defaultValue : '',
      callArg: entry.callArg !== undefined ? entry.callArg : '',
    }));
    const variadicIndex = ordered.findIndex((param) => {
      const original = model.params[param.id];
      return Boolean(original && (original.variadic || original.type === '...'));
    });
    const insertAt = variadicIndex >= 0 ? variadicIndex : ordered.length;
    ordered.splice(insertAt, 0, ...additions);
  }
  return {
    name: name !== undefined ? name : model.name,
    returnType: returnType !== undefined ? returnType : model.returnType.text,
    params: ordered,
    removed: [...removedIds].sort((a, b) => a - b),
  };
}

/* ------------------------------------------------------------------ */
/* lexer                                                               */
/* ------------------------------------------------------------------ */

test('lexer masks comments, strings and directives', () => {
  const text = [
    '#include <vector>',
    'void f() {',
    '  // call(a, b)',
    '  printf("f(%d)", 1);',
    "  char c = '(';",
    '  /* block ) { */',
    '}',
  ].join('\n');
  const mask = classifyCode(text, 'cpp');
  const line2 = text.indexOf('// call');
  assert.equal(mask[line2], KIND.COMMENT);
  const str = text.indexOf('"f(%d)"');
  assert.equal(mask[str], KIND.STRING);
  const directive = text.indexOf('#include');
  assert.equal(mask[directive], KIND.DIRECTIVE);
  // parentheses inside strings/comments must not be code
  const parenInString = text.indexOf('(', str);
  assert.notEqual(mask[parenInString], KIND.CODE);
  assert.equal(mask[text.indexOf('void f')], KIND.CODE);
});

test('lexer keeps template interpolation as code', () => {
  const text = 'const msg = `hello ${user.name} and ${count} items`;\nnext();';
  const mask = classifyCode(text, 'ts');
  const user = text.indexOf('user.name');
  assert.equal(mask[user], KIND.CODE);
  const literal = text.indexOf('hello');
  assert.equal(mask[literal], KIND.STRING);
  assert.equal(mask[text.indexOf('next')], KIND.CODE);
});

test('lexer handles C++ raw strings and escaped quotes', () => {
  const text = 'auto s = R"xy(f(1, 2) )" )xy"; void g();';
  const mask = classifyCode(text, 'cpp');
  const inside = text.indexOf('f(1');
  assert.equal(mask[inside], KIND.STRING);
  assert.equal(mask[text.indexOf('void g')], KIND.CODE);

  const escaped = 'printf("a\\"b("); g();';
  const mask2 = classifyCode(escaped, 'cpp');
  assert.equal(mask2[escaped.indexOf('b(')], KIND.STRING);
  assert.equal(mask2[escaped.indexOf('g()')], KIND.CODE);
});

/* ------------------------------------------------------------------ */
/* text utilities                                                      */
/* ------------------------------------------------------------------ */

test('findWordAt works at both ends of an identifier', () => {
  const text = 'void doWork();';
  assert.deepEqual(findWordAt(text, 5), { word: 'doWork', start: 5, end: 11 });
  assert.deepEqual(findWordAt(text, 11), { word: 'doWork', start: 5, end: 11 });
  assert.equal(findWordAt(text, 12), null, '`(` is not inside an identifier');
});

test('matchClose ignores brackets in strings and comments', () => {
  const text = 'f(")", /* ) */ g(1))';
  const mask = classifyCode(text, 'cpp');
  assert.equal(matchClose(text, 1, mask), text.length - 1);
});

test('splitTopLevel respects templates, strings and nesting', () => {
  const text = 'std::map<int, float> m, const std::string& s, f(a, b)';
  const mask = classifyCode(text, 'cpp');
  const chunks = splitTopLevel(text, 0, text.length, mask, { angles: true });
  assert.equal(chunks.length, 3);
  assert.equal(text.slice(...[chunks[0].start, chunks[0].end]), 'std::map<int, float> m');
  assert.equal(text.slice(chunks[1].start, chunks[1].end), ' const std::string& s');
  assert.equal(text.slice(chunks[2].start, chunks[2].end), ' f(a, b)');
});

test('splitTopLevel falls back when angle brackets are unbalanced', () => {
  const text = 'a < b, c';
  const mask = classifyCode(text, 'cpp');
  const chunks = splitTopLevel(text, 0, text.length, mask, { angles: true });
  assert.equal(chunks.length, 2);
});

test('splitParamListChunks keeps nested declarators atomic', () => {
  const text = 'void run(int (*stage)(StageCallback, int), int flags) {}';
  const mask = classifyCode(text, 'cpp');
  const open = text.indexOf('(');
  const close = matchClose(text, open, mask);
  const chunks = splitParamListChunks(text, mask, open, close);
  assert.equal(chunks.length, 2);
  assert.equal(
    text.slice(chunks[0].start, chunks[0].end),
    'int (*stage)(StageCallback, int)',
  );
  assert.equal(text.slice(chunks[1].start, chunks[1].end), ' int flags');
});

test('splitParamListChunks survives commas and brackets inside comments', () => {
  const text = 'void run(int (*cb)(int a, int b), /* keep, ) me */ int flags) {}';
  const mask = classifyCode(text, 'cpp');
  const open = text.indexOf('(');
  const close = matchClose(text, open, mask);
  const chunks = splitParamListChunks(text, mask, open, close);
  assert.equal(chunks.length, 2);
  assert.equal(
    text.slice(chunks[0].start, chunks[0].end),
    'int (*cb)(int a, int b)',
  );
  assert.equal(text.slice(chunks[1].start, chunks[1].end), ' /* keep, ) me */ int flags');
});

test('splitParamListChunks handles template commas and rejects bad ranges', () => {
  const text = 'void run(std::pair<int, int> p, int q) {}';
  const mask = classifyCode(text, 'cpp');
  const open = text.indexOf('(');
  const close = matchClose(text, open, mask);
  assert.equal(splitParamListChunks(text, mask, open, close).length, 2);
  assert.deepEqual(splitParamListChunks(text, mask, -1, close), []);
  assert.deepEqual(splitParamListChunks(text, mask, open, open), []);
  assert.deepEqual(splitParamListChunks(text, mask, open, text.length + 1), []);
});

/* ------------------------------------------------------------------ */
/* C / C++ signatures                                                  */
/* ------------------------------------------------------------------ */

test('parses a simple C++ definition', () => {
  const text = 'void function(int a, int b) {\n  int sum = a + b;\n}\n';
  const { model } = mustAnalyze(text, 'function', 'cpp');
  assert.equal(model.name, 'function');
  assert.equal(model.returnType.text, 'void');
  assert.equal(model.params.length, 2);
  assert.deepEqual(model.params.map((p) => p.name), ['a', 'b']);
  assert.deepEqual(model.params.map((p) => p.type), ['int', 'int']);
  assert.equal(model.kind, 'definition');
  assert.equal(text.slice(model.bodyStart, model.bodyEnd + 1), '{\n  int sum = a + b;\n}');
});

test('parses specifiers, references, defaults and qualified return types', () => {
  const text = [
    'namespace ns {',
    'static inline const std::string &make(const std::string &name,',
    '                                 int count = 3) {',
    '  return name;',
    '}',
    '}',
  ].join('\n');
  const { model } = mustAnalyze(text, 'make', 'cpp');
  assert.equal(model.returnType.text, 'const std::string &');
  assert.equal(model.params.length, 2);
  assert.equal(model.params[0].type, 'const std::string &');
  assert.equal(model.params[0].name, 'name');
  assert.equal(model.params[1].name, 'count');
  assert.equal(model.params[1].defaultValue, '3');
});

test('parses a C++ member definition with a constructor', () => {
  const text = 'Foo::Foo(int value) : m_value(value), m_other(0) {\n}\n';
  const { model } = mustAnalyze(text, 'Foo::Foo', 'cpp');
  assert.equal(model.name, 'Foo');
  assert.equal(model.qualifier, 'Foo::');
  assert.equal(model.returnType.text, '');
  assert.equal(model.syntax, 'constructor');
  assert.equal(model.params[0].name, 'value');
});

test('parses prototypes, void parameter lists and const noexcept', () => {
  const text = 'int lookup(const char *key) const noexcept;\nvoid cleanup(void);\n';
  const first = mustAnalyze(text, 'lookup', 'cpp').model;
  assert.equal(first.kind, 'declaration');
  assert.equal(first.returnType.text, 'int');
  assert.equal(first.params[0].name, 'key');
  assert.equal(first.params[0].type, 'const char *');

  const second = mustAnalyze(text, 'cleanup', 'cpp').model;
  assert.equal(second.params.length, 0);
});

test('parses template functions and pointer parameters', () => {
  const text = 'template <typename T>\nstd::vector<T> collect(const T &item, int (*cb)(int)) {\n}\n';
  const { model } = mustAnalyze(text, 'collect', 'cpp');
  assert.equal(model.returnType.text, 'std::vector<T>');
  assert.equal(model.params.length, 2);
  assert.equal(model.params[0].name, 'item');
  // Nested declarators are now parsed structurally: the name `cb` is no longer
  // swallowed by the parameter type.
  assert.equal(model.params[1].name, 'cb');
  assert.equal(model.params[1].type, 'int (*)(int)');
  assert.equal(model.params[1].typeSynthetic, true, 'the fp type is not a flat range');
  assert.equal(model.params[1].typeNode.kind, 'pointer');
  assert.equal(model.params[1].typeNode.to.kind, 'function');
});

test('parses the function-pointer-returning declaration from nested-declarator fixture', () => {
  const text = readFixture('fn-pointer-return.c');
  const { model } = mustAnalyze(text, 'int (*Function_shift', 'c');

  assert.equal(model.name, 'Function_shift');
  assert.equal(model.returnType.text, 'int (*)(int, int)');
  assert.equal(model.returnType.synthetic, true);
  assert.equal(model.structureOnly, false);
  assert.equal(
    model.signatureText,
    'int (*Function_shift(int (*srcF)(int,int), int shift))(int,int)',
  );

  assert.equal(model.params.length, 2);
  assert.equal(model.params[0].name, 'srcF');
  assert.equal(model.params[0].type, 'int (*)(int, int)');
  assert.equal(model.params[0].typeSynthetic, true);
  assert.equal(model.params[1].name, 'shift');
  assert.equal(model.params[1].type, 'int');
  assert.equal(model.params[1].typeSynthetic, false);

  // The structured type keeps the pointer → function nesting instead of a string.
  assert.equal(model.structured.returns.kind, 'pointer');
  assert.equal(model.structured.returns.to.kind, 'function');
  assert.equal(model.structured.returns.to.params.length, 2);
  assert.equal(model.structured.params[0].kind, 'pointer');
  assert.equal(model.structured.params[0].to.kind, 'function');
  assert.equal(model.structured.params[1].kind, 'base');

  // The call site resolves back to the same declaration.
  const call = analyzeAt(text, text.indexOf('Function_shift(functionTable'), 'c');
  assert.equal(call.ok, true, call.message);
  assert.equal(call.fromCallSite, true);
  assert.equal(call.model.name, 'Function_shift');
  assert.equal(findCallSites(text, call.mask, call.info, call.model, call.declarations).length, 1);
});

test('parses signal() and unnamed function-pointer parameters', () => {
  const named = mustAnalyze(
    'void (*signal(int signo, void (*handler)(int)))(int);\n',
    'signal',
    'c',
  ).model;
  assert.equal(named.returnType.text, 'void (*)(int)');
  assert.equal(named.structureOnly, false);
  assert.equal(named.params.length, 2);
  assert.equal(named.params[0].name, 'signo');
  assert.equal(named.params[1].name, 'handler');
  assert.equal(named.params[1].type, 'void (*)(int)');

  const unnamed = mustAnalyze(
    'void (*signal(int, void (*)(int)))(int);\n',
    'signal',
    'c',
  ).model;
  assert.deepEqual(
    unnamed.params.map((param) => [param.name, param.type, param.typeSynthetic]),
    [
      ['', 'int', false],
      ['', 'void (*)(int)', true],
    ],
  );

  const hierarchy = buildHierarchy(unnamed);
  assert.equal(hierarchy.available, true);
  assert.equal(hierarchy.nestedCount, 2);
  assert.equal(hierarchy.root.children[0].shape, 'fn-pointer');
  assert.equal(hierarchy.root.children[0].children.length, 1);
});

test('parses function-pointer arrays and pointer-to-array returns', () => {
  const array = mustAnalyze(
    'void register_cb(int (*callbacks[3])(const char *, int), int count);\n',
    'register_cb',
    'c',
  ).model;
  assert.equal(array.returnType.text, 'void');
  assert.equal(array.params[0].name, 'callbacks');
  assert.equal(array.params[0].type, 'int (*[3])(const char *, int)');
  assert.equal(array.params[0].typeSynthetic, true);
  assert.equal(array.params[1].name, 'count');

  const arrayTree = buildHierarchy(array);
  const callbacksRow = arrayTree.root.children[1].children[0];
  assert.equal(callbacksRow.shape, 'fn-array');
  assert.equal(callbacksRow.typeText, 'int (*[3])(const char *, int)');
  assert.deepEqual(
    callbacksRow.children.map((row) => row.typeText),
    ['const char *', 'int'],
  );

  const factory = mustAnalyze('int (*(*factory(void))[4])(int);\n', 'factory', 'c').model;
  assert.equal(factory.name, 'factory');
  assert.equal(factory.returnType.text, 'int (*(*)[4])(int)');
  assert.equal(factory.returnType.synthetic, true);
  assert.equal(factory.params.length, 0);
  assert.equal(factory.signatureText, 'int (*(*factory(void))[4])(int)');

  const factoryTree = buildHierarchy(factory);
  assert.equal(factoryTree.root.children[0].shape, 'fn-array');
  assert.equal(factoryTree.root.children[0].children.length, 1);
  assert.equal(factoryTree.root.children[0].children[0].typeText, 'int');
});

test('builds the requested hierarchy tree for Function_shift', () => {
  const text = readFixture('fn-pointer-return.c');
  const { model } = mustAnalyze(text, 'int (*Function_shift', 'c');
  const hierarchy = buildHierarchy(model);

  assert.equal(hierarchy.available, true);
  assert.equal(hierarchy.nestedCount, 2);
  assert.equal(hierarchy.root.kind, 'root');
  assert.equal(hierarchy.root.name, 'Function_shift');

  const [returnRow, paramsGroup] = hierarchy.root.children;
  assert.equal(returnRow.kind, 'return');
  assert.equal(returnRow.shape, 'fn-pointer');
  assert.equal(returnRow.typeText, 'int (*)(int, int)');
  assert.deepEqual(
    returnRow.children.map((row) => [row.kind, row.labelMode, row.typeText]),
    [
      ['param', 'index', 'int'],
      ['param', 'index', 'int'],
    ],
  );

  assert.equal(paramsGroup.kind, 'params');
  assert.deepEqual(
    paramsGroup.children.map((row) => [row.name, row.typeText, row.shape, row.children.length]),
    [
      ['srcF', 'int (*)(int, int)', 'fn-pointer', 2],
      ['shift', 'int', 'type', 0],
    ],
  );
  assert.deepEqual(
    paramsGroup.children[0].children.map((row) => row.typeText),
    ['int', 'int'],
  );

  // Flat declarations have nothing extra to show.
  const flat = mustAnalyze('int add(int a, int b);\n', 'add', 'c').model;
  assert.equal(buildHierarchy(flat).available, false);
  assert.equal(buildHierarchy({ ...model, style: 'ts' }).available, false);
});

test('explains unsupported declarators instead of failing silently', () => {
  const member = analyze('struct Foo {};\nint (Foo::*member)(int);\n', 'Foo::*member', 'cpp');
  assert.equal(member.ok, false);
  assert.equal(member.code, 'unsupported-declarator');
  assert.match(member.message, /成员指针|member pointer/i);

  const fpVar = analyze('int (*callback)(int);\n', '(*callback)', 'c');
  assert.equal(fpVar.ok, false);
  assert.equal(fpVar.code, 'unsupported-declarator');
  assert.match(fpVar.message, /函数指针变量|function-pointer variable/i);

  const decltypeType = analyze('decltype(other) (*make())(int);\n', 'make', 'cpp');
  assert.equal(decltypeType.ok, false);
  assert.equal(decltypeType.code, 'unsupported-declarator');
  assert.match(decltypeType.message, /decltype/);
});

test('complex declarations stay editable per field in the planner', () => {
  const text = readFixture('fn-pointer-return.c');

  const identity = planFor(text, 'int (*Function_shift', 'c', (model) => edited(model));
  assert.equal(identity.plan.ok, true, JSON.stringify(identity.plan.errors));
  assert.equal(identity.plan.stats.changed, false);

  const rename = planFor(text, 'int (*Function_shift', 'c', (model) =>
    edited(model, { name: 'UseShift' }),
  );
  assert.equal(rename.plan.ok, true, JSON.stringify(rename.plan.errors));
  const renamedText = applyEdits(text, rename.plan.edits);
  assert.match(
    renamedText,
    /int \(\*UseShift\(int \(\*srcF\)\(int,int\), int shift\)\)\(int,int\)/,
  );
  assert.match(renamedText, /UseShift\(functionTable\[i\]\.func, shift\)/);

  const readonlyReturn = planFor(text, 'int (*Function_shift', 'c', (model) =>
    edited(model, { returnType: 'long' }),
  ).plan;
  assert.equal(readonlyReturn.ok, false);
  assert.match(readonlyReturn.errors[0].message, /返回类型|return type|只读|read-only/i);
  assert.equal(readonlyReturn.edits.length, 0);

  const retype = planFor(
    'int convert(int (*cb)(int), int value);\n',
    'convert',
    'c',
    (model) => edited(model, { types: { 0: 'long' } }),
  ).plan;
  assert.equal(retype.ok, false);
  assert.match(retype.errors[0].message, /嵌套声明符|nested declarator/i);

  const preview = previewSignature(identity.analysis.model, {
    name: identity.analysis.model.name,
    returnType: identity.analysis.model.returnType.text,
    params: identity.analysis.model.params.map((param, index) => ({
      id: index,
      name: param.name,
      type: param.type,
    })),
  });
  assert.equal(
    preview,
    'int (*Function_shift(int (*srcF)(int, int), int shift))(int, int)',
  );
});

test('renames and reorders parameters of a function-pointer-returning declaration', () => {
  const text = readFixture('fn-pointer-return.c');
  const { plan } = planFor(text, 'int (*Function_shift', 'c', (model) =>
    edited(model, { names: { 0: 'source', 1: 'offset' }, order: [1, 0] }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const rendered = applyEdits(text, plan.edits);
  assert.match(
    rendered,
    /int \(\*Function_shift\(int offset, int \(\*source\)\(int,int\)\)\)\(int,int\)/,
  );
  assert.match(rendered, /functionTable\[i\]\.func == source/);
  assert.match(rendered, /\(offset \+ srcFIndex\)/);
  assert.match(rendered, /Function_shift\(shift, functionTable\[i\]\.func\)/);
  const preview = plan.previews.find((row) => row.status === 'reordered');
  assert.ok(preview);
  assert.equal(preview.after, 'Function_shift(shift, functionTable[i].func)');
});

test('renames a typedef-aliased parameter without touching the alias type', () => {
  const text = readFixture('typedef-fn-pointer.c');
  const { plan } = planFor(text, 'Function_Pointer Function_shift', 'c', (model) =>
    edited(model, { names: { 0: 'offset', 1: 'fn' } }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const rendered = applyEdits(text, plan.edits);
  assert.match(
    rendered,
    /Function_Pointer Function_shift\(int offset, Function_Pointer fn\)/,
  );
  assert.match(rendered, /functionTable\[i\]\.func == fn/);
  assert.match(rendered, /\(offset \+ srcFIndex\)/);
});

test('reorders typedef-aliased parameters in the declaration and calls', () => {
  const text = readFixture('typedef-fn-pointer.c');
  const { plan } = planFor(text, 'Function_Pointer Function_shift', 'c', (model) =>
    edited(model, { order: [1, 0] }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const rendered = applyEdits(text, plan.edits);
  assert.match(
    rendered,
    /Function_Pointer Function_shift\(Function_Pointer srcF, int shift\)/,
  );
  assert.match(rendered, /Function_shift\(functionTable\[i\]\.func, shift\)/);
});

test('describeEditable reports per-field safety from original token spans', () => {
  const nestedText = readFixture('fn-pointer-return.c');
  const nested = mustAnalyze(nestedText, 'int (*Function_shift', 'c');
  const nestedEditable = describeEditable(nested.model, nestedText, nested.mask);
  assert.equal(nestedEditable.name, true);
  assert.deepEqual(nestedEditable.paramNames, [true, true]);
  assert.deepEqual(nestedEditable.paramTypes, [false, true]);
  assert.equal(nestedEditable.reorder, true);
  assert.equal(nestedEditable.returnType, false);
  assert.equal(nestedEditable.structureOnly, false);

  const aliasText = readFixture('typedef-fn-pointer.c');
  const alias = mustAnalyze(aliasText, 'Function_Pointer Function_shift', 'c');
  const aliasEditable = describeEditable(alias.model, aliasText, alias.mask);
  assert.equal(aliasEditable.name, true);
  assert.deepEqual(aliasEditable.paramNames, [true, true]);
  assert.deepEqual(aliasEditable.paramTypes, [true, true]);
  assert.equal(aliasEditable.reorder, true);
  assert.equal(aliasEditable.returnType, true);
  assert.equal(aliasEditable.structureOnly, false);

  const plainText = 'int combine(int a, int b) { return a + b; }\n';
  const plain = mustAnalyze(plainText, 'combine', 'c');
  assert.deepEqual(describeEditable(plain.model, plainText, plain.mask), {
    name: true,
    paramNames: [true, true],
    paramTypes: [true, true],
    deletable: [true, true],
    reorder: true,
    returnType: true,
    structureOnly: false,
  });

  // A name token that no longer matches the text makes the panel read-only.
  const broken = { ...plain.model, nameStart: 0, nameEnd: 1 };
  const brokenEditable = describeEditable(broken, plainText, plain.mask);
  assert.equal(brokenEditable.name, false);
  assert.equal(brokenEditable.structureOnly, true);
});

test('unmappable fields produce readable errors instead of speculative edits', () => {
  const text = 'int combine(int a, int b) { return a + b; }\n';
  const analysis = mustAnalyze(text, 'combine', 'c');

  const brokenName = { ...analysis.model, nameStart: 0, nameEnd: 1 };
  const namePlan = buildPlan({
    text,
    mask: analysis.mask,
    info: analysis.info,
    model: brokenName,
    edited: edited(analysis.model, { name: 'add' }),
    sites: [],
  });
  assert.equal(namePlan.ok, false);
  assert.match(namePlan.errors[0].message, /映射回源码|mapped back/i);
  assert.equal(namePlan.edits.length, 0);

  const brokenParam = {
    ...analysis.model,
    params: [
      { ...analysis.model.params[0], nameStart: 0, nameEnd: 1 },
      analysis.model.params[1],
    ],
  };
  const paramEditable = describeEditable(brokenParam, text, analysis.mask);
  assert.equal(paramEditable.name, true);
  assert.equal(paramEditable.structureOnly, false);
  assert.equal(paramEditable.paramNames[0], false);

  const paramPlan = buildPlan({
    text,
    mask: analysis.mask,
    info: analysis.info,
    model: brokenParam,
    edited: edited(analysis.model, { names: { 0: 'left' } }),
    sites: [],
  });
  assert.equal(paramPlan.ok, false);
  assert.match(paramPlan.errors[0].message, /参数 a|parameter a/i);
  assert.equal(paramPlan.edits.length, 0);
});

test('declaration reordering fails loudly when the list cannot be rebuilt', () => {
  const text = 'int combine(int a, int b) { return a + b; }\n';
  const analysis = mustAnalyze(text, 'combine', 'c');

  for (const model of [
    { ...analysis.model, paramListOpen: -1, paramListClose: -1 },
    { ...analysis.model, paramListClose: analysis.model.paramListOpen + 1 },
  ]) {
    const plan = buildPlan({
      text,
      mask: analysis.mask,
      info: analysis.info,
      model,
      edited: edited(analysis.model, { order: [1, 0] }),
      sites: [],
    });
    assert.equal(plan.ok, false);
    assert.match(plan.errors[0].message, /参数列表|parameter list/i);
    assert.equal(plan.edits.length, 0);
  }
});

test('verifyRendered checks the requested signature with a freshly parsed context', () => {
  const text = 'int combine(int a, int b) { return a + b; }\n';
  const analysis = mustAnalyze(text, 'combine', 'c');
  const identity = edited(analysis.model);
  const base = {
    originalText: text,
    model: analysis.model,
    info: analysis.info,
    langId: 'c',
  };

  // Offset adjustment: the return type edit sits before the function name.
  const shifted = 'long subtract(int a, int b) { return a + b; }\n';
  const shiftedEdits = [
    { start: 0, end: 3, newText: 'long' },
    { start: 4, end: 11, newText: 'subtract' },
  ];
  assert.deepEqual(
    verifyRendered({
      ...base,
      newText: shifted,
      edits: shiftedEdits,
      edited: edited(analysis.model, { name: 'subtract', returnType: 'long' }),
    }),
    { ok: true },
  );

  // An edit crossing the name token must be rejected outright.
  assert.deepEqual(
    verifyRendered({
      ...base,
      newText: text,
      edits: [{ start: 3, end: 5, newText: 'X' }],
      edited: identity,
    }),
    { ok: false, reason: 'overlap' },
  );

  // Missing or inconsistent language context never verifies silently.
  assert.deepEqual(
    verifyRendered({ ...base, newText: text, edits: [{ start: 0, end: 0, newText: '' }], edited: identity, langId: undefined }),
    { ok: false, reason: 'context' },
  );
  assert.deepEqual(
    verifyRendered({ ...base, newText: text, edits: [{ start: 0, end: 0, newText: '' }], edited: identity, langId: 'cpp' }),
    { ok: false, reason: 'context' },
  );

  // Unparseable rendered text is rejected as a parse failure.
  assert.deepEqual(
    verifyRendered({
      ...base,
      newText: 'garbage',
      edits: [{ start: text.length, end: text.length, newText: '' }],
      edited: identity,
    }),
    { ok: false, reason: 'parse' },
  );

  // The re-parsed name must be exactly the requested one.
  assert.deepEqual(
    verifyRendered({
      ...base,
      newText: text,
      edits: [{ start: 0, end: 0, newText: ' ' }],
      edited: edited(analysis.model, { name: 'add' }),
    }),
    { ok: false, reason: 'name' },
  );

  // A longer rendered text verifies, which requires a mask sized for newText.
  const renamePlan = planFor(text, 'combine', 'c', (model) =>
    edited(model, { name: 'combineEverything' }),
  ).plan;
  assert.equal(renamePlan.ok, true, JSON.stringify(renamePlan.errors));
  const fresh = analyzeAt(renamePlan.newText, 4, 'c');
  assert.equal(fresh.ok, true);
  assert.equal(fresh.mask.length, renamePlan.newText.length);
  assert.deepEqual(
    verifyRendered({
      ...base,
      newText: renamePlan.newText,
      edits: renamePlan.edits,
      edited: edited(analysis.model, { name: 'combineEverything' }),
    }),
    { ok: true },
  );

  // TypeScript keeps the legacy parser behaviour and skips this check.
  const tsText = 'function greet(name: string): string {\n  return name;\n}\n';
  const ts = mustAnalyze(tsText, 'greet', 'typescript');
  assert.deepEqual(
    verifyRendered({
      originalText: tsText,
      newText: `${tsText}// later\n`,
      edits: [{ start: tsText.length, end: tsText.length, newText: '// later\n' }],
      model: ts.model,
      edited: edited(ts.model),
      info: ts.info,
      langId: 'typescript',
    }),
    { ok: true, skipped: true },
  );
});

test('verifyRendered rejects swapped names when nested declarators did not move', () => {
  const text = 'void drive(int (*stage)(int, int), int flags) { (void)stage; (void)flags; }\n';
  const analysis = mustAnalyze(text, 'drive', 'c');
  const open = analysis.model.paramListOpen;
  const close = analysis.model.paramListClose;
  const badParams = 'int (*flags)(int, int), int stage';
  const badText = `${text.slice(0, open + 1)}${badParams}${text.slice(close)}`;

  const verdict = verifyRendered({
    originalText: text,
    newText: badText,
    edits: [{ start: open + 1, end: close, newText: badParams }],
    model: analysis.model,
    edited: edited(analysis.model, { order: [1, 0] }),
    info: analysis.info,
    langId: 'c',
    mask: analysis.mask,
    paramReordered: true,
  });
  assert.deepEqual(verdict, { ok: false, reason: 'structure' });
});

test('verifyRendered rejects parameter comments lost during a reorder', () => {
  const text = 'void drive(int a /* keep */, int b) { (void)a; (void)b; }\n';
  const analysis = mustAnalyze(text, 'drive', 'c');
  const open = analysis.model.paramListOpen;
  const close = analysis.model.paramListClose;
  const editedPayload = edited(analysis.model, { order: [1, 0] });
  const verify = (params) =>
    verifyRendered({
      originalText: text,
      newText: `${text.slice(0, open + 1)}${params}${text.slice(close)}`,
      edits: [{ start: open + 1, end: close, newText: params }],
      model: analysis.model,
      edited: editedPayload,
      info: analysis.info,
      langId: 'c',
      mask: analysis.mask,
      paramReordered: true,
    });

  assert.deepEqual(verify('int b, int a'), { ok: false, reason: 'comments' });
  assert.deepEqual(verify('int b, int a /* keep */'), { ok: true });
});

test('reordering keeps boundary comments attached to their parameter', () => {
  const lineText = 'int draw(int a, // alpha\n         int b);\n';
  const linePlan = planFor(lineText, 'draw', 'c', (model) => edited(model, { order: [1, 0] }));
  assert.equal(linePlan.plan.ok, true, JSON.stringify(linePlan.plan.errors));
  const lineRendered = applyEdits(lineText, linePlan.plan.edits);
  assert.equal(
    lineRendered,
    'int draw(int b, int a // alpha\n         );\n',
  );

  const blockText = 'int draw(int a /* alpha */, int b);\n';
  const blockPlan = planFor(blockText, 'draw', 'c', (model) => edited(model, { order: [1, 0] }));
  assert.equal(blockPlan.plan.ok, true, JSON.stringify(blockPlan.plan.errors));
  assert.equal(
    applyEdits(blockText, blockPlan.plan.edits),
    'int draw(int b, int a /* alpha */);\n',
  );

  const leadingText = 'int draw(\n  /* alpha */ int a,\n  int b);\n';
  const leadingPlan = planFor(leadingText, 'draw', 'c', (model) =>
    edited(model, { order: [1, 0] }),
  );
  assert.equal(leadingPlan.plan.ok, true, JSON.stringify(leadingPlan.plan.errors));
  assert.equal(
    applyEdits(leadingText, leadingPlan.plan.edits),
    'int draw(\n  int b,\n  /* alpha */ int a);\n',
  );
});

test('a same-line leading comment follows the parameter it introduces', () => {
  const text = 'int draw(int a, /* ? */ int b);\n';
  const { plan } = planFor(text, 'draw', 'c', (model) => edited(model, { order: [1, 0] }));
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(applyEdits(text, plan.edits), 'int draw(/* ? */ int b, int a);\n');
});

test('call-site comments follow their argument through a reorder', () => {
  const text = 'void draw(int a, int b);\nvoid run(int x, int y) {\n  draw(x, /* y */ y);\n}\n';
  const { plan } = planFor(text, 'void draw', 'c', (model) => edited(model, { order: [1, 0] }));
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const rendered = applyEdits(text, plan.edits);
  assert.match(rendered, /void draw\(int b, int a\);/);
  assert.match(rendered, /draw\(\/\* y \*\/ y, x\);/);
  assert.equal(plan.previews.length, 1);
  assert.equal(plan.previews[0].status, 'reordered');
  assert.equal(plan.previews[0].code, 'reorder');
  assert.equal(plan.previews[0].after, 'draw(/* y */ y, x)');
});

test('reorders a mixed nested-declarator parameter list atomically', () => {
  const text = [
    'typedef void (*StageCallback)(int);',
    'static void drive(int (*stage)(StageCallback, int), int flags) {',
    '  (void)stage; (void)flags;',
    '}',
    'int main(void) { drive(primary_stage, 7); return 0; }',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'static void drive', 'c', (model) =>
    edited(model, { order: [1, 0] }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(
    plan.newText,
    [
      'typedef void (*StageCallback)(int);',
      'static void drive(int flags, int (*stage)(StageCallback, int)) {',
      '  (void)stage; (void)flags;',
      '}',
      'int main(void) { drive(7, primary_stage); return 0; }',
      '',
    ].join('\n'),
  );
  const reparsed = analyzeAt(plan.newText, offsetOf(plan.newText, 'static void drive'), 'c');
  assert.equal(reparsed.ok, true, reparsed.message);
});

test('moves nested function-pointer parameters and comments as one block', () => {
  const text = [
    'typedef void (*StageCallback)(int);',
    'int (*make_runner(',
    '    int (*stage)(StageCallback, int), // stage',
    '    int flags /* bits */',
    '))(StageCallback, int) {',
    '    return stage;',
    '}',
    'int main(void) {',
    '    int (*r)(StageCallback, int) = make_runner(primary_stage, 2);',
    '    return r(0);',
    '}',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'int (*make_runner', 'c', (model) =>
    edited(model, { order: [1, 0] }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.match(
    plan.newText,
    /int \(\*make_runner\(\n {4}int flags \/\* bits \*\/,\n {4}int \(\*stage\)\(StageCallback, int\) \/\/ stage\n\)\)\(StageCallback, int\)/,
  );
  assert.match(plan.newText, /make_runner\(2, primary_stage\)/);
});

test('supports multiple comments and line comments without swallowing code', () => {
  const multiLine = 'void drive(\n  /* a */ // note\n  int a,\n  int b\n);\n';
  const multiLinePlan = planFor(multiLine, 'void drive', 'c', (model) =>
    edited(model, { order: [1, 0] }),
  );
  assert.equal(multiLinePlan.plan.ok, true, JSON.stringify(multiLinePlan.plan.errors));
  assert.equal(
    applyEdits(multiLine, multiLinePlan.plan.edits),
    'void drive(\n  int b,\n  /* a */ // note\n  int a\n);\n',
  );

  const blocks = 'void drive(int a /* x */ /* y */, int b);\n';
  const blocksPlan = planFor(blocks, 'void drive', 'c', (model) =>
    edited(model, { order: [1, 0] }),
  );
  assert.equal(blocksPlan.plan.ok, true, JSON.stringify(blocksPlan.plan.errors));
  assert.equal(
    applyEdits(blocks, blocksPlan.plan.edits),
    'void drive(int b, int a /* x */ /* y */);\n',
  );

  const trailingLine = 'void drive(int a // tail\n, int b);\n';
  const trailingPlan = planFor(trailingLine, 'void drive', 'c', (model) =>
    edited(model, { order: [1, 0] }),
  );
  assert.equal(trailingPlan.plan.ok, true, JSON.stringify(trailingPlan.plan.errors));
  assert.equal(
    applyEdits(trailingLine, trailingPlan.plan.edits),
    'void drive(int b, int a // tail\n);\n',
  );

  const leadingLines = 'void drive(int a,\n  // one\n  // two\n  int b);\n';
  const leadingPlan = planFor(leadingLines, 'void drive', 'c', (model) =>
    edited(model, { order: [1, 0] }),
  );
  assert.equal(leadingPlan.plan.ok, true, JSON.stringify(leadingPlan.plan.errors));
  assert.equal(
    applyEdits(leadingLines, leadingPlan.plan.edits),
    'void drive(\n  // one\n  // two\n  int b,\n  int a);\n',
  );
});

test('comments containing separators stay with the nested declarator', () => {
  const inner = 'void drive(int (*stage /*, ) */)(int, int), int flags);\n';
  const innerPlan = planFor(inner, 'void drive', 'c', (model) =>
    edited(model, { order: [1, 0] }),
  );
  assert.equal(innerPlan.plan.ok, true, JSON.stringify(innerPlan.plan.errors));
  assert.equal(
    applyEdits(inner, innerPlan.plan.edits),
    'void drive(int flags, int (*stage /*, ) */)(int, int));\n',
  );

  const trailing = 'void drive(int (*stage)(int, int) /* ,) */, int flags);\n';
  const trailingPlan = planFor(trailing, 'void drive', 'c', (model) =>
    edited(model, { order: [1, 0] }),
  );
  assert.equal(trailingPlan.plan.ok, true, JSON.stringify(trailingPlan.plan.errors));
  assert.equal(
    applyEdits(trailing, trailingPlan.plan.edits),
    'void drive(int flags, int (*stage)(int, int) /* ,) */);\n',
  );
});

test('multi-line call arguments keep their comments when reordered', () => {
  const text = [
    'void draw(int a, int b);',
    'void run() {',
    '  draw(',
    '    x, // x',
    '    y /* y */',
    '  );',
    '}',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'void draw', 'c', (model) => edited(model, { order: [1, 0] }));
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(
    applyEdits(text, plan.edits),
    [
      'void draw(int b, int a);',
      'void run() {',
      '  draw(',
      '    y /* y */,',
      '    x // x',
      '  );',
      '}',
      '',
    ].join('\n'),
  );
});

test('ordinary parameter type changes still pass re-render validation', () => {
  const { plan } = planFor('int convert(int value) { return value; }\n', 'convert', 'c', (model) =>
    edited(model, { types: { 0: 'long' } }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.match(plan.newText, /int convert\(long value\)/);
});

test('same-file typedef aliases stay flat without a typedef table', () => {
  const text = readFixture('typedef-fn-pointer.c');
  const { model } = mustAnalyze(text, 'Function_Pointer Function_shift', 'c');
  assert.equal(model.returnType.text, 'Function_Pointer');

  const hierarchy = buildHierarchy(model);
  assert.equal(hierarchy.available, false);
  assert.equal(hierarchy.reason, 'flat');
});

test('expands a single-level function-pointer typedef in the hierarchy', () => {
  const text = readFixture('typedef-fn-pointer.c');
  const { model, typedefs } = mustAnalyze(text, 'Function_Pointer Function_shift', 'c');
  const hierarchy = buildHierarchy(model, { typedefs });

  assert.equal(hierarchy.available, true);
  assert.equal(hierarchy.nestedCount, 2);

  const [returnRow, paramsGroup] = hierarchy.root.children;
  assert.equal(returnRow.shape, 'fn-pointer');
  assert.equal(returnRow.typeText, 'Function_Pointer');
  assert.equal(returnRow.aliasName, 'Function_Pointer');
  assert.equal(returnRow.expandedTypeText, 'int (*)(int, int)');
  assert.deepEqual(returnRow.children.map((row) => row.typeText), ['int', 'int']);

  assert.equal(paramsGroup.children[0].name, 'shift');
  assert.equal(paramsGroup.children[0].aliasName, undefined);
  assert.equal(paramsGroup.children[1].name, 'srcF');
  assert.equal(paramsGroup.children[1].aliasName, 'Function_Pointer');
  assert.equal(paramsGroup.children[1].expandedTypeText, 'int (*)(int, int)');
});

test('expands multi-level typedef chains in the hierarchy', () => {
  const text = readFixture('typedef-multilevel.c');
  const { model, typedefs } = mustAnalyze(text, 'ShiftOp make_shift', 'c');
  const hierarchy = buildHierarchy(model, { typedefs });

  assert.equal(hierarchy.available, true);
  assert.equal(hierarchy.nestedCount, 4);

  const [returnRow, paramsGroup] = hierarchy.root.children;
  assert.equal(returnRow.aliasName, 'ShiftOp');
  assert.ok(returnRow.typedefChain.includes('ShiftOp'));
  assert.ok(returnRow.typedefChain.includes('BinaryOp'));
  assert.match(returnRow.expandedTypeText, /int \(\*/);
  assert.match(returnRow.expandedTypeText, /int \(\*\)\(int, int\)/);

  assert.equal(paramsGroup.children[0].name, 'base');
  assert.equal(paramsGroup.children[0].aliasName, 'BinaryOp');
  assert.equal(paramsGroup.children[0].expandedTypeText, 'int (*)(int, int)');
});

test('expands function-pointer array typedefs and keeps size expressions', () => {
  const text = readFixture('typedef-array.c');
  const { model, typedefs } = mustAnalyze(text, 'void register_all', 'c');
  const hierarchy = buildHierarchy(model, { typedefs });

  assert.equal(hierarchy.available, true);
  assert.equal(hierarchy.nestedCount, 1);
  const table = hierarchy.root.children[1].children[0];
  assert.equal(table.name, 'table');
  assert.equal(table.aliasName, 'Handlers');
  assert.match(table.expandedTypeText, /\[1 << 2\]/);
});

test('marks recursive typedef aliases instead of recursing forever', () => {
  const text = readFixture('typedef-cycle.c');
  const { model, typedefs } = mustAnalyze(text, 'A pick', 'c');
  assert.equal(typedefs.size, 2);

  const hierarchy = buildHierarchy(model, { typedefs });
  assert.equal(hierarchy.available, true);
  assert.equal(hierarchy.root.children[0].cycle, true);
});

test('truncates typedef expansion at the depth limit', () => {
  const chainSource = (count) => {
    const lines = ['typedef int (*T0)(int);'];
    for (let index = 1; index < count; index += 1) {
      lines.push(`typedef T${index - 1} T${index};`);
    }
    lines.push(`T${count - 1} use_chain(int value) { return 0; }`);
    return `${lines.join('\n')}\n`;
  };

  const twelve = chainSource(12);
  const twelveAnalysis = mustAnalyze(twelve, `T11 use_chain`, 'c');
  const twelveTree = buildHierarchy(twelveAnalysis.model, {
    typedefs: twelveAnalysis.typedefs,
  });
  assert.equal(twelveTree.available, true);
  assert.equal(twelveTree.root.children[0].truncated, undefined);
  assert.equal(twelveTree.root.children[0].expandedTypeText, 'int (*)(int)');

  const thirteen = chainSource(13);
  const thirteenAnalysis = mustAnalyze(thirteen, `T12 use_chain`, 'c');
  const thirteenTree = buildHierarchy(thirteenAnalysis.model, {
    typedefs: thirteenAnalysis.typedefs,
  });
  assert.equal(thirteenTree.available, true);
  assert.equal(thirteenTree.root.children[0].truncated, true);
});

test('typedef expansion never mutates the model or source text', () => {
  const text = readFixture('typedef-fn-pointer.c');
  const analysis = mustAnalyze(text, 'Function_Pointer Function_shift', 'c');
  const before = JSON.stringify(analysis.model);
  buildHierarchy(analysis.model, { typedefs: analysis.typedefs });
  assert.equal(JSON.stringify(analysis.model), before);
  assert.equal(text, readFixture('typedef-fn-pointer.c'));
});

test('external aliases without a same-file typedef remain flat', () => {
  const text = 'int run(Callback cb) { return 0; }\n';
  const analysis = mustAnalyze(text, 'run', 'c');
  assert.equal(analysis.typedefs.size, 0);
  const hierarchy = buildHierarchy(analysis.model, { typedefs: analysis.typedefs });
  assert.equal(hierarchy.available, false);
  assert.equal(hierarchy.reason, 'flat');
});

test('does not treat call statements as declarations', () => {
  const text = 'void run() {\n  helper(1, 2);\n  obj.method(3);\n}\nvoid helper(int a, int b) {}\n';
  const analysis = analyzeAt(text, offsetOf(text, 'helper(1'), 'cpp');
  assert.equal(analysis.ok, true);
  assert.equal(analysis.fromCallSite, true);
  assert.equal(analysis.model.name, 'helper');
  assert.equal(analysis.model.params.length, 2);

  // Member calls are calls, not declarations of `method`.
  const member = analyzeAt(text, offsetOf(text, 'method(3)'), 'cpp');
  assert.equal(member.ok, false);
  assert.equal(member.code, 'not-a-function');
  assert.equal(findDeclarations(text, analysis.mask || classifyCode(text, 'cpp'), langInfo('cpp'), 'method').length, 0);
});

test('banner comments are not parsed as types or as extra declarations', () => {
  const text = readFixture('commented-prototype.c');
  const info = langInfo('c');
  const mask = classifyCode(text, info.family);
  const declarations = findDeclarations(text, mask, info, 'render_pipeline');

  assert.equal(declarations.length, 2);
  for (const model of declarations) {
    assert.equal(model.returnType.text, 'void');
    assert.deepEqual(model.params.map((param) => param.name), ['stage', 'handler', 'flags']);
    assert.equal(
      text.slice(model.params[0].declaratorStart, model.params[0].declaratorEnd),
      'int (*stage)(StageCallback, int)',
    );
  }

  const prototype = declarations.find((model) => model.kind === 'declaration');
  assert.ok(
    prototype.headStart <= text.indexOf('void render_pipeline'),
    'the declaration head starts before the function, never inside a previous body',
  );
  assert.ok(
    prototype.headStart > text.indexOf('typedef StageCallback (*PipelineHandler)'),
    'the declaration head does not absorb the previous typedef',
  );

  const analysis = analyzeAt(text, prototype.nameStart, 'c');
  assert.equal(analysis.ok, true, analysis.message);
  const sites = findCallSites(text, analysis.mask, analysis.info, analysis.model, analysis.declarations);
  assert.equal(sites.length, 1, 'only the real call is a call site');
  assert.match(sites[0].callText, /^render_pipeline\(NULL, NULL, 1\)$/);
});

test('a function-pointer returning declaration gets a clean signature and editable fields', () => {
  const text = readFixture('commented-prototype.c');
  const info = langInfo('c');
  const mask = classifyCode(text, info.family);
  const [model] = findDeclarations(text, mask, info, 'init_system');

  assert.equal(model.returnType.text, 'int (*)(int)');
  assert.equal(model.signatureText, 'int (*init_system(int (*cb)(int), int flag))(int)');

  const analysis = analyzeAt(text, model.nameStart, 'c');
  const editable = describeEditable(analysis.model, text, analysis.mask);
  assert.deepEqual(editable, {
    name: true,
    paramNames: [true, true],
    paramTypes: [false, true],
    deletable: [true, true],
    reorder: true,
    returnType: false,
    structureOnly: false,
  });
});

test('reordering a commented prototype follows the call site', () => {
  const text = readFixture('commented-prototype.c');
  const { plan } = planFor(text, 'void render_pipeline', 'c', (model) =>
    edited(model, { order: [2, 0, 1] }),
  );

  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.stats.reorderedCalls, 1);
  const rendered = applyEdits(text, plan.edits);
  assert.match(rendered, /render_pipeline\(1, NULL, NULL\)/);
});

/* ------------------------------------------------------------------ */
/* same-file declaration synchronization                               */
/* ------------------------------------------------------------------ */

test('prototype and definition synchronize parameter order with comments intact', () => {
  const text = readFixture('commented-prototype.c');
  const { plan } = planFor(text, 'void render_pipeline', 'c', (model) =>
    edited(model, { order: [2, 0, 1] }),
  );

  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.stats.syncedDeclarations, 1);
  const rendered = applyEdits(text, plan.edits);
  assert.ok(rendered.includes('int flags, // flags comment'), 'prototype keeps the moved flag comment');
  assert.ok(
    rendered.includes('/* input stage */ int (*stage)(StageCallback, int), // stage comment'),
    'stage keeps its leading and trailing comments',
  );
  assert.ok(
    rendered.includes('PipelineHandler handler /* handler comment */'),
    'the new last parameter keeps its comment without a trailing comma',
  );
  assert.ok(
    rendered.includes(
      [
        'void render_pipeline(',
        '    int flags,',
        '    int (*stage)(StageCallback, int),',
        '    PipelineHandler handler',
        ') {',
      ].join('\n'),
    ),
    'the definition is reordered in its own layout',
  );
  assert.match(rendered, /render_pipeline\(1, NULL, NULL\)/);
});

test('an explicit parameter rename propagates to linked signatures and body references only', () => {
  const text = [
    'int scale(int value, int factor);',
    'int main() {',
    '  return scale(1, 2);',
    '}',
    'int scale(int value, int factor) {',
    '  // value stays in comments',
    '  const char* tag = "value";',
    '  return obj.value + value * factor;',
    '}',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'int scale', 'cpp', (model) =>
    edited(model, { name: 'multiply', names: { 0: 'amount' } }),
  );

  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.stats.syncedDeclarations, 1);
  assert.equal(plan.stats.nameChanged, true);
  const rendered = applyEdits(text, plan.edits);
  assert.ok(rendered.includes('int multiply(int amount, int factor);'));
  assert.ok(rendered.includes('int multiply(int amount, int factor) {'));
  assert.ok(rendered.includes('// value stays in comments'), 'comments are never renamed');
  assert.ok(rendered.includes('const char* tag = "value";'), 'strings are never renamed');
  assert.ok(rendered.includes('return obj.value + amount * factor;'), 'only the standalone reference changes');
  assert.ok(rendered.includes('return multiply(1, 2);'));
});

test('divergent parameter names survive while types and order synchronize', () => {
  const text = [
    'int compute(int a, int b);',
    'int compute(int x, int y) {',
    '  return x - y;',
    '}',
    'int one() { return compute(1, 2); }',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'int compute', 'cpp', (model) =>
    edited(model, { order: [1, 0], types: { 1: 'long' } }),
  );

  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.stats.syncedDeclarations, 1);
  assert.equal(plan.stats.renamedParams, 0, 'no parameter was explicitly renamed');
  const rendered = applyEdits(text, plan.edits);
  assert.ok(rendered.includes('int compute(long b, int a);'));
  assert.ok(rendered.includes('int compute(long y, int x) {'));
  assert.ok(rendered.includes('return x - y;'), 'the body keeps its own parameter names');
  assert.ok(rendered.includes('return compute(2, 1);'));
});

test('an unnamed declaration receives the propagated parameter name in both directions', () => {
  const text = [
    'int compute(int);',
    'int compute(int value) {',
    '  return value;',
    '}',
    'int one() { return compute(1); }',
    '',
  ].join('\n');
  const expected = [
    'int compute(int amount);',
    'int compute(int amount) {',
    '  return amount;',
    '}',
    'int one() { return compute(1); }',
    '',
  ].join('\n');

  const definition = planAt(text, text.lastIndexOf('compute'), 'cpp', (model) =>
    edited(model, { names: { 0: 'amount' } }),
  );
  assert.equal(definition.plan.ok, true, JSON.stringify(definition.plan.errors));
  assert.equal(definition.plan.stats.syncedDeclarations, 1);
  assert.equal(applyEdits(text, definition.plan.edits), expected);

  const prototype = planAt(text, text.indexOf('compute'), 'cpp', (model) =>
    edited(model, { names: { 0: 'amount' } }),
  );
  assert.equal(prototype.plan.ok, true, JSON.stringify(prototype.plan.errors));
  assert.equal(prototype.plan.stats.syncedDeclarations, 1);
  assert.equal(applyEdits(text, prototype.plan.edits), expected);
});

test('a same-name declaration with a different signature stays untouched and warns', () => {
  const text = [
    'int compute(int x, int y) {',
    '  return x + y;',
    '}',
    'int compute(int a);',
    'int one() { return compute(1); }',
    'int two() { return compute(1, 2); }',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'int compute', 'cpp', (model) =>
    edited(model, { order: [1, 0] }),
  );

  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.stats.syncedDeclarations, 0);
  assert.ok(
    plan.warnings.some((warning) => /同名声明签名不同/.test(warning.message)),
    'the different-signature declaration is reported as unsynchronized',
  );
  const rendered = applyEdits(text, plan.edits);
  assert.ok(rendered.includes('int compute(int y, int x) {'));
  assert.ok(rendered.includes('int compute(int a);'), 'the overload-like declaration is untouched');
  assert.ok(rendered.includes('return compute(2, 1);'));
});

test('an added defaulted parameter is stripped from the linked declaration', () => {
  const text = [
    'int compute(int a);',
    'int compute(int x) {',
    '  return x;',
    '}',
    'int one() { return compute(1); }',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'int compute', 'cpp', (model) =>
    edited(model, { add: [{ name: 'scale', type: 'int', defaultValue: '2', callArg: '2' }] }),
  );

  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.stats.paramsAdded, 1);
  assert.equal(plan.stats.syncedDeclarations, 1);
  const rendered = applyEdits(text, plan.edits);
  assert.ok(rendered.includes('int compute(int a, int scale = 2);'));
  assert.ok(rendered.includes('int compute(int x, int scale) {'), 'the default is not repeated');
  assert.ok(rendered.includes('return compute(1, 2);'));
});

test('deleting a parameter synchronizes the linked declaration and keeps surviving comments', () => {
  const text = [
    'void render(',
    '  int flags, // keep flags',
    '  int mode // drop mode',
    ');',
    'void render(int f, int m) {',
    '  (void)f;',
    '}',
    'int main() {',
    '  render(1, 2);',
    '  return 0;',
    '}',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'void render', 'c', (model) =>
    edited(model, { removed: [1] }),
  );

  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.stats.paramsRemoved, 1);
  assert.equal(plan.stats.syncedDeclarations, 1);
  const rendered = applyEdits(text, plan.edits);
  assert.ok(rendered.includes('int flags // keep flags'));
  assert.ok(!rendered.includes('int mode'), 'the removed parameter disappears from the prototype');
  assert.ok(rendered.includes('void render(int f) {'), 'the linked definition drops the same parameter');
  assert.ok(rendered.includes('render(1);'), 'the removed call argument is dropped');
});

test('linked declarations reject a reorder that violates their own default order', () => {
  const text = [
    'int compute(int a, int b, int c) {',
    '  return a + b + c;',
    '}',
    'int compute(int x, int y = 2, int z = 3);',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'int compute', 'cpp', (model) =>
    edited(model, { order: [1, 2, 0] }),
  );

  assert.equal(plan.ok, false);
  assert.ok(
    plan.errors.some((error) => /第 4 行/.test(error.message) && /形参 x/.test(error.message)),
    JSON.stringify(plan.errors),
  );
  assert.deepEqual(plan.edits, []);
});

test('linked declarations reject duplicate parameter names or a parameter matching the new function name', () => {
  const text = [
    'int compute(int a, int b) {',
    '  return a + b;',
    '}',
    'int compute(int x, int y);',
    '',
  ].join('\n');

  const duplicate = planFor(text, 'int compute', 'cpp', (model) =>
    edited(model, { names: { 0: 'y' } }),
  );
  assert.equal(duplicate.plan.ok, false);
  assert.ok(
    duplicate.plan.errors.some((error) => /第 4 行/.test(error.message) && /两个名为 y/.test(error.message)),
    JSON.stringify(duplicate.plan.errors),
  );
  assert.deepEqual(duplicate.plan.edits, []);

  const nameConflict = planFor(text, 'int compute', 'cpp', (model) =>
    edited(model, { name: 'y' }),
  );
  assert.equal(nameConflict.plan.ok, false);
  assert.ok(
    nameConflict.plan.errors.some((error) => /第 4 行/.test(error.message) && /同名/.test(error.message)),
    JSON.stringify(nameConflict.plan.errors),
  );
  assert.deepEqual(nameConflict.plan.edits, []);
});

test('TypeScript overload declarations with the same signature synchronize as well', () => {
  const text = [
    'function compute(a: number): number;',
    'function compute(b: number): number {',
    '  return b;',
    '}',
    'const v = compute(1);',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'function compute', 'typescript', (model) =>
    edited(model, { name: 'calc', names: { 0: 'amount' } }),
  );

  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.stats.syncedDeclarations, 1);
  const rendered = applyEdits(text, plan.edits);
  assert.ok(rendered.includes('function calc(amount: number): number;'));
  assert.ok(rendered.includes('function calc(amount: number): number {'));
  assert.ok(rendered.includes('return amount;'));
  assert.ok(rendered.includes('const v = calc(1);'));
});

/* ------------------------------------------------------------------ */
/* TypeScript signatures                                               */
/* ------------------------------------------------------------------ */

test('parses a TypeScript function declaration', () => {
  const text = 'export function greet(name: string, count?: number): Promise<void> {\n  return;\n}\n';
  const { model } = mustAnalyze(text, 'greet', 'typescript');
  assert.equal(model.name, 'greet');
  assert.equal(model.returnType.text, 'Promise<void>');
  assert.equal(model.returnTypePosition, 'after');
  assert.deepEqual(model.params.map((p) => p.name), ['name', 'count']);
  assert.deepEqual(model.params.map((p) => p.type), ['string', 'number']);
  assert.equal(model.params[1].optional, true);
});

test('parses a class method with modifiers and generics', () => {
  const text = [
    'export class Store {',
    '  public async load(id: number, options: Map<string, unknown> = new Map()): Promise<Item> {',
    '    return null as any;',
    '  }',
    '}',
  ].join('\n');
  const { model } = mustAnalyze(text, 'load', 'typescript');
  assert.equal(model.syntax, 'method');
  assert.equal(model.returnType.text, 'Promise<Item>');
  assert.equal(model.params.length, 2);
  assert.equal(model.params[1].type, 'Map<string, unknown>');
  assert.equal(model.params[1].defaultValue, 'new Map()');
});

test('parses arrow functions with and without parentheses', () => {
  const block = 'const add = (a: number, b: number): number => {\n  return a + b;\n};\n';
  const blockModel = mustAnalyze(block, 'add', 'typescript').model;
  assert.equal(blockModel.kind, 'arrow');
  assert.equal(blockModel.returnType.text, 'number');
  assert.equal(blockModel.params.length, 2);
  assert.equal(blockModel.params[0].name, 'a');

  const expr = 'const twice = n => n * 2;\n';
  const exprModel = mustAnalyze(expr, 'twice', 'typescript').model;
  assert.equal(exprModel.params.length, 1);
  assert.equal(exprModel.params[0].name, 'n');
  assert.equal(expr.slice(exprModel.bodyStart, exprModel.bodyEnd), 'n * 2');
});

test('object return types are not confused with function bodies', () => {
  const text = 'function meta(): { id: number } {\n  return { id: 1 };\n}\n';
  const { model } = mustAnalyze(text, 'meta', 'typescript');
  assert.equal(model.returnType.text, '{ id: number }');
  assert.equal(text.slice(model.bodyStart, model.bodyEnd + 1), '{\n  return { id: 1 };\n}');
});

test('type aliases are not parsed as arrow functions', () => {
  const text = 'type Handler = (value: string) => void;\n';
  const analysis = analyzeAt(text, offsetOf(text, 'Handler'), 'typescript');
  assert.equal(analysis.ok, false);
});

/* ------------------------------------------------------------------ */
/* call sites                                                          */
/* ------------------------------------------------------------------ */

test('finds and nests call sites', () => {
  const text = [
    'void f(int a, int b) {}',
    'void g() {',
    '  f(1, 2);',
    '  f(f(3, 4), 5);',
    '  return;',
    '}',
    'int main() { g(); return 0; }',
  ].join('\n');
  const analysis = mustAnalyze(text, 'void f', 'cpp');
  const sites = findCallSites(text, analysis.mask, analysis.info, analysis.model, analysis.declarations);
  assert.equal(sites.length, 3);
  assert.deepEqual(sites.map((s) => s.args.length), [2, 2, 2]);
  const nested = sites.find((s) => s.depth === 1);
  assert.ok(nested, 'inner call should be nested');
  assert.ok(nested.parent >= 0);
});

test('call sites skip strings, comments and declarations', () => {
  const text = [
    'void f(int a, int b) {}',
    'void h() {',
    '  // f(1, 2)',
    '  const char* s = "f(1, 2)";',
    '  f(1, 2);',
    '}',
    'void f(int a, int b);',
  ].join('\n');
  const analysis = mustAnalyze(text, 'void f', 'cpp');
  const sites = findCallSites(text, analysis.mask, analysis.info, analysis.model, analysis.declarations);
  assert.equal(sites.length, 1);
});

test('finds TypeScript explicit generic calls and rewrites them in place', () => {
  const text = [
    'function pick(first: number, second: number): number {',
    '  return first;',
    '}',
    'const a = pick<string>(1, 2);',
    'const b = pick<Map<string, number>>(3, 4);',
    'const c = pick<(value: number) => string>(5, 6);',
    'const d = pick<A | B>(7, 8);',
    'const e = pick<T extends U ? X : Y>(9, 10);',
    'const f = pick<{ id: string }, [number, string]>(11, 12);',
    'const g = pick<keyof (A | B)>(13, 14);',
    '',
  ].join('\n');
  const analysis = mustAnalyze(text, 'pick', 'typescript');
  const sites = findCallSites(text, analysis.mask, analysis.info, analysis.model, analysis.declarations);
  assert.equal(sites.length, 7);
  assert.deepEqual(sites.map((site) => site.args.length), [2, 2, 2, 2, 2, 2, 2]);
  assert.equal(sites[2].callText, 'pick<(value: number) => string>(5, 6)');

  const plan = buildPlan({
    text,
    mask: analysis.mask,
    info: analysis.info,
    model: analysis.model,
    edited: edited(analysis.model, { name: 'choose', order: [1, 0] }),
    sites,
  });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const rendered = applyEdits(text, plan.edits);
  assert.match(rendered, /function choose\(second: number, first: number\): number/);
  assert.match(rendered, /choose<string>\(2, 1\)/);
  assert.match(rendered, /choose<Map<string, number>>\(4, 3\)/);
  assert.match(rendered, /choose<\(value: number\) => string>\(6, 5\)/);
  assert.match(rendered, /choose<A \| B>\(8, 7\)/);
  assert.match(rendered, /choose<T extends U \? X : Y>\(10, 9\)/);
  assert.match(rendered, /choose<\{ id: string \}, \[number, string\]>\(12, 11\)/);
  assert.match(rendered, /choose<keyof \(A \| B\)>\(14, 13\)/);
});

test('comparison expressions are not mistaken for TypeScript generic calls', () => {
  const text = [
    'function pick(first: number, second: number): number {',
    '  return first;',
    '}',
    'const spaced = pick < flag > (1);',
    'const and = pick<flag && other>(2, 3);',
    'const or = pick<flag || other>(4, 5);',
    'const plus = pick<flag + other>(6, 7);',
    'const eq = pick<flag === other>(8, 9);',
    'const ternary = pick<flag ? left : right>(10, 11);',
    'const callType = pick<flag()>(12, 13);',
    'const call = pick(14, 15);',
    '',
  ].join('\n');
  const analysis = mustAnalyze(text, 'pick', 'typescript');
  const sites = findCallSites(text, analysis.mask, analysis.info, analysis.model, analysis.declarations);
  assert.equal(sites.length, 1);
  assert.equal(sites[0].callText, 'pick(14, 15)');
});

/* ------------------------------------------------------------------ */
/* call-site-only plans (project layer)                                */
/* ------------------------------------------------------------------ */

/** Plan a remote file against a declaration analysed elsewhere. */
function remotePlanFor(remoteText, declaration, edit) {
  const mask = classifyCode(remoteText, declaration.info.family);
  const declarations = findDeclarations(
    remoteText,
    mask,
    declaration.info,
    declaration.model.name,
  );
  const sites = findCallSites(
    remoteText,
    mask,
    declaration.info,
    declaration.model,
    declarations,
  );
  return buildCallSitePlan({
    text: remoteText,
    mask,
    info: declaration.info,
    model: declaration.model,
    edited: edit(declaration.model),
    sites,
  });
}

test('remote call-site plan reorders calls without a declaration', () => {
  const declaration = mustAnalyze(
    'int combine(int a, int b) { return a - b; }\n',
    'combine',
    'cpp',
  );
  const remoteText = [
    'void use() {',
    '  int x = combine(1, 2);',
    '  int y = combine(3, 4);',
    '}',
    '',
  ].join('\n');

  const plan = remotePlanFor(remoteText, declaration, (model) =>
    edited(model, { order: [1, 0] }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.stats.totalCalls, 2);
  assert.equal(plan.stats.reorderedCalls, 2);
  assert.equal(plan.previews[0].after, 'combine(2, 1)');
  assert.match(plan.renderedText, /int x = combine\(2, 1\);/);
  assert.match(plan.renderedText, /int y = combine\(4, 3\);/);
  assert.ok(!plan.renderedText.includes('int combine('), 'no declaration is invented');
});

test('remote call-site plan rewrites nested calls inside-out', () => {
  const declaration = mustAnalyze(
    'int combine(int a, int b) { return a - b; }\n',
    'combine',
    'cpp',
  );
  const remoteText = [
    'void use() {',
    '  int x = combine(combine(1, 2), 3);',
    '}',
    '',
  ].join('\n');
  const plan = remotePlanFor(remoteText, declaration, (model) =>
    edited(model, { order: [1, 0] }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.match(plan.renderedText, /combine\(3, combine\(2, 1\)\)/);
  assert.equal(plan.stats.reorderedCalls, 2);
});

test('remote call-site plan honors exclusions and renames only call sites', () => {
  const declaration = mustAnalyze(
    'int combine(int a, int b) { return a - b; }\n',
    'combine',
    'cpp',
  );
  const remoteText = [
    'void use() {',
    '  auto fn = &combine;',
    '  int x = combine(1, 2);',
    '  int y = combine(3, 4);',
    '}',
    '',
  ].join('\n');
  const mask = classifyCode(remoteText, 'cpp');
  const declarations = findDeclarations(remoteText, mask, declaration.info, 'combine');
  const sites = findCallSites(remoteText, mask, declaration.info, declaration.model, declarations);
  assert.equal(sites.length, 2, 'the address-of expression is not a call site');

  const plan = buildCallSitePlan({
    text: remoteText,
    mask,
    info: declaration.info,
    model: declaration.model,
    edited: edited(declaration.model, { name: 'merge', order: [1, 0] }),
    sites,
    options: { excludedCallSites: [1] },
  });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.stats.excludedCalls, 1);
  assert.equal(plan.stats.reorderedCalls, 1);
  assert.match(plan.renderedText, /int x = merge\(2, 1\);/);
  assert.match(plan.renderedText, /int y = combine\(3, 4\);/);
  assert.match(plan.renderedText, /auto fn = &combine;/, 'non-call references stay untouched');

  const excluded = plan.previews.find((row) => row.id === 1);
  assert.equal(excluded.status, 'excluded');
  assert.equal(excluded.selected, false);
  assert.equal(excluded.selectable, true);
});

/* ------------------------------------------------------------------ */
/* plans                                                               */
/* ------------------------------------------------------------------ */

test('reorders arguments at every call site and inside the declaration', () => {
  const text = [
    'int combine(int a, int b) {',
    '  return a - b;',
    '}',
    'void use() {',
    '  int x = combine(1, 2);',
    '  int y = combine(3, 4);',
    '}',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'combine', 'cpp', (model) => edited(model, { order: [1, 0] }));
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const result = applyEdits(text, plan.edits);
  assert.match(result, /int combine\(int b, int a\) \{/);
  assert.match(result, /combine\(2, 1\)/);
  assert.match(result, /combine\(4, 3\)/);
  assert.equal(plan.stats.reorderedCalls, 2);
});

test('excludes a call site from argument reordering', () => {
  const text = [
    'int combine(int a, int b) {',
    '  return a - b;',
    '}',
    'void use() {',
    '  int x = combine(1, 2);',
    '  int y = combine(3, 4);',
    '}',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'combine', 'cpp', (model) => edited(model, { order: [1, 0] }), {
    excludedCallSites: [1],
  });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const result = applyEdits(text, plan.edits);
  assert.match(result, /int combine\(int b, int a\) \{/);
  assert.match(result, /combine\(2, 1\)/);
  assert.match(result, /combine\(3, 4\)/, 'the unchecked call site keeps its order');
  assert.equal(plan.stats.reorderedCalls, 1);
  assert.equal(plan.stats.excludedCalls, 1);
  assert.equal(plan.stats.totalCalls, 2);

  const excluded = plan.previews.find((row) => row.id === 1);
  assert.equal(excluded.status, 'excluded');
  assert.equal(excluded.selected, false);
  assert.equal(excluded.selectable, true);
  assert.equal(excluded.after, excluded.before);
  const selected = plan.previews.find((row) => row.id === 0);
  assert.equal(selected.status, 'reordered');
  assert.equal(selected.selected, true);
  assert.ok(plan.warnings.some((warning) => /not selected|未勾选/.test(warning.message)));
});

test('excludes a call site from a function rename, but keeps other references', () => {
  const text = [
    'int calc(int a) { return a; }',
    'void run() {',
    '  calc(1);',
    '  auto fn = &calc;',
    '  calc(2);',
    '}',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'calc', 'cpp', (model) => edited(model, { name: 'compute' }), {
    excludedCallSites: [1],
  });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const result = applyEdits(text, plan.edits);
  assert.match(result, /int compute\(int a\)/);
  assert.match(result, /compute\(1\);/);
  assert.match(result, /&compute/);
  assert.match(result, /calc\(2\);/, 'the unchecked call site keeps the old name');
  assert.equal(plan.stats.renamedCalls, 1);
  assert.equal(plan.stats.excludedCalls, 1);
  const rows = plan.previews.map((row) => row.status);
  assert.deepEqual(rows, ['renamed', 'excluded']);
  assert.match(plan.previews[0].after, /^compute\(1\)$/);
});

test('a site excluded from both rename and reorder stays fully untouched', () => {
  const text = [
    'int combine(int a, int b) { return a - b; }',
    'void use() {',
    '  int x = combine(1, 2);',
    '  int y = combine(3, 4);',
    '}',
    '',
  ].join('\n');
  const { plan } = planFor(
    text,
    'combine',
    'cpp',
    (model) => edited(model, { name: 'merge', order: [1, 0] }),
    { excludedCallSites: [1] },
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const result = applyEdits(text, plan.edits);
  assert.match(result, /int merge\(int b, int a\)/);
  assert.match(result, /merge\(2, 1\)/);
  assert.match(result, /combine\(3, 4\)/, 'neither name nor arguments change');
});

test('renames parameters in the body, in defaults and at the declaration', () => {
  const text = [
    'void paint(int width, int height = width) {',
    '  log(width, height);',
    '}',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'paint', 'cpp', (model) =>
    edited(model, { names: { 0: 'w', 1: 'h' } }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const result = applyEdits(text, plan.edits);
  assert.match(result, /void paint\(int w, int h = w\)/);
  assert.match(result, /log\(w, h\);/);
});

test('renames the function everywhere including call sites', () => {
  const text = 'int calc(int a) { return a; }\nvoid run() { calc(1); auto fn = &calc; }\n';
  const { plan } = planFor(text, 'calc', 'cpp', (model) => edited(model, { name: 'compute' }));
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const result = applyEdits(text, plan.edits);
  assert.match(result, /int compute\(int a\)/);
  assert.match(result, /compute\(1\)/);
  assert.match(result, /&compute/);
});

test('rewrites nested calls inside-out', () => {
  const text = 'int f(int a, int b) { return a; }\nint r = f(f(1, 2), 3);\n';
  const { plan } = planFor(text, 'int f', 'cpp', (model) => edited(model, { order: [1, 0] }));
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const result = applyEdits(text, plan.edits);
  assert.match(result, /int f\(int b, int a\)/);
  assert.match(result, /f\(3, f\(2, 1\)\)/);
});

test('keeps multi-line parameter layout when reordering', () => {
  const text = [
    'void build(',
    '    int width,',
    '    int height,',
    '    int depth) {',
    '}',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'build', 'cpp', (model) => edited(model, { order: [2, 0, 1] }));
  const result = applyEdits(text, plan.edits);
  assert.equal(
    result,
    ['void build(', '    int depth,', '    int width,', '    int height) {', '}', ''].join('\n'),
  );
});

test('skips calls that pass fewer arguments than needed for the new order', () => {
  const text = [
    'void draw(int a, int b, int c) {}',
    'void use() {',
    '  draw(1, 2, 3);',
    '  draw(1, 2);',
    '}',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'draw', 'cpp', (model) => edited(model, { order: [2, 0, 1] }));
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const result = applyEdits(text, plan.edits);
  assert.match(result, /draw\(3, 1, 2\)/);
  assert.match(result, /draw\(1, 2\);/);
  assert.equal(plan.stats.reorderedCalls, 1);
  assert.equal(plan.stats.skippedCalls, 1);
  const skipped = plan.previews.find((preview) => preview.status === 'skipped');
  assert.equal(skipped.code, 'partial-args');
});

test('rejects invalid identifiers and duplicate names', () => {
  const text = 'void f(int a, int b) {}\n';
  const invalid = planFor(text, 'void f', 'cpp', (model) => edited(model, { name: '1bad' })).plan;
  assert.equal(invalid.ok, false);
  assert.ok(invalid.errors.some((error) => error.field === 'name'));

  const duplicate = planFor(text, 'void f', 'cpp', (model) => edited(model, { names: { 1: 'a' } }))
    .plan;
  assert.equal(duplicate.ok, false);
  assert.ok(duplicate.errors.some((error) => error.message.includes('重复')));

  const reserved = planFor(text, 'void f', 'cpp', (model) => edited(model, { name: 'class' })).plan;
  assert.equal(reserved.ok, false);
});

test('changes parameter and return types', () => {
  const text = 'long measure(int count) { return count; }\n';
  const { plan } = planFor(text, 'measure', 'cpp', (model) =>
    edited(model, { returnType: 'double', types: { 0: 'unsigned' } }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const result = applyEdits(text, plan.edits);
  assert.match(result, /double measure\(unsigned count\)/);
});

test('TypeScript: renames, retypes, reorders and reorders calls', () => {
  const text = [
    'function send(to: string, subject: string, body: string): boolean {',
    '  return to.length > 0;',
    '}',
    'const ok = send("a", "b", "c");',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'send', 'typescript', (model) =>
    edited(model, {
      name: 'deliver',
      returnType: 'void',
      names: { 0: 'recipient', 2: 'content' },
      order: [2, 0, 1],
    }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const result = applyEdits(text, plan.edits);
  assert.match(result, /function deliver\(content: string, recipient: string, subject: string\): void \{/);
  assert.match(result, /return recipient\.length > 0;/);
  assert.match(result, /deliver\("c", "a", "b"\)/);
});

test('TypeScript: adds a return type annotation to an arrow function', () => {
  const text = 'const pick = (a: number) => a;\n';
  const { plan } = planFor(text, 'pick', 'typescript', (model) =>
    edited(model, { returnType: 'number' }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const result = applyEdits(text, plan.edits);
  assert.match(result, /const pick = \(a: number\): number => a;/);
});

test('gives unnamed parameters a name', () => {
  const text = 'void show(int, double);\n';
  const { plan } = planFor(text, 'show', 'cpp', (model) =>
    edited(model, { names: { 0: 'count', 1: 'ratio' } }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const result = applyEdits(text, plan.edits);
  assert.match(result, /void show\(int count, double ratio\);/);
});

test('previews describe what will change', () => {
  const text = 'void f(int a, int b) {}\nvoid g() { f(1, 2); }\n';
  const { plan } = planFor(text, 'void f', 'cpp', (model) => edited(model, { order: [1, 0] }));
  assert.equal(plan.previews.length, 1);
  assert.equal(plan.previews[0].status, 'reordered');
  assert.equal(plan.previews[0].before, 'f(1, 2)');
  assert.equal(plan.previews[0].after, 'f(2, 1)');
  assert.equal(plan.previews[0].line, 2);
});

test('drops nested call reordering when the parent cannot be expressed', () => {
  const text = 'int f(int a, int b) { return a; }\nint r = f(f(1), 2);\n';
  const { plan } = planFor(text, 'int f', 'cpp', (model) => edited(model, { order: [1, 0] }));
  assert.equal(plan.ok, true);
  const result = applyEdits(text, plan.edits);
  // outer call has 2 args, inner has 1 -> inner is skipped, outer reordered
  assert.match(result, /f\(2, f\(1\)\)/);
});

test('parameter type change is applied inside a reordered list', () => {
  const text = 'void f(int a, long b) {}\n';
  const { plan } = planFor(text, 'void f', 'cpp', (model) =>
    edited(model, { order: [1, 0], types: { 0: 'short', 1: 'char' } }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const result = applyEdits(text, plan.edits);
  assert.match(result, /void f\(char b, short a\)/);
});

test('argument lists with strings, comments and template commas stay intact', () => {
  const text = [
    'void put(const char *label, int value) {}',
    'void use() {',
    '  put("a,b(c)", 1);',
    '  put(first /* , */, second);',
    '}',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'put', 'cpp', (model) => edited(model, { order: [1, 0] }));
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.stats.reorderedCalls, 2);
  const result = applyEdits(text, plan.edits);
  assert.match(result, /put\(1, "a,b\(c\)"\)/);
  assert.match(result, /put\(second, first \/\* , \*\/\)/);
});

test('C++ template commas inside a parameter type survive a reorder', () => {
  const text = 'void fill(std::map<int, int> table, int count) {}\nvoid use() { fill(m, 3); }\n';
  const { plan } = planFor(text, 'void fill', 'cpp', (model) => edited(model, { order: [1, 0] }));
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const result = applyEdits(text, plan.edits);
  assert.match(result, /void fill\(int count, std::map<int, int> table\)/);
  assert.match(result, /fill\(3, m\)/);
});

test('applyRecursivelyToCalls=false keeps the call sites untouched', () => {
  const text = 'int combine(int a, int b) { return a; }\nvoid use() { combine(1, 2); }\n';
  const { plan } = planFor(text, 'int combine', 'cpp', (model) => edited(model, { order: [1, 0] }), {
    applyRecursivelyToCalls: false,
  });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const result = applyEdits(text, plan.edits);
  assert.match(result, /int combine\(int b, int a\)/);
  assert.match(result, /combine\(1, 2\);/, 'call site unchanged');
  assert.equal(plan.stats.skippedCalls, 1);
  assert.ok(plan.previews.some((preview) => preview.code === 'disabled'));
});

test('variadic tail arguments move only with their own parameter', () => {
  const text = 'void log(const char *fmt, ...) {}\nvoid use() { log("%d", 1, 2); }\n';
  const { plan } = planFor(text, 'void log', 'cpp', (model) => edited(model, { names: { 0: 'format' } }));
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const result = applyEdits(text, plan.edits);
  assert.match(result, /void log\(const char \*format, \.\.\.\)/);
  const reorder = planFor(text, 'void log', 'cpp', (model) => edited(model, { order: [1, 0] }));
  assert.equal(reorder.plan.ok, false, 'moving the variadic parameter away from the end is rejected');
});

test('statement keywords before a call are never treated as return types', () => {
  const text = [
    'void square_of_distance(int x, int y, int z) {',
    '  printf("%d", x);',
    '}',
    'int main() {',
    '  if (x < 0) printf("error");',
    '  else square_of_distance(1, 2, 3);',
    '  return square_of_distance(4, 5, 6);',
    '}',
    '',
  ].join('\n');

  const elseCall = analyzeAt(text, text.indexOf('square_of_distance(1'), 'c');
  assert.equal(elseCall.ok, true, elseCall.message);
  assert.equal(elseCall.fromCallSite, true);
  assert.equal(elseCall.model.kind, 'definition');
  assert.equal(elseCall.model.returnType.text, 'void');
  assert.equal(elseCall.model.params.length, 3);
  assert.equal(elseCall.declarations.length, 1, 'the call itself must not become a "declaration"');

  const returnCall = analyzeAt(text, text.indexOf('square_of_distance(4'), 'c');
  assert.equal(returnCall.ok, true, returnCall.message);
  assert.equal(returnCall.fromCallSite, true);
  assert.equal(returnCall.model.params.length, 3);

  const sites = findCallSites(text, elseCall.mask, elseCall.info, elseCall.model, elseCall.declarations);
  assert.equal(sites.length, 2, 'both the `else` call and the `return` call are real call sites');
});

test('reordering still works when a call follows `else`', () => {
  const text = [
    'void square_of_distance(int x, int y, int z) {',
    '}',
    'int main() {',
    '  else square_of_distance(1, 2, 3);',
    '  return square_of_distance(4, 5, 6);',
    '}',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'void square_of_distance', 'c', (model) =>
    edited(model, { order: [2, 0, 1] }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.stats.totalCalls, 2);
  assert.equal(plan.stats.reorderedCalls, 2);
  const result = applyEdits(text, plan.edits);
  assert.match(result, /square_of_distance\(3, 1, 2\)/);
  assert.match(result, /square_of_distance\(6, 4, 5\)/);
});

/* ------------------------------------------------------------------ */
/* parameter deletion                                                  */
/* ------------------------------------------------------------------ */

test('deletes a middle parameter and trims every call site', () => {
  const text = [
    'int combine(int a, int b, int c) {',
    '  return a + c;',
    '}',
    'int use() {',
    '  return combine(1, 2, 3) + combine(4, 5, 6);',
    '}',
    '',
  ].join('\n');

  const { plan } = planFor(text, 'int combine', 'cpp', (model) =>
    edited(model, { removed: [1] }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const result = applyEdits(text, plan.edits);
  assert.match(result, /int combine\(int a, int c\)/);
  assert.match(result, /combine\(1, 3\)/);
  assert.match(result, /combine\(4, 6\)/);
  assert.equal(plan.stats.paramsRemoved, 1);
  assert.equal(plan.stats.paramOrderChanged, false);
  assert.equal(plan.stats.reorderedCalls, 2);
  const row = plan.previews.find((preview) => preview.before === 'combine(1, 2, 3)');
  assert.equal(row.status, 'reordered');
  assert.equal(row.after, 'combine(1, 3)');
});

test('deletes the only parameter and collapses the argument lists', () => {
  const text = [
    'void reset(int token) {',
    '}',
    'void use() {',
    '  reset(7);',
    '}',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'void reset', 'cpp', (model) =>
    edited(model, { removed: [0] }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const result = applyEdits(text, plan.edits);
  assert.match(result, /void reset\(\)/);
  assert.match(result, /reset\(\);/);
  assert.equal(plan.stats.paramsRemoved, 1);
  assert.equal(plan.stats.reorderedCalls, 1);
  assert.equal(plan.previews[0].after, 'reset()');
});

test('deletion keeps comments that belong to surviving parameters', () => {
  const text = [
    'void apply(',
    '  int a, // keep a',
    '  int b, // drop b',
    '  int c // keep c',
    ') {',
    '}',
    'void run() {',
    '  apply(1, 2, 3);',
    '}',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'void apply', 'cpp', (model) =>
    edited(model, { removed: [1] }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const result = applyEdits(text, plan.edits);
  assert.match(result, /\/\/ keep a/);
  assert.match(result, /\/\/ keep c/);
  assert.doesNotMatch(result, /\/\/ drop b/);
  assert.match(result, /apply\(1, 3\)/);
});

test('deletion can be combined with a reorder', () => {
  const text = [
    'int combine(int a, int b, int c) {',
    '  return 0;',
    '}',
    'void use() {',
    '  combine(1, 2, 3);',
    '}',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'int combine', 'cpp', (model) =>
    edited(model, { removed: [1], order: [2, 0] }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const result = applyEdits(text, plan.edits);
  assert.match(result, /int combine\(int c, int a\)/);
  assert.match(result, /combine\(3, 1\)/);
  assert.equal(plan.stats.paramsRemoved, 1);
  assert.equal(plan.stats.paramOrderChanged, true);
});

test('deletion skips calls that cannot express the survivor order', () => {
  const text = [
    'int combine(int a, int b, int c) {',
    '  return 0;',
    '}',
    'void use() {',
    '  combine(1);',
    '}',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'int combine', 'cpp', (model) =>
    edited(model, { removed: [1], order: [2, 0] }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.stats.skippedCalls, 1);
  const result = applyEdits(text, plan.edits);
  assert.match(result, /combine\(1\)/);
  assert.match(result, /int combine\(int c, int a\)/);
});

test('deleting a variadic parameter also drops extra call arguments', () => {
  const text = 'void log(const char *fmt, ...) {}\nvoid use() { log("%d", 1, 2); }\n';
  const { plan } = planFor(text, 'void log', 'cpp', (model) =>
    edited(model, { removed: [1] }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const result = applyEdits(text, plan.edits);
  assert.match(result, /void log\(const char \*fmt\)/);
  assert.match(result, /log\("%d"\)/);
});

test('deletion is only offered when the parameter list maps back to source', () => {
  const text = 'void consume(void (*handler)(int), int count) {}\n';
  const analysis = mustAnalyze(text, 'void consume', 'c');
  const editable = describeEditable(analysis.model, text, analysis.mask);
  assert.equal(editable.reorder, true);
  assert.deepEqual(editable.deletable, [true, true]);
  assert.equal(canDeleteParameter(analysis.model, text, analysis.mask, editable, 0), true);
  assert.equal(canDeleteParameter(analysis.model, text, analysis.mask, editable, 7), false);
  assert.equal(
    canDeleteParameter(analysis.model, text, analysis.mask, { ...editable, structureOnly: true }, 0),
    false,
  );

  // An empty trailing chunk (trailing comma) is not mapped to a parameter, so
  // the plan cannot rebuild the list; deletion must not be offered even though
  // the filtered chunk count happens to match.
  const trailing = 'void consume(int value,) { (void)value; }\n';
  const trailingAnalysis = mustAnalyze(trailing, 'void consume', 'c');
  const trailingEditable = describeEditable(trailingAnalysis.model, trailing, trailingAnalysis.mask);
  assert.equal(trailingEditable.reorder, true);
  assert.equal(
    canDeleteParameter(trailingAnalysis.model, trailing, trailingAnalysis.mask, trailingEditable, 0),
    false,
  );
});

/* ------------------------------------------------------------------ */
/* parameter addition                                                  */
/* ------------------------------------------------------------------ */

test('adding a parameter is offered when the list maps back to source', () => {
  const text = 'void f(int a) {}\n';
  const analysis = mustAnalyze(text, 'void f', 'cpp');
  const editable = describeEditable(analysis.model, text, analysis.mask);
  assert.equal(canAddParameter(analysis.model, text, analysis.mask, editable, analysis.info), true);

  // Java / C# / Dart share the `Type name` spelling.
  const java = 'void f(int a) {}\n';
  const javaAnalysis = mustAnalyze(java, 'void f', 'java');
  const javaEditable = describeEditable(javaAnalysis.model, java, javaAnalysis.mask);
  assert.equal(
    canAddParameter(javaAnalysis.model, java, javaAnalysis.mask, javaEditable, javaAnalysis.info),
    true,
  );

  // Languages without a dedicated parser (previously mis-parsed through the
  // C-family fallback) are rejected as unsupported-language.
  for (const [langId, source] of [
    ['go', 'func f(a int) {}\n'],
    ['rust', 'fn f(a: i32) -> i32 { a }\n'],
    ['kotlin', 'fun f(a: Int) {}\n'],
    ['swift', 'func f(a: Int) -> Int { a }\n'],
    ['php', 'function f($a) {}\n'],
  ]) {
    const analysis = analyze(source, 'f(', langId);
    assert.equal(analysis.ok, false, langId);
    assert.equal(analysis.code, 'unsupported-language', langId);
    assert.ok(analysis.message.includes(langId), `${langId} message names the language`);
  }

  const empty = 'void f() {}\n';
  const emptyAnalysis = mustAnalyze(empty, 'void f', 'cpp');
  const emptyEditable = describeEditable(emptyAnalysis.model, empty, emptyAnalysis.mask);
  assert.equal(
    canAddParameter(emptyAnalysis.model, empty, emptyAnalysis.mask, emptyEditable, emptyAnalysis.info),
    true,
  );

  // An empty trailing chunk (trailing comma) cannot be mapped by index.
  const trailing = 'void consume(int value,) {}\n';
  const trailingAnalysis = mustAnalyze(trailing, 'void consume', 'c');
  const trailingEditable = describeEditable(trailingAnalysis.model, trailing, trailingAnalysis.mask);
  assert.equal(
    canAddParameter(
      trailingAnalysis.model,
      trailing,
      trailingAnalysis.mask,
      trailingEditable,
      trailingAnalysis.info,
    ),
    false,
  );
});

test('adds a defaulted parameter and leaves every call site untouched', () => {
  const text = [
    'void f(int a, int b);',
    'void g() {',
    '  f(1, 2);',
    '}',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'void f', 'cpp', (model) =>
    edited(model, { add: [{ name: 'x', type: 'int', defaultValue: '0' }] }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const result = applyEdits(text, plan.edits);
  assert.match(result, /void f\(int a, int b, int x = 0\);/);
  assert.match(result, /f\(1, 2\);/);
  assert.equal(plan.stats.paramsAdded, 1);
  assert.equal(plan.stats.reorderedCalls, 0);
  assert.equal(plan.signaturePreview, 'void f(int a, int b, int x = 0)');
});

test('adds a defaulted TypeScript parameter without touching calls', () => {
  const text = 'function f(a: number): void {}\nf(1);\n';
  const { plan } = planFor(text, 'function f', 'typescript', (model) =>
    edited(model, { add: [{ name: 'x', type: 'string', defaultValue: '"z"' }] }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const result = applyEdits(text, plan.edits);
  assert.match(result, /function f\(a: number, x: string = "z"\): void/);
  assert.match(result, /f\(1\);/);
  assert.equal(plan.stats.paramsAdded, 1);
  assert.equal(plan.stats.reorderedCalls, 0);
});

test('a required addition writes its call argument at every call site', () => {
  const text = [
    'void f(int a);',
    'void g() {',
    '  f(1);',
    '  f(2);',
    '}',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'void f', 'cpp', (model) =>
    edited(model, { add: [{ name: 'x', type: 'int', callArg: '9' }] }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const result = applyEdits(text, plan.edits);
  assert.match(result, /void f\(int a, int x\);/);
  assert.match(result, /f\(1, 9\);/);
  assert.match(result, /f\(2, 9\);/);
  assert.equal(plan.stats.reorderedCalls, 2);
});

test('an empty parameter list gains its first parameter and call argument', () => {
  const text = 'void f();\nvoid g() { f(); }\n';
  const { plan } = planFor(text, 'void f', 'cpp', (model) =>
    edited(model, { add: [{ name: 'x', type: 'int', defaultValue: '0' }] }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const result = applyEdits(text, plan.edits);
  assert.match(result, /void f\(int x = 0\);/);
  assert.match(result, /f\(\);/);

  const required = 'void f(void);\nvoid g() { f(); }\n';
  const requiredPlan = planFor(required, 'void f', 'cpp', (model) =>
    edited(model, { add: [{ name: 'x', type: 'int', callArg: '1' }] }),
  ).plan;
  assert.equal(requiredPlan.ok, true, JSON.stringify(requiredPlan.errors));
  const requiredResult = applyEdits(required, requiredPlan.edits);
  assert.match(requiredResult, /void f\(int x\);/);
  assert.match(requiredResult, /f\(1\);/);
});

test('a new parameter lands before a trailing variadic parameter', () => {
  const text = [
    'void log(const char *fmt, ...);',
    'void run() {',
    '  log("%d", 1, 2);',
    '}',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'void log', 'cpp', (model) =>
    edited(model, { add: [{ name: 'level', type: 'int', callArg: '3' }] }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const result = applyEdits(text, plan.edits);
  assert.match(result, /void log\(const char \*fmt, int level, \.\.\.\);/);
  assert.match(result, /log\("%d", 3, 1, 2\);/);
});

test('a call that relies on defaults is skipped instead of shifted', () => {
  const text = [
    'void f(int a, int b = 0);',
    'void run() {',
    '  f(1);',
    '}',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'void f', 'cpp', (model) =>
    edited(model, { add: [{ name: 'x', type: 'int', defaultValue: '2', callArg: '5' }] }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const result = applyEdits(text, plan.edits);
  assert.match(result, /void f\(int a, int b = 0, int x = 2\);/);
  assert.match(result, /f\(1\);/);
  assert.equal(plan.stats.skippedCalls, 1);
  assert.equal(plan.stats.reorderedCalls, 0);
  assert.match(plan.previews[0].detail, /默认实参/);
});

test('a required addition cannot follow a defaulted parameter', () => {
  const text = 'void f(int a, int b = 0);\n';
  const { plan } = planFor(text, 'void f', 'cpp', (model) =>
    edited(model, { add: [{ name: 'x', type: 'int', callArg: '5' }] }),
  );
  assert.equal(plan.ok, false);
  assert.match(plan.errors.map((error) => error.message).join('\n'), /没有默认值/);
});

test('reordering a required parameter behind a defaulted one is rejected', () => {
  const text = [
    'void f(int a, int b = 0);',
    'void run() { f(1, 2); }',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'void f', 'cpp', (model) =>
    edited(model, { order: [1, 0] }),
  );
  assert.equal(plan.ok, false, 'invalid C++ order must not be applied');
  assert.match(plan.errors.map((error) => error.message).join('\n'), /没有默认值/);

  const tsText = 'function f(a: number, b?: number) { return a; }\n';
  const tsPlan = planFor(tsText, 'function f', 'typescript', (model) =>
    edited(model, { order: [1, 0] }),
  ).plan;
  assert.equal(tsPlan.ok, false, 'required cannot follow an optional parameter');
  assert.match(tsPlan.errors.map((error) => error.message).join('\n'), /没有默认值/);

  const stillFine = planFor(text, 'void f', 'cpp', (model) =>
    edited(model, { order: [0, 1], add: [{ name: 'x', type: 'int', defaultValue: '3' }] }),
  ).plan;
  assert.equal(stillFine.ok, true, JSON.stringify(stillFine.errors));
});

test('a required addition needs a call argument and validates expressions', () => {
  const text = 'void f(int a);\n';
  const missing = planFor(text, 'void f', 'cpp', (model) =>
    edited(model, { add: [{ name: 'x', type: 'int' }] }),
  ).plan;
  assert.equal(missing.ok, false);
  assert.match(missing.errors.map((error) => error.message).join('\n'), /调用处的表达式/);

  const badCallArg = planFor(text, 'void f', 'cpp', (model) =>
    edited(model, { add: [{ name: 'x', type: 'int', callArg: '1; 2' }] }),
  ).plan;
  assert.equal(badCallArg.ok, false);
  assert.match(badCallArg.errors.map((error) => error.message).join('\n'), /分号/);

  const badDefault = planFor(text, 'void f', 'cpp', (model) =>
    edited(model, { add: [{ name: 'x', type: 'int', defaultValue: '1, 2' }] }),
  ).plan;
  assert.equal(badDefault.ok, false);
  assert.match(badDefault.errors.map((error) => error.message).join('\n'), /逗号/);
});

test('languages without default arguments require a call argument', () => {
  const text = 'void f(int a) {}\n';
  const withDefault = planFor(text, 'void f', 'java', (model) =>
    edited(model, { add: [{ name: 'x', type: 'int', defaultValue: '0' }] }),
  ).plan;
  assert.equal(withDefault.ok, false);
  assert.match(withDefault.errors.map((error) => error.message).join('\n'), /没有默认参数/);

  const withCallArg = planFor(text, 'void f', 'java', (model) =>
    edited(model, { add: [{ name: 'x', type: 'int', callArg: '1' }] }),
  ).plan;
  assert.equal(withCallArg.ok, true, JSON.stringify(withCallArg.errors));
});

test('deletion and addition can be combined in one plan', () => {
  const text = [
    'void f(int a, int b);',
    'void g() {',
    '  f(1, 2);',
    '}',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'void f', 'cpp', (model) =>
    edited(model, { removed: [1], add: [{ name: 'x', type: 'int', callArg: '7' }] }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const result = applyEdits(text, plan.edits);
  assert.match(result, /void f\(int a, int x\);/);
  assert.match(result, /f\(1, 7\);/);
  assert.equal(plan.stats.paramsRemoved, 1);
  assert.equal(plan.stats.paramsAdded, 1);
});

test('adding to a multiline list keeps boundary comments', () => {
  const text = [
    'void apply(',
    '  int a, // keep a',
    '  int b',
    ') {',
    '}',
    'void run() {',
    '  apply(1, 2);',
    '}',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'void apply', 'cpp', (model) =>
    edited(model, { add: [{ name: 'x', type: 'int', callArg: '3' }] }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const result = applyEdits(text, plan.edits);
  assert.match(result, /\/\/ keep a/);
  assert.match(result, /int b,/);
  assert.match(result, /int x/);
  assert.match(result, /apply\(1, 2, 3\)/);
});

test('renaming and adding are applied in the same plan', () => {
  const text = [
    'void f(int a) {',
    '  use(a);',
    '}',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'void f', 'cpp', (model) =>
    edited(model, { names: { 0: 'value' }, add: [{ name: 'x', type: 'int', defaultValue: '1' }] }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const result = applyEdits(text, plan.edits);
  assert.match(result, /void f\(int value, int x = 1\)/);
  assert.match(result, /use\(value\)/);
});

test('verifyRendered rejects an added parameter whose default was lost', () => {
  const text = 'void f(int a) {}\n';
  const analysis = mustAnalyze(text, 'void f', 'cpp');
  const open = analysis.model.paramListOpen;
  const close = analysis.model.paramListClose;
  const newText = 'void f(int a, int x) {}\n';
  const edits = [{ start: open + 1, end: close, newText: 'int a, int x' }];
  const result = verifyRendered({
    originalText: text,
    newText,
    edits,
    model: analysis.model,
    edited: {
      name: 'f',
      returnType: 'void',
      params: [
        { id: 0, name: 'a', type: 'int' },
        { id: -1, name: 'x', type: 'int', defaultValue: '0' },
      ],
    },
    info: analysis.info,
    langId: 'cpp',
    mask: analysis.mask,
    paramReordered: true,
  });
  assert.deepEqual(result, { ok: false, reason: 'defaults' });
});

/* ------------------------------------------------------------------ */
/* parameter usage                                                     */
/* ------------------------------------------------------------------ */

test('usage scan ignores comments, strings and member accesses', () => {
  const text = [
    'int combine(int a, int b) {',
    '  // b is only mentioned here',
    '  const char *s = "b";',
    '  obj.b();',
    '  p->b();',
    '  int total = a;',
    '  return total + help(b);',
    '}',
    '',
  ].join('\n');
  const analysis = mustAnalyze(text, 'int combine', 'cpp');
  const a = findParameterUsages(text, analysis.mask, analysis.model, 0);
  const b = findParameterUsages(text, analysis.mask, analysis.model, 1);
  assert.equal(a.count, 1);
  assert.deepEqual(a.lines, [6]);
  assert.equal(b.count, 1);
  assert.deepEqual(b.lines, [7]);
});

test('usage scan counts default-value references and flags patterns', () => {
  const cpp = 'void f(int a, int b = a) {}\n';
  const cppAnalysis = mustAnalyze(cpp, 'void f', 'cpp');
  const a = findParameterUsages(cpp, cppAnalysis.mask, cppAnalysis.model, 0);
  assert.equal(a.count, 1);
  assert.equal(a.lines[0], 1);

  const ts = 'function pick({ first, second }) {\n  return first;\n}\n';
  const tsAnalysis = mustAnalyze(ts, 'function pick', 'typescript');
  const pattern = findParameterUsages(ts, tsAnalysis.mask, tsAnalysis.model, 0);
  assert.equal(pattern.uncertain, true);
  assert.equal(pattern.count, 1);
  assert.deepEqual(pattern.lines, [2]);
});

/* ------------------------------------------------------------------ */
/* Java / C# / Dart base support                                       */
/* ------------------------------------------------------------------ */

test('parses and edits Java methods with modifiers, annotations, generics and throws', () => {
  const text = [
    'public class Service {',
    '  @Override',
    '  public static int add(int a, int b) throws IOException, java.io.FileNotFoundException {',
    '    return a + b;',
    '  }',
    '  @SuppressWarnings("unchecked")',
    '  private final String name(final int a, String b) { return ""; }',
    '  public List<String> names(Map<String,Integer> map) { return null; }',
    '  <T, U extends X> T convert(T a, U b) { return a; }',
    '  int foo(int a);',
    '  @Deprecated public int flag(int a) { return a; }',
    '  @java.lang.Deprecated',
    '  public int legacy(int a) { return a; }',
    '  public void use() { int v = add(1, 2); }',
    '}',
    '',
  ].join('\n');

  const add = mustAnalyze(text, 'int add', 'java');
  assert.equal(add.model.returnType.text, 'int');
  assert.equal(add.model.returnTypePosition, 'before');
  assert.equal(add.model.kind, 'definition');
  assert.deepEqual(add.model.params.map((param) => param.name), ['a', 'b']);
  assert.ok(text.startsWith('@Override', add.model.headStart), 'head includes the annotation line');
  assert.equal(text.slice(add.model.returnType.start, add.model.returnType.end), 'int');

  const name = mustAnalyze(text, 'String name', 'java');
  assert.equal(name.model.returnType.text, 'String');
  assert.deepEqual(name.model.params.map((param) => param.name), ['a', 'b']);
  assert.equal(name.model.params[0].type.trim(), 'final int');

  const names = mustAnalyze(text, 'List<String> names', 'java');
  assert.equal(names.model.returnType.text, 'List<String>');
  assert.equal(names.model.params[0].name, 'map');
  assert.equal(names.model.params[0].type, 'Map<String,Integer>');

  const convert = mustAnalyze(text, 'T convert', 'java');
  assert.equal(convert.model.returnType.text, 'T');
  assert.deepEqual(convert.model.params.map((param) => param.name), ['a', 'b']);
  assert.ok(text.slice(convert.model.headStart, convert.model.nameStart).includes('<T, U extends X>'));

  const foo = mustAnalyze(text, 'int foo', 'java');
  assert.equal(foo.model.kind, 'declaration');
  assert.equal(foo.model.returnType.text, 'int');
  assert.deepEqual(foo.model.params.map((param) => param.name), ['a']);

  const flag = mustAnalyze(text, 'int flag', 'java');
  assert.equal(flag.model.returnType.text, 'int');
  assert.ok(text.slice(flag.model.headStart, flag.model.nameStart).includes('@Deprecated'));
  const legacy = mustAnalyze(text, 'int legacy', 'java');
  assert.equal(legacy.model.returnType.text, 'int');
  assert.ok(
    text.slice(legacy.model.headStart, legacy.model.nameStart).includes('@java.lang.Deprecated'),
  );

  const editable = describeEditable(add.model, text, add.mask);
  assert.equal(editable.name, true);
  assert.equal(editable.returnType, true);
  assert.equal(editable.reorder, true);
  assert.deepEqual(editable.paramNames, [true, true]);

  const { plan } = planFor(text, 'int add', 'java', (model) =>
    edited(model, {
      name: 'sum',
      returnType: 'long',
      types: { 0: 'long', 1: 'long' },
      order: [1, 0],
      names: { 0: 'lhs', 1: 'rhs' },
    }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const output = applyEdits(text, plan.edits);
  assert.ok(output.includes('@Override\n  public static long sum(long rhs, long lhs) throws IOException, java.io.FileNotFoundException {'));
  assert.ok(output.includes('int v = sum(2, 1);'), 'call sites are renamed and reordered');
  assert.ok(output.includes('private final String name(final int a, String b)'), 'other methods stay intact');
});

test('parses and edits C# methods with attributes, modifiers and generic return types', () => {
  const text = [
    'public class Service {',
    '  [Obsolete("old")]',
    '  public async Task<int> AddAsync(int a, int b) {',
    '    return AddAsync(a, b);',
    '  }',
    '  [Obsolete]',
    '  public int Old(int x) { return x; }',
    '  private static string Join(string a, string b = "x") { return a + b; }',
    '  public override void Run() {}',
    '  public int Classic(int value, string label) { return value; }',
    '  [Serializable] [CLSCompliant(true)]',
    '  public T Echo<T>(T value) { return value; }',
    '  public T Generic<T>(T value) where T : class { return value; }',
    '  public int Expr(int value) => value;',
    '  public void Caller() { var t = AddAsync(1, 2); var c = Classic(1, "a"); }',
    '}',
    '',
  ].join('\n');

  const addAsync = mustAnalyze(text, 'Task<int> AddAsync', 'csharp');
  assert.equal(addAsync.model.returnType.text, 'Task<int>');
  assert.deepEqual(addAsync.model.params.map((param) => param.name), ['a', 'b']);
  const head = text.slice(addAsync.model.headStart, addAsync.model.nameStart);
  assert.ok(head.includes('[Obsolete("old")]'));
  assert.ok(head.includes('public async'));
  assert.equal(text.slice(addAsync.model.returnType.start, addAsync.model.returnType.end), 'Task<int>');

  const old = mustAnalyze(text, 'int Old', 'csharp');
  assert.equal(old.model.returnType.text, 'int');
  assert.ok(text.slice(old.model.headStart, old.model.nameStart).includes('[Obsolete]'));
  assert.deepEqual(old.model.params.map((param) => param.name), ['x']);

  const join = mustAnalyze(text, 'string Join', 'csharp');
  assert.equal(join.model.returnType.text, 'string');
  assert.equal(join.model.params[1].name, 'b');
  assert.equal(join.model.params[1].defaultValue, '"x"');
  assert.equal(supportsParameterDefaults(join.info), true);

  const run = mustAnalyze(text, 'void Run', 'csharp');
  assert.equal(run.model.returnType.text, 'void');
  assert.equal(run.model.params.length, 0);

  const echo = mustAnalyze(text, 'T Echo', 'csharp');
  assert.equal(echo.model.returnType.text, 'T');
  assert.equal(echo.model.params[0].name, 'value');
  assert.ok(
    text
      .slice(echo.model.headStart, echo.model.nameStart)
      .includes('[Serializable] [CLSCompliant(true)]'),
    'multiple same-line attributes are stripped from the return type',
  );
  assert.equal(text.slice(echo.model.returnType.start, echo.model.returnType.end), 'T');

  // Unsupported shapes fail safely instead of producing a wrong prototype.
  const genericOffset = text.indexOf('Generic<T>');
  const generic = analyzeAt(text, genericOffset, 'csharp');
  assert.equal(generic.ok, false);
  assert.equal(generic.code, 'not-a-function');
  const exprOffset = text.indexOf('Expr(');
  const expr = analyzeAt(text, exprOffset, 'csharp');
  assert.equal(expr.ok, false);
  assert.equal(expr.code, 'not-a-function');

  const { plan } = planFor(text, 'Task<int> AddAsync', 'csharp', (model) =>
    edited(model, {
      name: 'RunAsync',
      returnType: 'Task<long>',
      order: [1, 0],
      names: { 0: 'value', 1: 'count' },
    }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const output = applyEdits(text, plan.edits);
  assert.ok(output.includes('[Obsolete("old")]\n  public async Task<long> RunAsync(int count, int value) {'));
  assert.ok(output.includes('return RunAsync(count, value);'), 'recursive body call follows the rename');
  assert.ok(output.includes('var t = RunAsync(2, 1);'), 'caller arguments are reordered');
  assert.ok(output.includes('public T Generic<T>(T value) where T : class'), 'unsupported method untouched');

  // Defaulted parameters must stay last (C# shares the C-family spelling).
  const badOrder = planFor(text, 'string Join', 'csharp', (model) =>
    edited(model, { order: [1, 0], names: { 0: 'a', 1: 'b' } }),
  ).plan;
  assert.equal(badOrder.ok, false);
  assert.match(badOrder.errors.map((error) => error.message).join('\n'), /没有默认值/);
});

test('parses and edits Dart async / async* / sync* methods', () => {
  const text = [
    'class Service {',
    '  Future<int> addAsync(int a, int b) async {',
    '    return a + b;',
    '  }',
    '  Stream<int> gen(int a) async* { yield a; }',
    '  Iterable<int> gen2(int a) sync* { yield a; }',
    '  Future<void> go() async {',
    '    await addAsync(1, 2);',
    '  }',
    '}',
    '',
  ].join('\n');

  const addAsync = mustAnalyze(text, 'Future<int> addAsync', 'dart');
  assert.equal(addAsync.model.returnType.text, 'Future<int>');
  assert.equal(addAsync.model.kind, 'definition');
  assert.deepEqual(addAsync.model.params.map((param) => param.name), ['a', 'b']);

  const gen = mustAnalyze(text, 'Stream<int> gen', 'dart');
  assert.equal(gen.model.returnType.text, 'Stream<int>');
  const gen2 = mustAnalyze(text, 'Iterable<int> gen2', 'dart');
  assert.equal(gen2.model.returnType.text, 'Iterable<int>');

  const { plan, sites } = planFor(text, 'Future<int> addAsync', 'dart', (model) =>
    edited(model, {
      name: 'sumAsync',
      returnType: 'Future<long>',
      order: [1, 0],
      names: { 0: 'x', 1: 'y' },
    }),
  );
  assert.equal(sites.length, 1, 'the awaited call is detected, the await is not a declaration');
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const output = applyEdits(text, plan.edits);
  assert.ok(output.includes('Future<long> sumAsync(int y, int x) async {'));
  assert.ok(output.includes('await sumAsync(2, 1);'));
  assert.ok(output.includes('Stream<int> gen(int a) async*'));
});

test('Dart arrow bodies, parameter groups, constructors and typedefs fail closed', () => {
  const nth = (text, needle, occurrence = 0) => {
    let index = -1;
    for (let i = 0; i <= occurrence; i++) {
      index = text.indexOf(needle, index + 1);
      assert.ok(index >= 0, `needle not found: ${needle} #${occurrence}`);
    }
    return index;
  };
  const rejected = (text, needle, occurrence = 0, label = needle) => {
    const analysis = analyzeText(text, nth(text, needle, occurrence), 'dart');
    assert.equal(analysis.ok, false, `${label}: expected rejection`);
    assert.equal(analysis.code, 'not-a-function', `${label}: ${analysis.code}`);
  };

  // Arrow expression bodies (`=>`) must not become editable declarations.
  const arrowClass =
    'class A { int twice(int x) => x * 2; int other() { return twice(3); } }';
  rejected(arrowClass, 'twice', 0, 'arrow method');
  rejected(arrowClass, 'twice', 1, 'call to arrow method');
  rejected('int twice(int x) => x * 2;', 'twice', 0, 'top-level arrow function');
  rejected('Future<int> f() async => 1;', 'f', 0, 'async arrow function');
  rejected('int f(int a, [int b]) => a;', 'f', 0, 'arrow with optional group');
  rejected('int get value => 1;', 'value', 0, 'getter arrow');

  // Named parameter groups `{...}`, optional positional groups `[...]`, and
  // nested function types using them are rejected as a whole.
  rejected(
    'Future<int> fetch(int a, {int? b}) async { return a; }',
    'fetch',
    0,
    'named parameter group',
  );
  rejected('int fetch(int a, [int b = 2]) { return a; }', 'fetch', 0, 'optional positional group');
  rejected('int f({required int a}) { return a; }', 'f', 0, 'only named group');
  rejected('void f(void cb({int? x})) {}', 'f', 0, 'nested optional group in function type');

  // Constructors (named, unnamed, const, factory, external) are not functions.
  rejected('class A { factory A.make(int x) { return A._(); } }', 'make', 0, 'factory named');
  rejected('class A { factory A(int x) { return A._(); } }', 'A(', 0, 'factory unnamed');
  rejected('class A { A.named(int x) { } }', 'named', 0, 'named constructor');
  rejected('class A { const A.named(int x); }', 'named', 0, 'const named constructor');
  rejected('class A { const A(int x); }', 'A(', 0, 'const unnamed constructor');
  rejected('class A { external A.named(int x); }', 'named', 0, 'external named constructor');
  rejected('class A { A(int x) { } }', 'A(', 0, 'unnamed constructor');
  rejected('class A { A(this.x); int x = 0; }', 'A(', 0, 'field-initializing constructor');

  // New-style typedefs and other Dart-only declaration heads.
  rejected('typedef Callback = void Function(int x);', 'Function', 0, 'typedef Function head');
  rejected('typedef Callback = void Function(int x);', 'Callback', 0, 'typedef alias name');
  rejected('void set value(int x) {}', 'value', 0, 'setter');
  rejected('external int foo(int x);', 'foo', 0, 'external function');
  rejected('abstract int foo(int x);', 'foo', 0, 'abstract method');
  rejected('@override int foo(int x) { return x; }', 'foo', 0, 'annotated method');

  // The supported block-bodied async variants stay editable.
  for (const [text, needle, expectedReturn] of [
    ['Future<int> addAsync(int a, int b) async { return a + b; }', 'addAsync', 'Future<int>'],
    ['Stream<int> gen(int a) async* { yield a; }', 'gen', 'Stream<int>'],
    ['Iterable<int> gen2(int a) sync* { yield a; }', 'gen2', 'Iterable<int>'],
    ['class A { static int foo(int x) { return x; } }', 'foo', 'int'],
    ['T id<T>(T x) { return x; }', 'id', 'T'],
  ]) {
    const analysis = mustAnalyze(text, needle, 'dart');
    assert.equal(analysis.model.returnType.text, expectedReturn, text);
  }
});

test('Java/C# type declarations, primary constructors and destructors fail closed', () => {
  const nth = (text, needle, occurrence = 0) => {
    let index = -1;
    for (let i = 0; i <= occurrence; i++) {
      index = text.indexOf(needle, index + 1);
      assert.ok(index >= 0, `needle not found: ${needle} #${occurrence}`);
    }
    return index;
  };
  const rejected = (langId, text, needle, occurrence = 0, label = needle) => {
    const analysis = analyzeText(text, nth(text, needle, occurrence), langId);
    assert.equal(analysis.ok, false, `${langId} ${label}: expected rejection`);
    assert.equal(analysis.code, 'not-a-function', `${langId} ${label}: ${analysis.code}`);
  };

  // Java type declarations with a parenthesised header (records in particular).
  rejected('java', 'public record Point(int x, int y) { }', 'Point', 0, 'record');
  rejected('java', '@Deprecated public record R(int x) { }', 'R', 0, 'annotated record');
  rejected('java', 'class Outer { record Inner(int x) { } }', 'Inner', 0, 'nested record');
  rejected('java', 'public enum E(int x) { A(1); }', 'E', 0, 'enum header');
  rejected('java', 'public interface I(int x) { }', 'I', 0, 'interface header');
  rejected('java', 'public class C(int x) { }', 'C', 0, 'class header');
  rejected('java', 'record R(int x) { R { } }', 'R(', 0, 'compact record constructor');

  // C# records, primary constructors, delegates and destructors.
  rejected('csharp', 'public record Point(int X, int Y);', 'Point', 0, 'record');
  rejected('csharp', 'public record struct Point(int X);', 'Point', 0, 'record struct');
  rejected('csharp', 'namespace N { public record class Point(int X); }', 'Point', 0, 'nested record class');
  rejected('csharp', 'public class Foo(int x) { }', 'Foo', 0, 'class primary constructor');
  rejected('csharp', 'public struct S(int x) { }', 'S', 0, 'struct primary constructor');
  rejected('csharp', 'file class Foo(int x) { }', 'Foo', 0, 'file class primary constructor');
  rejected('csharp', 'public interface I(int x) { }', 'I', 0, 'interface header');
  rejected('csharp', 'public enum E(int x) { A }', 'E', 0, 'enum header');
  rejected('csharp', 'public delegate int Handler(int x);', 'Handler', 0, 'delegate');
  rejected('csharp', 'public delegate TResult Func<in T, out TResult>(T arg);', 'Func', 0, 'generic delegate');
  rejected('csharp', 'public class A { ~A() { } }', 'A(', 0, 'destructor');
  rejected('csharp', 'public class A : IFoo { public int IFoo.Bar(int x) { return x; } }', 'Bar', 0, 'explicit interface implementation');
  rejected('csharp', 'public class A { void Use() { obj.Foo(1); } }', 'Foo', 0, 'member call is not a declaration');
  rejected('java', 'class A { void use() { obj.foo(1); } }', 'foo', 0, 'member call is not a declaration');
  rejected('dart', 'class A { void use() { obj.foo(1); } }', 'foo', 0, 'member call is not a declaration');

  // Normal methods in these languages remain editable.
  const java = mustAnalyze('public record Point(int x, int y) { public int record(int v) { return v; } }', 'int record', 'java');
  assert.equal(java.model.name, 'record');
  assert.equal(java.model.returnType.text, 'int');
  const csharp = mustAnalyze('public record Point(int X); public class Svc { public int Value(int v) { return v; } }', 'int Value', 'csharp');
  assert.equal(csharp.model.name, 'Value');
  assert.equal(csharp.model.returnType.text, 'int');
});

test('rejects constructor initializer tails, enum constants, assert calls and parenthesised initializers', () => {
  const rejected = (langId, text, offset, label) => {
    const analysis = analyzeText(text, offset, langId);
    assert.equal(analysis.ok, false, `${label}: expected rejection`);
    assert.equal(analysis.code, 'not-a-function', `${label}: ${analysis.code}`);
  };

  // C++ constructor initializer list tail and member-initializer pseudo decls.
  const ctor = 'Foo::Foo(int a) : x(a), y(0) {}';
  rejected('cpp', ctor, ctor.indexOf('y(0)'), 'constructor initializer tail');
  const ctorOk = analyzeText(ctor, ctor.indexOf('Foo(int'), 'cpp');
  assert.equal(ctorOk.ok, true, ctorOk.message);
  assert.equal(ctorOk.model.name, 'Foo');
  assert.equal(ctorOk.model.qualifier, 'Foo::');
  assert.equal(ctorOk.model.syntax, 'constructor');
  assert.equal(ctorOk.model.returnType.text, '');
  assert.deepEqual(ctorOk.model.params.map((param) => param.name), ['a']);
  const nestedCtor = 'ns::Foo::Foo(int a) : x(a) {}';
  const nestedOk = analyzeText(nestedCtor, nestedCtor.indexOf('Foo(int'), 'cpp');
  assert.equal(nestedOk.ok, true, nestedOk.message);
  assert.equal(nestedOk.model.qualifier, 'ns::Foo::');
  assert.equal(nestedOk.model.syntax, 'constructor');

  // Qualified calls are not constructors when the last segment differs from
  // the function name; real qualified declarations and calls still resolve.
  rejected('cpp', 'void use() { Math::add(5, 6); }', 'void use() { Math::add(5, 6); }'.indexOf('add('), 'qualified static call');
  rejected('cpp', 'void use() { ns::func(5, 6); }', 'void use() { ns::func(5, 6); }'.indexOf('func('), 'qualified ns call');
  const mathText = [
    'int Math::add(int a, int b) { return a + b; }',
    'void use() { int x = Math::add(5, 6); }',
    '',
  ].join('\n');
  const mathDecl = analyzeText(mathText, mathText.indexOf('add('), 'cpp');
  assert.equal(mathDecl.ok, true, mathDecl.message);
  assert.equal(mathDecl.model.qualifier, 'Math::');
  assert.equal(mathDecl.model.returnType.text, 'int');
  const callOffset = mathText.lastIndexOf('add(');
  const mathCall = analyzeText(mathText, callOffset, 'cpp');
  assert.equal(mathCall.ok, true, mathCall.message);
  assert.equal(mathCall.fromCallSite, true);
  assert.equal(mathCall.model.qualifier, 'Math::');
  assert.equal(mathCall.model.nameStart, mathText.indexOf('add('));
  assert.ok(
    findCallSites(mathText, mathDecl.mask, mathDecl.info, mathDecl.model, mathDecl.declarations)
      .some((site) => site.callText === 'add(5, 6)'),
    'the qualified call is a real call site of the declaration',
  );

  // Java enum constants (with and without constant bodies) are not functions,
  // while methods inside the enum remain editable.
  const javaEnum = 'public enum Size { SMALL(10), LARGE(20); public int code() { return 1; } }';
  rejected('java', javaEnum, javaEnum.indexOf('LARGE'), 'java enum constant');
  const javaEnumMethod = analyzeText(javaEnum, javaEnum.indexOf('code('), 'java');
  assert.equal(javaEnumMethod.ok, true, javaEnumMethod.message);
  assert.equal(javaEnumMethod.model.name, 'code');
  const javaOp = 'public enum Op { ADD("+") { int f() { return 1; } }, SUB("-") { int f() { return 2; } }; }';
  rejected('java', javaOp, javaOp.indexOf('SUB('), 'java enum constant with body');

  // Dart enhanced enum values are not functions either.
  const dartEnum =
    'enum Color { red(255, 0, 0), green(0, 255, 0), blue(0, 0, 255); final int r; const Color(this.r, int g, int b); int value() { return r; } }';
  rejected('dart', dartEnum, dartEnum.indexOf('blue('), 'dart enhanced enum value');
  const dartEnumMethod = analyzeText(dartEnum, dartEnum.indexOf('value('), 'dart');
  assert.equal(dartEnumMethod.ok, true, dartEnumMethod.message);
  assert.equal(dartEnumMethod.model.name, 'value');

  // Java `assert check(1);` must not become a declaration; static_assert in
  // C++ stays protected by the existing keyword guard and valid methods remain.
  const javaAssert = 'public class A { void f(boolean x) { assert check(1); } }';
  rejected('java', javaAssert, javaAssert.indexOf('check('), 'java assert call');
  assert.equal(analyzeText(javaAssert, javaAssert.indexOf('f('), 'java').ok, true);
  const cppStaticAssert = 'void f() { static_assert(check(1)); }';
  rejected('cpp', cppStaticAssert, cppStaticAssert.indexOf('check('), 'static_assert call');
  const cppAssertName = 'int assertValue(int x) { return x; }';
  assert.equal(analyzeText(cppAssertName, cppAssertName.indexOf('assertValue'), 'cpp').ok, true);

  // C++ variable brace/paren initializers with literal or expression arguments
  // are rejected; syntactically ambiguous `Widget w(x)` stays documented.
  for (const statement of [
    'ns::Widget w(1, 2);',
    'Widget w(1, 2);',
    'Widget w("x");',
    'Widget w(true);',
    'Widget w(a + b);',
    'Widget w(a - b);',
  ]) {
    const source = `void use() { ${statement} }`;
    rejected('cpp', source, source.indexOf('w('), `initializer ${statement}`);
  }
  const literalFrom = 'std::vector<int> v(10);';
  rejected('cpp', `void use() { ${literalFrom} }`, `void use() { ${literalFrom} }`.indexOf('v('), 'vector variable initializer');
  const ambiguous = 'void use() { Widget w(x); }';
  assert.equal(
    analyzeText(ambiguous, ambiguous.indexOf('w('), 'cpp').ok,
    true,
    'Widget w(x) is intentionally indistinguishable from a prototype',
  );
  // Valid unnamed parameters (function pointers, arrays, template non-type
  // arguments) are not mistaken for expressions.
  const validUnnamed = 'void f(int [3]); void g(std::array<int, 1 + 2>); void h(void (*)(int));';
  assert.equal(analyzeText(validUnnamed, validUnnamed.indexOf('f('), 'cpp').ok, true);
  assert.equal(analyzeText(validUnnamed, validUnnamed.indexOf('g('), 'cpp').ok, true);
  assert.equal(analyzeText(validUnnamed, validUnnamed.indexOf('h('), 'cpp').ok, true);

  // listDeclarations / QuickPick candidates exclude the pseudo declarations.
  const polluted = [
    '#include <string>',
    'struct Foo { Foo(int len); const char* desc() const { return ""; } };',
    'Foo::Foo(int len) : len_(len), b_(0) {}',
    'ns::Widget w(1, 2);',
    'std::vector<int> items(10);',
    'int real(int x) { return x; }',
    '',
  ].join('\n');
  const listed = listDeclarations(polluted, classifyCode(polluted, 'cpp'), langInfo('cpp'));
  const names = listed.map((decl) => decl.name);
  assert.ok(names.includes('desc'));
  assert.ok(names.includes('real'));
  assert.ok(!names.includes('len_'), `unexpected len_: ${names.join(',')}`);
  assert.ok(!names.includes('b_'), `unexpected b_: ${names.join(',')}`);
  assert.ok(!names.includes('w'), `unexpected w: ${names.join(',')}`);
  assert.ok(!names.includes('items'), `unexpected items: ${names.join(',')}`);
});

test('template class qualifiers and out-of-line definitions stay editable', () => {
  const text = [
    'template <typename T>',
    'int Box<T>::get(int i) { return i; }',
    'template <typename T>',
    'Box<T>::Box(int i) : value(i) {}',
    'void use() { Box<int> b; int v = b.get(3); }',
    '',
  ].join('\n');
  const getOffset = text.indexOf('get(int');
  const get = analyzeText(text, getOffset, 'cpp');
  assert.equal(get.ok, true, get.message);
  assert.equal(get.model.name, 'get');
  assert.equal(get.model.qualifier, 'Box<T>::');
  assert.equal(get.model.returnType.text, 'int');
  assert.deepEqual(get.model.params.map((param) => param.name), ['i']);

  const nestedTemplate = 'template <typename T> int ns::Box<std::vector<T>>::get(int i) { return i; }';
  const nested = analyzeText(nestedTemplate, nestedTemplate.indexOf('get(int'), 'cpp');
  assert.equal(nested.ok, true, nested.message);
  assert.equal(nested.model.qualifier, 'ns::Box<std::vector<T>>::');
  assert.equal(nested.model.returnType.text, 'int');

  const ctorOffset = text.indexOf('Box(int') ;
  const ctor = analyzeText(text, ctorOffset, 'cpp');
  assert.equal(ctor.ok, true, ctor.message);
  assert.equal(ctor.model.qualifier, 'Box<T>::');
  assert.equal(ctor.model.syntax, 'constructor');

  const { plan } = planFor(text, 'int Box<T>::get', 'cpp', (model) =>
    edited(model, {
      name: 'valueAt',
      returnType: 'long',
      types: { 0: 'long' },
      names: { 0: 'index' },
    }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const output = applyEdits(text, plan.edits);
  assert.ok(output.includes('long Box<T>::valueAt(long index) { return index; }'));
  assert.ok(output.includes('b.valueAt(3)'));
});

test('calls inside one overload body resolve to the sibling overload matching arity', () => {
  const text = [
    'int log(int x);',
    'int log(int x, int y) {',
    '  return log(x);',
    '}',
    '',
  ].join('\n');
  const callOffset = text.lastIndexOf('log(x)');
  const call = analyzeText(text, callOffset, 'cpp');
  assert.equal(call.ok, true, call.message);
  assert.equal(call.fromCallSite, true);
  assert.equal(call.model.params.length, 1, 'arity wins over the enclosing body');
  assert.equal(call.model.nameStart, text.indexOf('log'));
  assert.equal(call.model.kind, 'declaration');

  // A call that matches no overload arity still falls back to the enclosing
  // body declaration instead of losing context.
  const fallback = [
    'int log(int x);',
    'int log(int x, int y) {',
    '  return log(x, y, 1);',
    '}',
    '',
  ].join('\n');
  const fallbackCall = analyzeText(fallback, fallback.lastIndexOf('log(x, y, 1)'), 'cpp');
  assert.equal(fallbackCall.ok, true, fallbackCall.message);
  assert.equal(fallbackCall.fromCallSite, true);
  assert.equal(fallbackCall.model.params.length, 2);
});

test('Dart top-level arrows and Java/C# cast prefixes fail closed', () => {
  const rejected = (langId, text, offset, label) => {
    const analysis = analyzeText(text, offset, langId);
    assert.equal(analysis.ok, false, `${label}: expected rejection`);
    assert.equal(analysis.code, 'not-a-function', `${label}: ${analysis.code}`);
  };

  // Dart top-level arrow function: the call inside the arrow body must not
  // inherit `int twice(int x) =>` as a return type.
  const dartArrowOnly = 'int twice(int x) => helper(x);\n';
  const pseudoCall = analyzeText(dartArrowOnly, dartArrowOnly.indexOf('helper(x)'), 'dart');
  assert.equal(pseudoCall.ok, false, 'arrow-body call without a real helper declaration is rejected');
  assert.equal(pseudoCall.code, 'not-a-function');
  const dart = 'int twice(int x) => helper(x);\nint helper(int y) { return y * 2; }\n';
  const dartInfo = langInfo('dart');
  const dartDecls = listDeclarations(dart, classifyCode(dart, dartInfo.family), dartInfo);
  assert.deepEqual(
    dartDecls.map((decl) => [decl.name, decl.returnType.text]),
    [['helper', 'int']],
    'the arrow body pseudo declaration is not listed',
  );
  const realHelper = analyzeText(dart, dart.indexOf('helper(int y)'), 'dart');
  assert.equal(realHelper.ok, true, realHelper.message);
  assert.equal(realHelper.model.name, 'helper');
  assert.equal(realHelper.model.returnType.text, 'int');
  // With a real helper declaration present, the call resolves to it through
  // normal call-site analysis (never to a pseudo `=>` declaration).
  const resolvedCall = analyzeText(dart, dart.indexOf('helper(x)'), 'dart');
  assert.equal(resolvedCall.ok, true, resolvedCall.message);
  assert.equal(resolvedCall.fromCallSite, true);
  assert.equal(resolvedCall.model.returnType.text, 'int');
  assert.equal(resolvedCall.model.nameStart, dart.indexOf('helper(int y)'));
  const dartAsync = 'Future<int> f() async => helper(1);\n';
  rejected('dart', dartAsync, dartAsync.indexOf('helper(1)'), 'async top-level arrow body');

  // Java cast expressions `(Foo) create()` / `(Foo) make(1)` are not declarations.
  const javaCasts = [
    ['public class A { void f() { Foo x = (Foo) create(); } }', 'create('],
    ['public class A { void f() { (Foo) make(1); } }', 'make('],
  ];
  for (const [text, needle] of javaCasts) {
    rejected('java', text, text.indexOf(needle), `java cast ${needle}`);
    const javaInfo = langInfo('java');
    const names = listDeclarations(text, classifyCode(text, javaInfo.family), javaInfo).map(
      (decl) => decl.name,
    );
    assert.ok(names.includes('f'), `normal method stays listed: ${names.join(',')}`);
    assert.ok(!names.includes(needle.slice(0, -1)), `cast pseudo declaration leaked: ${names.join(',')}`);
  }
  const javaValid = 'public class A { @Deprecated @SuppressWarnings("x") @Anno(value = 3) public Foo create(int a) { return null; } }';
  const javaOk = analyzeText(javaValid, javaValid.indexOf('create('), 'java');
  assert.equal(javaOk.ok, true, javaOk.message);
  assert.equal(javaOk.model.returnType.text, 'Foo');
  assert.equal(javaOk.model.params[0].name, 'a');

  // C# single-group cast prefixes are rejected; tuple return types (which
  // contain a comma, possibly across lines) and normal methods stay editable.
  const csCastText = 'public class A { void f() { var x = (Foo)Bar(1); } }';
  rejected('csharp', csCastText, csCastText.indexOf('Bar('), 'csharp cast');
  const csharpInfo = langInfo('csharp');
  const csNames = listDeclarations(
    csCastText,
    classifyCode(csCastText, csharpInfo.family),
    csharpInfo,
  ).map((decl) => decl.name);
  assert.ok(csNames.includes('f'));
  assert.ok(!csNames.includes('Bar'), `cast pseudo declaration leaked: ${csNames.join(',')}`);

  const csTuples = [
    ['public class A { (int, int) Pair() { return (1, 2); } }', 'Pair(', '(int, int)'],
    ['public class A { (int, string, bool) Triple() { return (1, "", true); } }', 'Triple(', '(int, string, bool)'],
    ['public class A { (int X, string Y) Named() { return (1, ""); } }', 'Named(', '(int X, string Y)'],
    ['public class A { public (int,\n    string) Multi() { return (1, ""); } }', 'Multi(', '(int'],
  ];
  for (const [text, needle, expectedReturn] of csTuples) {
    const analysis = analyzeText(text, text.indexOf(needle), 'csharp');
    assert.equal(analysis.ok, true, `${needle}: ${analysis.message || analysis.code}`);
    assert.ok(
      analysis.model.returnType.text.startsWith(expectedReturn),
      `${needle}: return type ${JSON.stringify(analysis.model.returnType.text)}`,
    );
  }
  const csValid = 'public class A { [Obsolete("x")] public int Add(int a) { return a; } }';
  const csOk = analyzeText(csValid, csValid.indexOf('Add('), 'csharp');
  assert.equal(csOk.ok, true, csOk.message);
  assert.equal(csOk.model.returnType.text, 'int');
});

test('Java/C# cast contexts fail structurally while C# tuple return types stay editable', () => {
  const rejected = (langId, text, offset, label) => {
    const analysis = analyzeText(text, offset, langId);
    assert.equal(analysis.ok, false, `${label}: expected rejection`);
    assert.equal(analysis.code, 'not-a-function', `${label}: ${analysis.code}`);
  };

  // ---- Java: any parenthesis in the stripped return-type prefix is a cast/expression.
  for (const [text, needle, label] of [
    ['public class A { void f() { int x = base + (int) foo(1); } }', 'foo(', 'compound cast'],
    ['public class A { void f() { Foo x = (Foo) g(); } }', 'g(', 'cast in initializer'],
    ['public class A { void f() { int x = c ? (Foo) g() : b; } }', 'g(', 'ternary cast'],
    ['public class A { void f() { Object x = (List<String>) get(1); } }', 'get(', 'generic cast'],
  ]) {
    rejected('java', text, text.indexOf(needle), label);
    const info = langInfo('java');
    const names = listDeclarations(text, classifyCode(text, info.family), info).map((decl) => decl.name);
    assert.ok(!names.includes(needle.slice(0, -1)), `${label}: pseudo declaration leaked: ${names.join(',')}`);
  }

  // With a real `foo` declaration, the same cast-context call resolves to it
  // through normal call-site analysis and only one `foo` is listed.
  const javaReal =
    'public class A { Foo foo(int a) { return null; } void f() { int x = base + (int) foo(1); } }';
  const javaCall = analyzeText(javaReal, javaReal.lastIndexOf('foo('), 'java');
  assert.equal(javaCall.ok, true, javaCall.message);
  assert.equal(javaCall.fromCallSite, true);
  assert.equal(javaCall.model.returnType.text, 'Foo');
  assert.equal(javaCall.model.nameStart, javaReal.indexOf('foo(int a)'));
  const javaInfo = langInfo('java');
  const javaFooDecls = listDeclarations(javaReal, classifyCode(javaReal, javaInfo.family), javaInfo).filter(
    (decl) => decl.name === 'foo',
  );
  assert.deepEqual(javaFooDecls.map((decl) => decl.returnType.text), ['Foo']);

  // Java ternary cast with a real method `f`: call resolves to f, no pseudo row.
  const javaTern = 'public class A { void f() { int x = c ? (Foo) f() : b; } }';
  const ternCall = analyzeText(javaTern, javaTern.lastIndexOf('f('), 'java');
  assert.equal(ternCall.ok, true, ternCall.message);
  assert.equal(ternCall.fromCallSite, true);
  assert.equal(ternCall.model.returnType.text, 'void');
  const javaTernDecls = listDeclarations(javaTern, classifyCode(javaTern, javaInfo.family), javaInfo);
  assert.deepEqual(javaTernDecls.map((decl) => [decl.name, decl.returnType.text]), [['f', 'void']]);

  // Java positives: annotations containing parentheses are stripped first.
  const javaKeep =
    'public class A { @Anno(x = (1 + 2)) Foo create(int a) { return null; } @Anno(value = 3) public List<String> names(Map<String, Integer> m) { return null; } }';
  const create = analyzeText(javaKeep, javaKeep.indexOf('create('), 'java');
  assert.equal(create.ok, true, create.message);
  assert.equal(create.model.returnType.text, 'Foo');
  assert.equal(create.model.params[0].name, 'a');
  const names = analyzeText(javaKeep, javaKeep.indexOf('names('), 'java');
  assert.equal(names.ok, true, names.message);
  assert.equal(names.model.returnType.text, 'List<String>');

  // ---- C#: structural tuple vs cast classification.
  const csCases = [
    ['public class A { void f() { int x = count + (int)Compute(3); } }', 'Compute(', 'compound cast'],
    ['public class A { void f() { var x = (Dictionary<int, string>)GetMap(1); } }', 'GetMap(', 'generic cast with comma'],
    ['public class A { void f() { var x = (ValueTuple<int, int>)Make(1); } }', 'Make(', 'ValueTuple cast'],
    ['public class A { void f() { var x = ((int, int))Get(1); } }', 'Get(', 'double-parenthesised cast'],
    ['public class A { void f() { var x = (Foo)Bar(1) + Other(2); } }', 'Bar(', 'cast + call left'],
    ['public class A { void f() { var x = (Foo)Bar(1) + Other(2); } }', 'Other(', 'cast + call right'],
    ['public class A { void f() { var x = c ? (Foo)Bar(1) : b; } }', 'Bar(', 'ternary cast'],
  ];
  const csInfo = langInfo('csharp');
  for (const [text, needle, label] of csCases) {
    rejected('csharp', text, text.indexOf(needle), label);
    const names = listDeclarations(text, classifyCode(text, csInfo.family), csInfo).map((decl) => decl.name);
    assert.ok(!names.includes(needle.slice(0, -1)), `${label}: pseudo declaration leaked: ${names.join(',')}`);
  }
  const csBadCombined =
    'public class A { void f() { int x = count + (int)Compute(3); var m = (Dictionary<int, string>)GetMap(1); var v = (ValueTuple<int, int>)Make(1); var t = ((int, int))Get(1); var b = (Foo)Bar(1) + Other(2); var c = c ? (Foo)Bar(1) : d; } }';
  assert.deepEqual(
    listDeclarations(csBadCombined, classifyCode(csBadCombined, csInfo.family), csInfo).map(
      (decl) => decl.name,
    ),
    ['f'],
    'only the real method is listed; no cast pseudo declarations',
  );
  const csReal =
    'public class A { int Compute(int x) { return x; } void f() { int x = count + (int)Compute(3); } }';
  const csCall = analyzeText(csReal, csReal.lastIndexOf('Compute('), 'csharp');
  assert.equal(csCall.ok, true, csCall.message);
  assert.equal(csCall.fromCallSite, true);
  assert.equal(csCall.model.returnType.text, 'int');
  assert.equal(csCall.model.nameStart, csReal.indexOf('Compute(int x)'));
  const csComputeDecls = listDeclarations(csReal, classifyCode(csReal, csInfo.family), csInfo).filter(
    (decl) => decl.name === 'Compute',
  );
  assert.deepEqual(csComputeDecls.map((decl) => decl.returnType.text), ['int']);

  // C# tuple positives: multi-element, named, multiline, nested, generic
  // elements, and tuples inside generic return types.
  const csTuples = [
    ['public class A { (int, int) Pair() { return (1, 2); } }', 'Pair(', '(int, int)'],
    ['public class A { (int, string, bool) Triple() { return (1, "", true); } }', 'Triple(', '(int, string, bool)'],
    ['public class A { (int Id, string Name) Named() { return (1, ""); } }', 'Named(', '(int Id, string Name)'],
    ['public class A {\n (int,\n string) Multi() { return (1, ""); }\n}', 'Multi(', '(int,\n string)'],
    ['public class A { ((int, int), string) Nested() { return ((1, 2), ""); } }', 'Nested(', '((int, int), string)'],
    ['public class A { (Dictionary<int, string>, List<int>) Mixed() { return (null, null); } }', 'Mixed(', '(Dictionary<int, string>, List<int>)'],
    ['public class A { Task<(int, int)> AsyncPair() { return null; } }', 'AsyncPair(', 'Task<(int, int)>'],
  ];
  for (const [text, needle, expectedReturn] of csTuples) {
    const analysis = analyzeText(text, text.indexOf(needle), 'csharp');
    assert.equal(analysis.ok, true, `${needle}: ${analysis.message || analysis.code}`);
    assert.equal(analysis.model.returnType.text, expectedReturn, needle);
  }

  const tupleText =
    'public class A { public (int, int) Pair(int a) { return (a, a); } public void Use() { var p = Pair(1); } }';
  const tuplePlan = planFor(tupleText, '(int, int) Pair', 'csharp', (model) =>
    edited(model, { name: 'MakePair', returnType: '(long, long)', names: { 0: 'v' } }),
  ).plan;
  assert.equal(tuplePlan.ok, true, JSON.stringify(tuplePlan.errors));
  const tupleOutput = applyEdits(tupleText, tuplePlan.edits);
  assert.ok(tupleOutput.includes('public (long, long) MakePair(int v) { return (v, v); }'));
  assert.ok(tupleOutput.includes('var p = MakePair(1);'));

  const taskTupleText =
    'public class A { public Task<(int, int)> PairAsync(int x) { return null; } public void Use() { var t = PairAsync(1); } }';
  const taskTuplePlan = planFor(taskTupleText, 'Task<(int, int)> PairAsync', 'csharp', (model) =>
    edited(model, { name: 'MakeAsync', returnType: 'Task<(long, long)>', names: { 0: 'value' } }),
  ).plan;
  assert.equal(taskTuplePlan.ok, true, JSON.stringify(taskTuplePlan.errors));
  const taskTupleOutput = applyEdits(taskTupleText, taskTuplePlan.edits);
  assert.ok(taskTupleOutput.includes('public Task<(long, long)> MakeAsync(int value) { return null; }'));
  assert.ok(taskTupleOutput.includes('var t = MakeAsync(1);'));

  const csKeep =
    'public class A { [Obsolete] public Task<int> AddAsync(int a, int b = 1) { return null; } public Dictionary<int, string> Map(int a) { return null; } }';
  const addAsync = analyzeText(csKeep, csKeep.indexOf('AddAsync('), 'csharp');
  assert.equal(addAsync.ok, true, addAsync.message);
  assert.equal(addAsync.model.returnType.text, 'Task<int>');
  assert.equal(addAsync.model.params[1].defaultValue, '1');
  const map = analyzeText(csKeep, csKeep.indexOf('Map('), 'csharp');
  assert.equal(map.ok, true, map.message);
  assert.equal(map.model.returnType.text, 'Dictionary<int, string>');
});

test('listDeclarations enumerates parseable declarations in source order', () => {
  const source = [
    'int combine(int a, int b);',
    'int combine(int a, int b) { return a - b; }',
    'int combine(int a) { return a; }',
    'static const char* label() { return "x"; }',
    '// int fake(int x);',
    '',
  ].join('\n');
  const mask = classifyCode(source, 'cpp');
  const declarations = listDeclarations(source, mask, langInfo('cpp'));
  assert.deepEqual(
    declarations.map((decl) => [decl.name, decl.kind, decl.params.length]),
    [
      ['combine', 'declaration', 2],
      ['combine', 'definition', 2],
      ['combine', 'definition', 1],
      ['label', 'definition', 0],
    ],
  );
  assert.deepEqual(
    declarations.map((decl) => decl.nameStart),
    [...declarations.map((decl) => decl.nameStart)].sort((a, b) => a - b),
    'source order',
  );
  assert.equal(declarations[3].returnType.text, 'const char*');

  const ts = [
    'export function alpha(x: number): number { return x; }',
    'const beta = (y: number): number => y;',
    'function gamma() {}',
    'const notFunction = 1;',
    '',
  ].join('\n');
  assert.deepEqual(
    listDeclarations(ts, classifyCode(ts, 'ts'), langInfo('typescript')).map((decl) => decl.name),
    ['alpha', 'beta', 'gamma'],
  );

  const foreign = 'fn add(a: i32, b: i32) -> i32 { a + b }\n';
  assert.deepEqual(
    listDeclarations(foreign, classifyCode(foreign, 'generic'), langInfo('rust')),
    [],
  );
});

/* ------------------------------------------------------------------ */
/* Python support (v0.8.0)                                             */
/* ------------------------------------------------------------------ */

test('Python lexer: # comments, disabled C-style comments and prefixed/triple strings', () => {
  const text = [
    'f = 0',
    '# top comment',
    'x = 1 // 2',
    'y = 3 /* 4 */',
    's = r"a\\"b" + c',
    't = f"{x}"',
    "u = RB'raw'",
    'v = F\'\'\'line1',
    'line2\'\'\'',
    "w = 'escaped \\' # not comment' # tail",
    'unclosed = "to eof',
    'never = code',
  ].join('\n');
  const mask = classifyCode(text, 'py');

  assert.equal(mask[text.indexOf('f = 0')], KIND.CODE, 'plain f variable stays code');
  const topComment = text.indexOf('# top comment');
  assert.equal(mask[topComment], KIND.COMMENT);
  assert.notEqual(mask[text.indexOf('top comment', topComment + 1)], KIND.CODE);
  assert.equal(mask[text.indexOf('x = 1')], KIND.CODE);

  const slash = text.indexOf('// 2');
  assert.equal(mask[slash], KIND.CODE, '// is not a Python comment');
  assert.equal(mask[slash + 1], KIND.CODE);
  const block = text.indexOf('/* 4 */');
  assert.equal(mask[block], KIND.CODE, '/* is not a Python comment');
  assert.equal(mask[block + 1], KIND.CODE);

  const rawPrefix = text.indexOf('r"a');
  const rawQuote = rawPrefix + 1;
  assert.equal(mask[rawPrefix], KIND.STRING, 'r prefix belongs to the string');
  assert.equal(mask[rawQuote], KIND.STRING);
  assert.equal(mask[text.indexOf('+ c', rawQuote)], KIND.CODE, 'raw string ends after escaped quote');

  const fString = text.indexOf('f"{x}"');
  assert.equal(mask[fString], KIND.STRING, 'f prefix is part of the string');
  assert.equal(mask[text.indexOf('{x}', fString)], KIND.STRING, 'f-string stays a whole STRING');

  const rbPrefix = text.indexOf("RB'raw'");
  assert.equal(mask[rbPrefix], KIND.STRING);
  assert.equal(mask[rbPrefix + 1], KIND.STRING);
  assert.equal(mask[rbPrefix + 2], KIND.STRING);

  const tripleStart = text.indexOf("F'''");
  const tripleEnd = text.indexOf("line2'''") + "line2'''".length;
  assert.equal(mask[tripleStart], KIND.STRING);
  for (let i = tripleStart; i < tripleEnd; i++) {
    assert.notEqual(mask[i], KIND.CODE, `triple string char ${i} is not code`);
  }

  const escaped = text.indexOf("'escaped");
  const tailComment = text.indexOf('# tail');
  assert.equal(mask[escaped], KIND.STRING);
  assert.equal(mask[text.indexOf('# not comment')], KIND.STRING, '# inside a string is not a comment');
  assert.equal(mask[tailComment], KIND.COMMENT, '# after a string starts a comment');

  const unclosed = text.indexOf('unclosed = "to eof');
  const eofString = text.indexOf('"to eof');
  const unclosedLineEnd = text.indexOf('\n', eofString);
  for (let i = eofString; i < unclosedLineEnd; i++) {
    assert.equal(mask[i], KIND.STRING, 'unclosed single-line string runs to the line end');
  }
  assert.equal(mask[unclosedLineEnd], KIND.CODE, 'newline after an unclosed string is code');
  assert.equal(mask[unclosed], KIND.CODE);
  assert.equal(mask[text.indexOf('never = code')], KIND.CODE, 'next line is not swallowed');
});

test('Python lexer: unclosed single/double/prefixed strings stop at line end and next def parses', () => {
  const text = [
    'def helper(a):',
    '    return a',
    '',
    'msg = "oops',
    "tag = 'also oops",
    'raw = r"raw oops',
    'bytes = b\'bytes oops',
    'fstr = f"f oops',
    'def target(x: int) -> str:',
    '    return str(x)',
    '',
  ].join('\n');
  const mask = classifyCode(text, 'py');
  for (const opener of ['"oops', "'also oops", 'r"raw oops', "b'bytes oops", 'f"f oops']) {
    const start = text.indexOf(opener);
    assert.ok(start >= 0, opener);
    const prefixStart = opener[0] === '"' || opener[0] === "'" ? start : start;
    const lineEnd = text.indexOf('\n', start);
    for (let i = prefixStart; i < lineEnd; i++) {
      assert.equal(mask[i], KIND.STRING, `${opener} stops at line end`);
    }
    assert.equal(mask[lineEnd], KIND.CODE, `${opener} newline is code`);
  }
  assert.equal(mask[text.indexOf('def target')], KIND.CODE);
  assert.equal(mask[text.indexOf('    return str(x)')], KIND.CODE);

  const info = langInfo('python');
  const names = listDeclarations(text, mask, info).map((decl) => decl.name);
  assert.deepEqual(names, ['helper', 'target']);
  const target = analyze(text, 'def target', 'python');
  assert.equal(target.ok, true, target.message);
  assert.equal(target.model.name, 'target');
  assert.equal(target.model.returnType.text, 'str');

  // Triple-quoted strings still run to EOF when unclosed.
  const triple = 'def visible():\n    return 1\n\ns = """unclosed\ndef hidden():\n    pass\n';
  const tripleMask = classifyCode(triple, 'py');
  const tripleQuote = triple.indexOf('"""');
  for (let i = tripleQuote; i < triple.length; i++) {
    assert.equal(tripleMask[i], KIND.STRING, 'unclosed triple string runs to EOF');
  }
  assert.deepEqual(
    listDeclarations(triple, tripleMask, info).map((decl) => decl.name),
    ['visible'],
  );
});

test('Python lexer: backslash-continued single-line strings (plain and prefixed) span lines', () => {
  const text = [
    'a = "line one \\',
    'line two" + after',
    "b = r'raw one \\",
    "raw two' + tail",
    'c = 1',
    '',
  ].join('\n');
  const mask = classifyCode(text, 'py');
  const firstQuote = text.indexOf('"line one');
  const firstClose = text.indexOf('line two"') + 'line two"'.length;
  for (let i = firstQuote; i < firstClose; i++) {
    assert.equal(mask[i], KIND.STRING, 'escaped newline stays inside the string');
  }
  assert.equal(mask[text.indexOf('+ after')], KIND.CODE);
  assert.equal(mask[text.indexOf("r'raw one")], KIND.STRING);
  const rawClose = text.indexOf("raw two'") + "raw two'".length;
  for (let i = text.indexOf("r'raw one"); i < rawClose; i++) {
    assert.equal(mask[i], KIND.STRING, 'prefixed raw string follows the same continuation rule');
  }
  assert.equal(mask[text.indexOf('+ tail')], KIND.CODE);
  assert.equal(mask[text.indexOf('c = 1')], KIND.CODE);
});

test('Python lexer: single-line strings skip escaped quotes and prefixes are case-insensitive', () => {
  const text = 'a = b"x" + B"y" + u"z" + U"q" + br"r" + BR"r" + fr"f" + FR"f" + rf"g" + RF"g"\n';
  const mask = classifyCode(text, 'py');
  for (const prefix of ['b"x"', 'B"y"', 'u"z"', 'U"q"', 'br"r"', 'BR"r"', 'fr"f"', 'FR"f"', 'rf"g"', 'RF"g"']) {
    const index = text.indexOf(prefix);
    assert.equal(mask[index], KIND.STRING, `${prefix} prefix`);
    assert.equal(mask[index + prefix.indexOf('"')], KIND.STRING, `${prefix} quote`);
  }
  const raw = classifyCode('p = r"end\\\\" + q\n', 'py');
  const rawText = 'p = r"end\\\\" + q\n';
  const plus = rawText.indexOf('+ q');
  assert.equal(raw[plus], KIND.CODE, 'raw string closes at the unescaped quote');
});

test('Python parser: annotations, defaults, star parameters, return annotation and async head', () => {
  const text = [
    '@staticmethod',
    'async def fetch(a: int, plain, b: str = "x", *args: str, **kwargs) -> list[str]:',
    '    return [a]',
    '',
  ].join('\n');
  const model = mustAnalyze(text, 'def fetch', 'python').model;
  assert.equal(model.style, 'py');
  assert.equal(model.kind, 'definition');
  assert.equal(model.syntax, 'function');
  assert.equal(model.qualifier, '');
  assert.equal(model.headStart, text.indexOf('async'), 'head starts at async, not the decorator');
  assert.equal(model.headEnd, text.indexOf('-> list[str]:') + '-> list[str]:'.length);
  assert.equal(model.returnType.text, 'list[str]');
  assert.equal(model.returnTypePosition, 'after');
  assert.equal(
    text.slice(model.returnType.start, model.returnType.end),
    'list[str]',
    'return annotation excludes ->',
  );
  assert.equal(model.params.length, 5);
  assert.deepEqual(
    model.params.map((param) => [param.name, param.type, param.star, param.variadic, param.defaultValue]),
    [
      ['a', 'int', '', false, ''],
      ['plain', '', '', false, ''],
      ['b', 'str', '', false, '"x"'],
      ['args', 'str', '*', true, ''],
      ['kwargs', '', '**', true, ''],
    ],
  );
  for (const param of model.params) {
    assert.equal(param.mode, 'named');
    assert.equal(param.optional, false);
    assert.equal(param.nameInsertPos, param.nameStart);
    assert.equal(text.slice(param.declaratorStart, param.declaratorEnd), param.text.trim());
  }
  const plain = model.params[1];
  assert.equal(plain.typeStart, plain.nameEnd);
  assert.equal(plain.typeEnd, plain.nameEnd);
  const kwargs = model.params[4];
  assert.equal(kwargs.typeStart, kwargs.nameEnd);
  assert.equal(kwargs.typeEnd, kwargs.nameEnd);
  const args = model.params[3];
  assert.equal(text.slice(args.typeStart, args.typeEnd), 'str');
  assert.equal(model.bodyStart, text.indexOf('    return [a]'));
  assert.equal(model.bodyEnd, text.length);
});

test('Python parser: allowed decorators do not enter headStart; property accessors fail closed', () => {
  const allowed = '@classmethod\n@overload\ndef make(x: int) -> int:\n    return x\n';
  const okModel = mustAnalyze(allowed, 'def make', 'python').model;
  assert.equal(okModel.headStart, allowed.indexOf('def make'));
  assert.equal(okModel.qualifier, '');
  assert.equal(okModel.syntax, 'function');

  for (const decorator of [
    '@property',
    '@cached_property',
    '@functools.cached_property',
    '@value.setter',
    '@value.getter',
    '@value.deleter',
    '@property()',
  ]) {
    const source = `${decorator}\ndef value(self):\n    return 1\n`;
    const analysis = analyze(source, 'def value', 'python');
    assert.equal(analysis.ok, false, decorator);
    assert.equal(analysis.code, 'not-a-function', decorator);
    assert.match(analysis.message, /property/, decorator);
  }
});

test('Python parser: single-line, block, multiline-string and nested-bracket bodies', () => {
  const single = 'def f(a): return a  # comment\nnext = 1\n';
  const singleModel = mustAnalyze(single, 'def f', 'python').model;
  assert.equal(singleModel.bodyStart, single.indexOf('return a'));
  assert.equal(singleModel.bodyEnd, single.indexOf('\n'));

  const block = [
    'def outer(a):',
    '    """doc',
    '    (open',
    '    """',
    '',
    '    # comment',
    '    value = (',
    '        1 +',
    '        2',
    '    )',
    '    return value',
    'after = 1',
    '',
  ].join('\n');
  const blockModel = mustAnalyze(block, 'def outer', 'python').model;
  assert.equal(blockModel.bodyStart, block.indexOf('    """doc'));
  assert.equal(blockModel.bodyEnd, block.indexOf('after = 1'));
  assert.ok(block.slice(blockModel.bodyStart, blockModel.bodyEnd).includes('return value'));

  const commentOnly = 'def f():\n    # only comment\n\n    pass\n';
  const commentModel = mustAnalyze(commentOnly, 'def f', 'python').model;
  assert.equal(commentModel.bodyStart, commentOnly.indexOf('    pass'));
  assert.equal(commentModel.bodyEnd, commentOnly.length);
});

test('Python parser: malformed body indentation fails closed (tab/space mix and misaligned blocks)', () => {
  const info = langInfo('python');
  const cases = [
    ['tab/space mix', 'def f(a):\n\tx = a\n        y = a\n\treturn x\n'],
    ['unexpected indent in block', 'def f(a):\n  x = a\n   y = a\n  return x\n'],
    ['dedent to unknown nested level', 'def f(a):\n    if a:\n        x = a\n      y = a\n    return x\n'],
    ['tab/space alternate block lines', 'def f(a):\n    x = a\n\ty = a\n    return x\n'],
    ['missing indented suite', 'def f(a):\n    if a:\n    return 1\n'],
  ];
  for (const [label, text] of cases) {
    const mask = classifyCode(text, 'py');
    const offset = text.indexOf('def f') + 4;
    const analysis = analyzeText(text, offset, 'python');
    assert.equal(analysis.ok, false, label);
    assert.equal(analysis.code, 'not-a-function', label);
    assert.match(analysis.message, /缩进|函数体/, label);
    assert.equal(analysis.model, undefined, label);
    const direct = analyzeAt(text, offset, 'python');
    assert.equal(direct.ok, false, label);
    assert.equal(direct.code, 'not-a-function', label);
    assert.deepEqual(listDeclarations(text, mask, info), [], label);
    assert.deepEqual(findDeclarations(text, mask, info, 'f'), [], label);
  }

  // No model is produced, so the planner has nothing it could build a rename
  // plan from (the panel rejects the declaration before opening).
  const bad = cases[0][1];
  const analysis = analyzeText(bad, bad.indexOf('def f') + 4, 'python');
  const plan = analysis.ok
    ? buildPlan({
        text: bad,
        mask: analysis.mask,
        info: analysis.info,
        model: analysis.model,
        edited: { name: 'renamed', returnType: '', params: [{ id: 0, name: 'b', type: '' }] },
        sites: analysis.sites,
        declarations: analysis.declarations,
        langId: 'python',
      })
    : null;
  assert.equal(plan, null, 'illegal indentation cannot produce a rename plan');
});

test('Python parser: valid dedents and nested indentation structures keep parsing', () => {
  const info = langInfo('python');
  const tabs = [
    'def f(a):',
    '\tif a:',
    '\t\tx = a',
    '\treturn x',
    '',
    '# comment at column 0',
    'def g(b):',
    '    return b',
    '',
  ].join('\n');
  const tabsModel = mustAnalyze(tabs, 'def f', 'python').model;
  assert.equal(tabsModel.bodyEnd, tabs.indexOf('def g'));
  assert.ok(tabs.slice(tabsModel.bodyStart, tabsModel.bodyEnd).includes('\treturn x'));
  assert.deepEqual(
    listDeclarations(tabs, classifyCode(tabs, 'py'), info).map((decl) => [decl.name, decl.qualifier]),
    [
      ['f', ''],
      ['g', ''],
    ],
  );
  assert.equal(mustAnalyze(tabs, 'def g', 'python').model.name, 'g');

  const classSource = [
    'class A:',
    '    def first(self, a):',
    '        if a:',
    '            return a',
    '    def second(self, b):',
    '        return b',
    '',
  ].join('\n');
  const first = mustAnalyze(classSource, 'def first', 'python').model;
  assert.equal(first.bodyEnd, classSource.indexOf('    def second'));
  assert.deepEqual(
    listDeclarations(classSource, classifyCode(classSource, 'py'), info).map((decl) => [decl.name, decl.qualifier]),
    [
      ['first', 'A.'],
      ['second', 'A.'],
    ],
  );
  assert.equal(mustAnalyze(classSource, 'def second', 'python').model.name, 'second');

  const validCases = [
    [
      'nested control flow',
      [
        'def outer(a):',
        '    if a:',
        '        for i in range(a):',
        '            try:',
        '                with open(i) as h:',
        '                    x = h.read()',
        '            except Exception as e:',
        '                x = str(e)',
        '            else:',
        '                x = x or ""',
        '            finally:',
        '                pass',
        '        else:',
        '            x = None',
        '    elif a == 0:',
        '        x = 1',
        '    else:',
        '        x = 2',
        '    return x',
        '',
      ].join('\n'),
      'def outer',
    ],
    [
      'single-line suites and elif chains',
      [
        'def f(a):',
        '    if a: x = 1',
        '    elif a == 0: x = 2',
        '    else: x = 3',
        '    return x',
        '',
      ].join('\n'),
      'def f',
    ],
    [
      'column-0 continuations and docstrings',
      [
        'def f(a):',
        '    x = (',
        '1 +',
        '        2',
        '    )',
        '    s = """line1',
        'col0',
        '"""',
        '    y = 1 + \\',
        '2',
        '    return x',
        '',
      ].join('\n'),
      'def f',
    ],
    [
      'docstring closing at column 0',
      'def f():\n    """doc\ntext\n"""\n    return 1\n',
      'def f',
    ],
    [
      'decorated nested functions and classes',
      [
        'def outer():',
        '    @staticmethod',
        '    def inner(a):',
        '        return a',
        '    class Local:',
        '        @classmethod',
        '        def make(cls, x):',
        '            if x:',
        '                return cls()',
        '            return None',
        '    return inner, Local',
        '',
      ].join('\n'),
      'def outer',
    ],
    [
      'match/case blocks',
      [
        'def f(x):',
        '    match x:',
        '        case 1:',
        '            y = 1',
        '        case _:',
        '            y = 2',
        '    return y',
        '',
      ].join('\n'),
      'def f',
    ],
    [
      'string variable annotation is not a block opener',
      'def f() -> None:\n    x: "int"\n    y: int = 1\n    return None\n',
      'def f',
    ],
    [
      'while and for else blocks',
      [
        'def f(items):',
        '    for item in items:',
        '        if item:',
        '            continue',
        '    else:',
        '        item = None',
        '    while items:',
        '        items.pop()',
        '    else:',
        '        items = []',
        '    return item, items',
        '',
      ].join('\n'),
      'def f',
    ],
  ];
  for (const [label, source, needle] of validCases) {
    const analysis = analyze(source, needle, 'python');
    assert.equal(analysis.ok, true, `${label}: ${analysis.message}`);
    assert.ok(analysis.model.bodyEnd > analysis.model.bodyStart, label);
  }
});

test('Python parser: enclosing class qualifier, nested functions and control-flow headers', () => {
  const source = [
    'class A:',
    '    def m(self):',
    '        def inner():',
    '            return 1',
    '        return inner()',
    '    async def n(self):',
    '        return self',
    '',
    'class B:',
    '    if flag:',
    '        def conditional(self):',
    '            return 2',
    '',
  ].join('\n');
  const info = langInfo('python');
  const declarations = listDeclarations(source, classifyCode(source, 'py'), info);
  assert.deepEqual(
    declarations.map((decl) => [decl.name, decl.qualifier, decl.syntax]),
    [
      ['m', 'A.', 'method'],
      ['inner', '', 'function'],
      ['n', 'A.', 'method'],
      ['conditional', 'B.', 'method'],
    ],
  );
  for (const decl of declarations) assert.equal(decl.kind, 'definition');
});

test('Python parser: multiline annotations, string annotations and trailing commas', () => {
  const text = [
    'def f(',
    '    a: "Foo",',
    '    b: dict[str, int] = {},',
    '    c: Callable[[int], str] = None,',
    ') -> "Bar":',
    '    return a',
    '',
  ].join('\n');
  const model = mustAnalyze(text, 'def f', 'python').model;
  assert.deepEqual(
    model.params.map((param) => [param.name, param.type, param.defaultValue]),
    [
      ['a', '"Foo"', ''],
      ['b', 'dict[str, int]', '{}'],
      ['c', 'Callable[[int], str]', 'None'],
    ],
  );
  assert.equal(model.returnType.text, '"Bar"');
  assert.equal(text.slice(model.returnType.start, model.returnType.end), '"Bar"');
});

test('Python parser: unsupported parameter shapes fail closed with explainFailure reasons', () => {
  const cases = [
    ['def bad(*):\n    pass\n', /裸 `\*`/],
    ['def bad(a, *):\n    pass\n', /裸 `\*`/],
    ['def bad(a, /):\n    pass\n', /`\/` 分隔符/],
    ['def bad((a, b)):\n    pass\n', /复杂|参数/],
    ['def bad([a, b]):\n    pass\n', /复杂|参数/],
    ['def bad(café):\n    pass\n', /复杂|参数/],
    ['def bad(a, *args = 1):\n    pass\n', /不能带默认值/],
    ['def bad(a = 1, b):\n    pass\n', /参数顺序/],
    ['def bad(*args, b):\n    pass\n', /参数顺序/],
    ['def bad(**kw, b):\n    pass\n', /参数顺序/],
    ['def bad(**a, **b):\n    pass\n', /参数顺序/],
    ['def bad(a = ):\n    pass\n', /不能带默认值/],
  ];
  for (const [source, expected] of cases) {
    const analysis = analyze(source, 'def bad', 'python');
    assert.equal(analysis.ok, false, source);
    assert.equal(analysis.code, 'not-a-function', source);
    assert.match(analysis.message, expected, source);
  }
});

test('Python parser: head, continuation, return annotation and body guards', () => {
  const generic = analyze('def f[T](a): pass\n', 'def f', 'python');
  assert.equal(generic.ok, false);
  assert.match(generic.message, /PEP 695/);

  const spaced = analyze('def f (a): pass\n', 'def f', 'python');
  assert.equal(spaced.ok, false, '`(` must immediately follow the name');
  assert.equal(spaced.code, 'not-a-function');

  const lineBreakHead = analyze('lambda x: x\nfoo(1)\n', 'foo', 'python');
  assert.equal(lineBreakHead.ok, false);
  const commentedHead = analyze('# def\nfoo(1)\n', 'foo', 'python');
  assert.equal(commentedHead.ok, false);
  const callHead = analyze('some.def\nfoo(1)\n', 'foo', 'python');
  assert.equal(callHead.ok, false);

  const paramContinuation = 'def bad(a,\\\n    b):\n    return a\n';
  const contParams = analyze(paramContinuation, 'def bad', 'python');
  assert.equal(contParams.ok, false);
  assert.match(contParams.message, /续行/);

  const returnContinuation = 'def bad(a) -> int \\\n    :\n    return a\n';
  const contReturn = analyze(returnContinuation, 'def bad', 'python');
  assert.equal(contReturn.ok, false);
  assert.match(contReturn.message, /续行/);

  const missingColon = analyze('def bad(a)\n    return a\n', 'def bad', 'python');
  assert.equal(missingColon.ok, false);
  const emptyReturn = analyze('def bad(a) -> :\n    return a\n', 'def bad', 'python');
  assert.equal(emptyReturn.ok, false);

  const noBody = analyze('def bad():\n', 'def bad', 'python');
  assert.equal(noBody.ok, false);
  assert.match(noBody.message, /缩进|函数体/);

  const dedented = analyze('def bad():\npass\n', 'def bad', 'python');
  assert.equal(dedented.ok, false);
  assert.match(dedented.message, /缩进|函数体/);

  const tabMismatch = analyze('class A:\n    def bad(self):\n\t\tpass\n', 'def bad', 'python');
  assert.equal(tabMismatch.ok, false, 'tab/space indentation mismatch fails closed');
});

test('Python parser: async def separated by tabs/spaces is accepted', () => {
  const tabbed = 'async\tdef later(a):\n    return a\n';
  const model = mustAnalyze(tabbed, 'def later', 'python').model;
  assert.equal(model.headStart, 0);
  assert.equal(model.name, 'later');
});

test('Python editable: annotations, pinned receiver/variadic tail and signature preview', () => {
  const method = 'class A:\n    def m(self, a, b: int, *args, **kwargs) -> str:\n        return b\n';
  const analysis = mustAnalyze(method, 'def m', 'python');
  const editable = describeEditable(analysis.model, method, analysis.mask);
  assert.equal(editable.structureOnly, false);
  assert.equal(editable.reorder, true);
  assert.equal(editable.returnType, true);
  assert.deepEqual(editable.paramNames, [true, true, true, true, true]);
  assert.deepEqual(editable.paramTypes, [true, true, true, true, true]);
  assert.deepEqual(editable.deletable, [false, true, true, false, false]);
  assert.equal(canDeleteParameter(analysis.model, method, analysis.mask, editable, 0), false);
  assert.equal(canDeleteParameter(analysis.model, method, analysis.mask, editable, 1), true);
  assert.equal(canDeleteParameter(analysis.model, method, analysis.mask, editable, 3), false);
  assert.equal(canDeleteParameter(analysis.model, method, analysis.mask, editable, 4), false);
  assert.equal(canAddParameter(analysis.model, method, analysis.mask, editable, analysis.info), true);

  const preview = previewSignature(analysis.model, {
    name: 'm',
    returnType: 'str',
    params: analysis.model.params.map((param) => ({
      id: param.index,
      name: param.name,
      type: param.type,
    })),
  });
  assert.equal(preview, 'm(self, a, b: int, *args, **kwargs) -> str');

  const withDefault = mustAnalyze('def f(a, b: int = 2):\n    return a\n', 'def f', 'python');
  const defaultPreview = previewSignature(withDefault.model, {
    name: 'f',
    returnType: '',
    params: withDefault.model.params.map((param) => ({
      id: param.index,
      name: param.name,
      type: param.type,
    })),
  });
  assert.equal(defaultPreview, 'f(a, b: int = 2)');
});

test('Python parser: listDeclarations finds defs only and skips lambdas/calls/strings', () => {
  const source = [
    '# def ignored(): pass',
    'def first(x): return x',
    'lambda y: y',
    'result = f"def fake(): pass"',
    'class K:',
    '    async def second(self, y=1): return y',
    'if True:',
    '    def third():',
    '        pass',
    '',
  ].join('\n');
  const declarations = listDeclarations(source, classifyCode(source, 'py'), langInfo('python'));
  assert.deepEqual(
    declarations.map((decl) => decl.name),
    ['first', 'second', 'third'],
  );
  assert.deepEqual(
    findDeclarations(source, classifyCode(source, 'py'), langInfo('python'), 'first').map((d) => d.name),
    ['first'],
  );
});

test('Python edit: function rename, parameter rename, type annotation and return annotation together', () => {
  const text = [
    'def greet(name: str, times: int = 2):',
    '    msg = f"hello there"',
    '    return msg * times',
    '',
    'greet("a", 3)',
    'greet(name="b", times=4)',
    'other(name="z")',
    'x = name',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'def greet', 'python', (model) =>
    edited(model, {
      name: 'welcome',
      returnType: 'str',
      names: { 0: 'who', 1: 'repeat' },
      types: { 0: 'str | None' },
    }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.stats.nameChanged, true);
  assert.equal(plan.stats.renamedParams, 2);
  assert.equal(plan.stats.retypedParams, 1);
  assert.equal(plan.stats.returnTypeChanged, true);
  assert.equal(plan.stats.renamedCalls, 2);
  assert.equal(plan.stats.reorderedCalls, 0);
  assert.deepEqual(
    plan.previews.map((row) => [row.status, row.after]),
    [
      ['renamed', 'welcome("a", 3)'],
      ['renamed', 'welcome(who="b", repeat=4)'],
    ],
  );
  const rendered = applyEdits(text, plan.edits);
  assert.equal(
    rendered,
    [
      'def welcome(who: str | None, repeat: int = 2) -> str:',
      '    msg = f"hello there"',
      '    return msg * repeat',
      '',
      'welcome("a", 3)',
      'welcome(who="b", repeat=4)',
      'other(name="z")',
      'x = name',
      '',
    ].join('\n'),
  );
});

test('Python edit: existing annotations can be edited and cannot be cleared', () => {
  const text = 'def f(a: int) -> int:\n    return a\n\nf(1)\n';
  const { plan } = planFor(text, 'def f', 'python', (model) =>
    edited(model, { returnType: 'str', types: { 0: 'float' } }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(
    applyEdits(text, plan.edits),
    'def f(a: float) -> str:\n    return a\n\nf(1)\n',
  );

  const clearedReturn = planFor(text, 'def f', 'python', (model) =>
    edited(model, { returnType: '' }),
  ).plan;
  assert.equal(clearedReturn.ok, false);
  assert.ok(clearedReturn.errors.length > 0);

  const clearedType = planFor(text, 'def f', 'python', (model) =>
    edited(model, { types: { 0: '' } }),
  ).plan;
  assert.equal(clearedType.ok, false);
  assert.ok(clearedType.errors.length > 0);
});

test('Python edit: adds annotations to unannotated params, *args and return; rename + type at same boundary', () => {
  const text = 'def f(a, *args):\n    return a\n\nf(1, 2)\n';
  const { plan } = planFor(text, 'def f', 'python', (model) =>
    edited(model, { returnType: 'int', types: { 0: 'int', 1: 'str' } }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(applyEdits(text, plan.edits), 'def f(a: int, *args: str) -> int:\n    return a\n\nf(1, 2)\n');

  const boundary = 'def f(a, b):\n    return a\n\nf(1, 2)\n';
  const boundaryPlan = planFor(boundary, 'def f', 'python', (model) =>
    edited(model, { names: { 0: 'x' }, types: { 0: 'int' } }),
  ).plan;
  assert.equal(boundaryPlan.ok, true, JSON.stringify(boundaryPlan.errors));
  assert.equal(
    applyEdits(boundary, boundaryPlan.edits),
    'def f(x: int, b):\n    return x\n\nf(1, 2)\n',
  );
});

test('Python edit: reorder maps positional and trailing-comma calls, skips keyword-dependent and starred calls', () => {
  const text = [
    'def f(a, b, c):',
    '    return a, b, c',
    '',
    'f(1, 2, 3)',
    'f(1, b=2, c=3)',
    'f(a=1, b=2, c=3)',
    'f(1, *xs)',
    'f(1, 2, 3,)',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'def f', 'python', (model) =>
    edited(model, { order: [2, 0, 1] }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.deepEqual(
    plan.previews.map((row) => [row.status, row.code, row.after]),
    [
      ['reordered', 'reorder', 'f(3, 1, 2)'],
      ['skipped', 'partial-args', 'f(1, b=2, c=3)'],
      ['unchanged', 'none', 'f(a=1, b=2, c=3)'],
      ['skipped', 'starred-args', 'f(1, *xs)'],
      ['reordered', 'reorder', 'f(3, 1, 2)'],
    ],
  );
  const rendered = applyEdits(text, plan.edits);
  assert.equal(
    rendered,
    [
      'def f(c, a, b):',
      '    return a, b, c',
      '',
      'f(3, 1, 2)',
      'f(1, b=2, c=3)',
      'f(a=1, b=2, c=3)',
      'f(1, *xs)',
      'f(3, 1, 2)',
      '',
    ].join('\n'),
    'rebuilt calls drop the trailing comma',
  );
});

test('Python edit: multiline call reorder drops the trailing comma and stays valid', () => {
  const text = 'def f(a, b):\n    return a\n\nf(\n    1,\n    2,\n)\n';
  const { plan } = planFor(text, 'def f', 'python', (model) =>
    edited(model, { order: [1, 0] }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const rendered = applyEdits(text, plan.edits);
  assert.equal(rendered, 'def f(b, a):\n    return a\n\nf(\n    2,\n    1)\n');
  assert.ok(!rendered.includes('2,\n)')); // trailing comma is gone; closing paren may stay tight
});

test('Python edit: moving a required parameter behind a defaulted one is rejected', () => {
  const text = 'def f(a, b=1):\n    return a\n\nf(1, 2)\n';
  const { plan } = planFor(text, 'def f', 'python', (model) =>
    edited(model, { order: [1, 0] }),
  );
  assert.equal(plan.ok, false);
  assert.ok(plan.errors.some((error) => /默认值|默认参数/.test(error.message)), JSON.stringify(plan.errors));

  const bothDefault = 'def f(a=1, b=2):\n    return a\n\nf(1, 2)\n';
  const okPlan = planFor(bothDefault, 'def f', 'python', (model) =>
    edited(model, { order: [1, 0] }),
  ).plan;
  assert.equal(okPlan.ok, true, JSON.stringify(okPlan.errors));
  assert.ok(applyEdits(bothDefault, okPlan.edits).startsWith('def f(b=2, a=1):'));
});

test('Python edit: deletes positional/keyword arguments and skips starred calls', () => {
  const text = [
    'def f(a, b, c):',
    '    return a',
    '',
    'f(1, 2, 3)',
    'f(1, b=2, c=3)',
    'f(a=1, b=2, c=3)',
    'f(1, *xs)',
    'f(1, 2, 3,)',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'def f', 'python', (model) =>
    edited(model, { removed: [1] }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.stats.paramsRemoved, 1);
  assert.deepEqual(
    plan.previews.map((row) => [row.status, row.code, row.after]),
    [
      ['reordered', 'reorder', 'f(1, 3)'],
      ['reordered', 'reorder', 'f(1, c=3)'],
      ['reordered', 'reorder', 'f(a=1, c=3)'],
      ['skipped', 'starred-args', 'f(1, *xs)'],
      ['reordered', 'reorder', 'f(1, 3)'],
    ],
  );
  const rendered = applyEdits(text, plan.edits);
  assert.ok(rendered.includes('def f(a, c):'));
  assert.ok(rendered.includes('f(1, 3)\nf(1, c=3)\nf(a=1, c=3)\nf(1, *xs)\nf(1, 3)\n'));
});

test('Python edit: adding a defaulted parameter keeps every call unchanged', () => {
  const text = 'def f(a, b):\n    return a\n\nf(1, 2)\nf(1, b=2)\nf(a=1, b=2)\nf()\nf(1, *xs)\n';
  const { plan } = planFor(text, 'def f', 'python', (model) =>
    edited(model, { add: [{ name: 'c', type: 'int', defaultValue: '3', callArg: '' }] }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.stats.paramsAdded, 1);
  assert.ok(plan.previews.every((row) => row.status === 'unchanged'));
  const rendered = applyEdits(text, plan.edits);
  assert.equal(
    rendered,
    'def f(a, b, c: int = 3):\n    return a\n\nf(1, 2)\nf(1, b=2)\nf(a=1, b=2)\nf()\nf(1, *xs)\n',
  );
});

test('Python edit: adding a required parameter inserts before keyword args and skips unsafe calls', () => {
  const keywordText = 'def f(a, b, **kw):\n    return a\n\nf(1, 2, d=4)\nf(1, b=2)\nf(1, *xs)\n';
  const keywordPlan = planFor(keywordText, 'def f', 'python', (model) =>
    edited(model, { add: [{ name: 'x', type: 'int', defaultValue: '', callArg: '9' }] }),
  ).plan;
  assert.equal(keywordPlan.ok, true, JSON.stringify(keywordPlan.errors));
  assert.deepEqual(
    keywordPlan.previews.map((row) => [row.status, row.code, row.after]),
    [
      ['reordered', 'reorder', 'f(1, 2, 9, d=4)'],
      ['skipped', 'partial-args', 'f(1, b=2)'],
      ['skipped', 'starred-args', 'f(1, *xs)'],
    ],
  );
  const keywordRendered = applyEdits(keywordText, keywordPlan.edits);
  assert.ok(keywordRendered.startsWith('def f(a, b, x: int, **kw):'));
  assert.ok(keywordRendered.includes('f(1, 2, 9, d=4)'));
  assert.ok(keywordRendered.includes('f(1, b=2)'));
  assert.ok(keywordRendered.includes('f(1, *xs)'));

  const plainText = 'def f(a, b):\n    return a\n\nf(1, 2)\nf(1, b=2)\nf(a=1, b=2)\nf()\nf(1, *xs)\n';
  const plainPlan = planFor(plainText, 'def f', 'python', (model) =>
    edited(model, { add: [{ name: 'c', type: 'int', defaultValue: '', callArg: '9' }] }),
  ).plan;
  assert.equal(plainPlan.ok, true, JSON.stringify(plainPlan.errors));
  assert.deepEqual(
    plainPlan.previews.map((row) => [row.status, row.code]),
    [
      ['reordered', 'reorder'],
      ['skipped', 'partial-args'],
      ['skipped', 'partial-args'],
      ['skipped', 'partial-args'],
      ['skipped', 'starred-args'],
    ],
  );
  assert.ok(applyEdits(plainText, plainPlan.edits).includes('f(1, 2, 9)'));

  const missingCallArg = planFor(plainText, 'def f', 'python', (model) =>
    edited(model, { add: [{ name: 'c', type: 'int', defaultValue: '', callArg: '' }] }),
  ).plan;
  assert.equal(missingCallArg.ok, false);
});

test('Python edit: required additions before *args and on zero-parameter functions', () => {
  const starText = 'def f(a, *args):\n    return a\n\nf(1, 2, 3)\nf(1)\n';
  const starPlan = planFor(starText, 'def f', 'python', (model) =>
    edited(model, { add: [{ name: 'x', type: 'int', defaultValue: '', callArg: '9' }] }),
  ).plan;
  assert.equal(starPlan.ok, true, JSON.stringify(starPlan.errors));
  assert.equal(
    applyEdits(starText, starPlan.edits),
    'def f(a, x: int, *args):\n    return a\n\nf(1, 9, 2, 3)\nf(1, 9)\n',
  );

  const noFixed = 'def f(*args):\n    return args\n\nf(1, 2)\nf()\n';
  const noFixedPlan = planFor(noFixed, 'def f', 'python', (model) =>
    edited(model, { add: [{ name: 'x', type: 'int', defaultValue: '', callArg: '9' }] }),
  ).plan;
  assert.equal(noFixedPlan.ok, true, JSON.stringify(noFixedPlan.errors));
  assert.equal(
    applyEdits(noFixed, noFixedPlan.edits),
    'def f(x: int, *args):\n    return args\n\nf(9, 1, 2)\nf(9)\n',
  );

  const zero = 'def f():\n    return 1\n\nf()\nf()\n';
  const zeroPlan = planFor(zero, 'def f', 'python', (model) =>
    edited(model, { add: [{ name: 'x', type: 'int', defaultValue: '', callArg: '5' }] }),
  ).plan;
  assert.equal(zeroPlan.ok, true, JSON.stringify(zeroPlan.errors));
  assert.equal(applyEdits(zero, zeroPlan.edits), 'def f(x: int):\n    return 1\n\nf(5)\nf(5)\n');
});

test('Python pinned receiver and variadic tail validate forged payloads; bound method calls reorder', () => {
  const method = 'class A:\n    def m(self, a, b):\n        return a\n\nA().m(1, 2)\n';
  const selfFirst = planFor(method, 'def m', 'python', (model) =>
    edited(model, { order: [1, 0, 2] }),
  ).plan;
  assert.equal(selfFirst.ok, false);
  assert.ok(selfFirst.errors.some((error) => error.message.includes('self')), JSON.stringify(selfFirst.errors));

  const selfRemoved = planFor(method, 'def m', 'python', (model) =>
    edited(model, { removed: [0] }),
  ).plan;
  assert.equal(selfRemoved.ok, false);

  const reordered = planFor(method, 'def m', 'python', (model) =>
    edited(model, { order: [0, 2, 1] }),
  ).plan;
  assert.equal(reordered.ok, true, JSON.stringify(reordered.errors));
  const methodOut = applyEdits(method, reordered.edits);
  assert.ok(methodOut.includes('def m(self, b, a):'), methodOut);
  assert.ok(methodOut.includes('A().m(2, 1)'), 'bound method call omits the implicit receiver');

  const variadic = 'def f(a, b, *args, **kwargs):\n    return a\n\nf(1, 2, 3, 4, x=5)\n';
  const variadicOk = planFor(variadic, 'def f', 'python', (model) =>
    edited(model, { order: [1, 0, 2, 3] }),
  ).plan;
  assert.equal(variadicOk.ok, true, JSON.stringify(variadicOk.errors));
  assert.equal(
    applyEdits(variadic, variadicOk.edits),
    'def f(b, a, *args, **kwargs):\n    return a\n\nf(2, 1, 3, 4, x=5)\n',
  );

  const forgedOrder = planFor(variadic, 'def f', 'python', (model) =>
    edited(model, { order: [0, 1, 3, 2] }),
  ).plan;
  assert.equal(forgedOrder.ok, false);
  assert.ok(forgedOrder.errors.some((error) => error.message.includes('args')), JSON.stringify(forgedOrder.errors));

  const forgedDelete = planFor(variadic, 'def f', 'python', (model) =>
    edited(model, { removed: [3] }),
  ).plan;
  assert.equal(forgedDelete.ok, false);
  const forgedDeleteStar = planFor(variadic, 'def f', 'python', (model) =>
    edited(model, { removed: [2] }),
  ).plan;
  assert.equal(forgedDeleteStar.ok, false);
});

test('Python f-string guard: renames fail closed with the interpolation line', () => {
  const funcSource = 'def foo(a):\n    return a\n\ns = f"{foo(a)}"\n';
  const funcPlan = planFor(funcSource, 'def foo', 'python', (model) =>
    edited(model, { name: 'bar' }),
  ).plan;
  assert.equal(funcPlan.ok, false);
  assert.ok(
    funcPlan.errors.some((error) => /f-string/.test(error.message) && /4/.test(error.message)),
    JSON.stringify(funcPlan.errors),
  );

  const escaped = 'def foo(a):\n    return a\n\ns = f"{{foo(a)}}"\n';
  const escapedPlan = planFor(escaped, 'def foo', 'python', (model) =>
    edited(model, { name: 'bar' }),
  ).plan;
  assert.equal(escapedPlan.ok, true, JSON.stringify(escapedPlan.errors));

  const paramSource = 'def f(a):\n    return f"value {a}"\n';
  const paramPlan = planFor(paramSource, 'def f', 'python', (model) =>
    edited(model, { names: { 0: 'b' } }),
  ).plan;
  assert.equal(paramPlan.ok, false);
  assert.ok(
    paramPlan.errors.some((error) => /f-string/.test(error.message) && /2/.test(error.message)),
    JSON.stringify(paramPlan.errors),
  );

  const escapedParam = 'def f(a):\n    return f"value {{a}}"\n';
  const escapedParamPlan = planFor(escapedParam, 'def f', 'python', (model) =>
    edited(model, { names: { 0: 'b' } }),
  ).plan;
  assert.equal(escapedParamPlan.ok, true, JSON.stringify(escapedParamPlan.errors));

  const outsideVar = 'def f(a):\n    return a\n\ndef g():\n    return f"{a}"\n';
  const outsidePlan = planFor(outsideVar, 'def f', 'python', (model) =>
    edited(model, { names: { 0: 'b' } }),
  ).plan;
  assert.equal(
    outsidePlan.ok,
    true,
    'ordinary variable interpolations outside the body do not block a parameter rename',
  );

  const outsideCall = 'def f(a):\n    return a\n\ndef g():\n    return f"{f(a)}"\n';
  const outsideCallPlan = planFor(outsideCall, 'def f', 'python', (model) =>
    edited(model, { names: { 0: 'b' } }),
  ).plan;
  assert.equal(outsideCallPlan.ok, false, 'a call inside a module f-string blocks parameter renames');
  assert.ok(
    outsideCallPlan.errors.some((error) => /f-string/.test(error.message) && /5/.test(error.message)),
    JSON.stringify(outsideCallPlan.errors),
  );

  const wholeFile = planFor(outsideCall, 'def f', 'python', (model) =>
    edited(model, { name: 'renamed' }),
  ).plan;
  assert.equal(wholeFile.ok, false, 'function rename scans the whole file for f-string interpolation');
});

test('Python keyword labels: renamed only with the parameter, skipped by body and global scans', () => {
  const text = [
    'def foo(a):',
    '    a = a + 1',
    '    return foo(a)',
    '',
    'foo(a=1)',
    'other(a=2)',
    'x = [foo, a]',
    '',
  ].join('\n');
  const { plan } = planFor(text, 'def foo', 'python', (model) =>
    edited(model, { names: { 0: 'value' } }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const rendered = applyEdits(text, plan.edits);
  assert.equal(
    rendered,
    [
      'def foo(value):',
      '    value = value + 1',
      '    return foo(value)',
      '',
      'foo(value=1)',
      'other(a=2)',
      'x = [foo, a]',
      '',
    ].join('\n'),
  );
  const keywordRow = plan.previews.find((row) => row.before === 'foo(a=1)');
  assert.ok(keywordRow);
  assert.equal(keywordRow.after, 'foo(value=1)');
  assert.equal(keywordRow.selectable, true);
  assert.equal(keywordRow.status, 'renamed');

  const mask = classifyCode('f(x=1); (x := 1); {x: 1}; x = 1; other(a = 2)', 'py');
  const probe = 'f(x=1); (x := 1); {x: 1}; x = 1; other(a = 2)';
  const offsets = [];
  for (let i = 0; i < probe.length; i++) {
    if ('xa'.includes(probe[i]) && (i === 0 || !/[A-Za-z0-9_]/.test(probe[i - 1]))) offsets.push(i);
  }
  const labels = Object.fromEntries(
    offsets.map((index) => [`${probe.slice(index, index + 2)}@${index}`, keywordLabelAt(probe, mask, index)]),
  );
  assert.equal(keywordLabelAt(probe, mask, probe.indexOf('x=1')), true);
  assert.equal(keywordLabelAt(probe, mask, probe.indexOf('x := 1')), false);
  assert.equal(keywordLabelAt(probe, mask, probe.indexOf('x: 1')), false);
  assert.equal(keywordLabelAt(probe, mask, probe.indexOf('x = 1')), false);
  assert.equal(keywordLabelAt(probe, mask, probe.indexOf('a = 2')), true);
  assert.ok(Object.keys(labels).length > 0);
});

test('Python f-string helpers: spans, interpolations, escapes and fail-closed unterminated input', () => {
  const text = 'a = rf"v={x!r}"\nb = Rf\'t\'\ns = rb"no"\nf = f"{d[\'k\']} {{lit}}"\nu = f"unterminated {name"\n';
  const mask = classifyCode(text, 'py');
  const spans = collectFStringSpans(text, mask);
  assert.deepEqual(
    spans.map((span) => [span.prefix, span.quote, span.triple, span.closed]),
    [
      ['rf', '"', false, true],
      ['Rf', "'", false, true],
      ['f', '"', false, true],
      ['f', '"', false, true],
    ],
  );
  assert.equal(fstringInterpolationHasIdentifier(text, mask, 'x', 0, text.length), true);
  assert.equal(fstringInterpolationHasIdentifier(text, mask, 'k', 0, text.length), true);
  assert.equal(fstringInterpolationHasIdentifier(text, mask, 'lit', 0, text.length), false);
  assert.equal(fstringInterpolationHasIdentifier(text, mask, 'no', 0, text.length), false);
  assert.equal(fstringInterpolationHasIdentifier(text, mask, 'name', 0, text.length), true);
  const firstLineEnd = text.indexOf('\n');
  assert.equal(
    fstringInterpolationHasIdentifier(text, mask, 'x', 0, firstLineEnd),
    true,
  );

  const triple = 's = f"""a {bm} b"""\n';
  const tripleMask = classifyCode(triple, 'py');
  assert.equal(fstringInterpolationHasIdentifier(triple, tripleMask, 'bm', 0, triple.length), true);
  const adjacent = 's = f"a"f"{second}"\n';
  const adjacentMask = classifyCode(adjacent, 'py');
  assert.equal(
    fstringInterpolationHasIdentifier(adjacent, adjacentMask, 'second', 0, adjacent.length),
    true,
  );
});

test('Python usage: f-string interpolations count as parameter usage; comments/plain strings do not', () => {
  const text = [
    'def f(a, b, c):',
    '    """a is documented here"""',
    '    # a in a comment',
    '    return f"{b} {c:.2f}"',
    '',
  ].join('\n');
  const analysis = mustAnalyze(text, 'def f', 'python');
  const a = findParameterUsages(text, analysis.mask, analysis.model, 0);
  const b = findParameterUsages(text, analysis.mask, analysis.model, 1);
  const c = findParameterUsages(text, analysis.mask, analysis.model, 2);
  assert.equal(a.count, 0);
  assert.equal(b.count, 1);
  assert.deepEqual(b.lines, [4]);
  assert.equal(c.count, 1);
  assert.deepEqual(c.lines, [4]);
});

test('Python qualifier: same-name methods in different classes are not synchronized', () => {
  const text = [
    'class A:',
    '    def foo(self, x):',
    '        return x',
    '',
    'class B:',
    '    def foo(self, x):',
    '        return x',
    '',
  ].join('\n');
  const analysis = mustAnalyze(text, 'class A:\n    def foo', 'python');
  assert.deepEqual(
    analysis.declarations.map((decl) => [decl.name, decl.qualifier, decl.syntax]),
    [
      ['foo', 'A.', 'method'],
      ['foo', 'B.', 'method'],
    ],
  );
  const { plan } = planFor(text, 'class A:\n    def foo', 'python', (model) =>
    edited(model, { names: { 1: 'value' } }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.stats.syncedDeclarations, 0);
  assert.ok(plan.warnings.some((warning) => /同名声明签名不同/.test(warning.message)));
  const rendered = applyEdits(text, plan.edits);
  assert.ok(rendered.includes('class A:\n    def foo(self, value):'));
  assert.ok(rendered.includes('class B:\n    def foo(self, x):'));
});

test('Python call-site plan: keyword label rename, reorder, starred skip and exclusions', () => {
  const declText = 'def f(a, b):\n    return a\n';
  const decl = analyzeText(declText, declText.indexOf('f('), 'python');
  assert.equal(decl.ok, true);
  const remoteText = [
    'x = f(1, 2)',
    'y = f(1, b=2)',
    'z = f(a=1, b=2)',
    'w = f(1, *xs)',
    '',
  ].join('\n');
  const info = langInfo('python');
  const mask = classifyCode(remoteText, 'py');
  const remoteModel = { ...decl.model, nameStart: -1, nameEnd: -1 };
  const sites = findCallSites(remoteText, mask, info, remoteModel, []);
  assert.equal(sites.length, 4);
  const plan = buildCallSitePlan({
    text: remoteText,
    mask,
    info,
    model: decl.model,
    edited: {
      name: 'g',
      returnType: '',
      params: [
        { id: 1, name: 'bb', type: '' },
        { id: 0, name: 'aa', type: '' },
      ],
      removed: [],
    },
    sites,
  });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.deepEqual(
    plan.previews.map((row) => [row.status, row.code, row.after]),
    [
      ['reordered', 'reorder', 'g(2, 1)'],
      ['renamed', 'renamed', 'g(1, bb=2)'],
      ['renamed', 'renamed', 'g(aa=1, bb=2)'],
      ['renamed', 'renamed', 'g(1, *xs)'],
    ],
  );
  assert.equal(
    plan.renderedText,
    ['x = g(2, 1)', 'y = g(1, bb=2)', 'z = g(aa=1, bb=2)', 'w = g(1, *xs)', ''].join('\n'),
  );

  const excluded = buildCallSitePlan({
    text: remoteText,
    mask,
    info,
    model: decl.model,
    edited: {
      name: 'g',
      returnType: '',
      params: [
        { id: 1, name: 'b', type: '' },
        { id: 0, name: 'a', type: '' },
      ],
      removed: [],
    },
    sites,
    options: { excludedCallSites: [0] },
  });
  assert.equal(excluded.ok, true);
  assert.equal(excluded.previews[0].status, 'excluded');
  assert.equal(excluded.renderedText.split('\n')[0], 'x = f(1, 2)', 'excluded site keeps name and args');
  assert.equal(excluded.renderedText.split('\n')[1], 'y = g(1, b=2)');
});

test('Python callsite chunks classification: positional, keyword, starred, ambiguous and trailing empty', () => {
  const text = 'f(1, b=2, *xs, **kw, c=3,  # note\n d=4,)\n';
  const mask = classifyCode(text, 'py');
  const open = text.indexOf('(');
  const close = text.lastIndexOf(')');
  const chunks = splitTopLevel(text, open + 1, close, mask, { angles: false });
  const entries = classifyPyChunks(text, mask, chunks);
  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ['positional', 'keyword', 'starred', 'starred', 'keyword', 'ambiguous'],
  );
  assert.deepEqual(
    entries.filter((entry) => entry.kind === 'keyword').map((entry) => entry.label),
    ['b', 'c'],
  );
  assert.ok(entries.every((entry, index) => entry.index === index));
});

test('Python call-site plan: zero-parameter addition and initial baseline previews', () => {
  const text = 'def f(a):\n    return a\n\nf(1, 2)\nf()\n';
  const analysis = analyzeText(text, text.indexOf('f('), 'python');
  assert.equal(analysis.ok, true);
  assert.deepEqual(
    initialPreviews(analysis).map((row) => [row.status, row.code]),
    [
      ['skipped', 'arg-count'],
      ['unchanged', 'none'],
    ],
  );

  const zero = 'def f():\n    return 1\n\nf()\n';
  const zeroAnalysis = analyzeText(zero, zero.indexOf('f('), 'python');
  const plan = buildCallSitePlan({
    text: zero,
    mask: zeroAnalysis.mask,
    info: zeroAnalysis.info,
    model: zeroAnalysis.model,
    edited: {
      name: 'f',
      returnType: '',
      params: [{ id: -1, name: 'x', type: 'int', defaultValue: '', callArg: '5' }],
      removed: [],
    },
    sites: zeroAnalysis.sites,
  });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.renderedText, 'def f():\n    return 1\n\nf(5)\n');
});

test('Python render verification stays enabled and rejects a mismatched rendered signature', () => {
  const text = 'def f(a, b):\n    return a\n\nf(1, 2)\n';
  const analysis = mustAnalyze(text, 'def f', 'python');
  const editedPayload = edited(analysis.model, { names: { 0: 'x' } });
  const plan = (() => {
    const sites = findCallSites(text, analysis.mask, analysis.info, analysis.model, analysis.declarations);
    return buildPlan({
      text,
      mask: analysis.mask,
      info: analysis.info,
      model: analysis.model,
      edited: editedPayload,
      sites,
      langId: 'python',
    });
  })();
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const good = verifyRendered({
    originalText: text,
    newText: applyEdits(text, plan.edits),
    edits: plan.edits,
    model: analysis.model,
    edited: editedPayload,
    info: analysis.info,
    langId: 'python',
    mask: analysis.mask,
  });
  assert.equal(good.ok, true);

  const tamperedText = 'def f(x, c):\n    return a\n\nf(1, 2)\n';
  const tamperedEdits = [
    { start: text.indexOf('a, b'), end: text.indexOf('a, b') + 4, newText: 'x, c' },
  ];
  const bad = verifyRendered({
    originalText: text,
    newText: tamperedText,
    edits: tamperedEdits,
    model: analysis.model,
    edited: editedPayload,
    info: analysis.info,
    langId: 'python',
    mask: analysis.mask,
  });
  assert.equal(bad.ok, false);
});

test('Python parameter list comments survive reorder and trailing commas are allowed', () => {
  const text = [
    'def draw(',
    '    a: int,  # alpha',
    '    b: str,',
    '):',
    '    return a',
    '',
    'draw(1, "x")',
    '',
  ].join('\n');
  const model = mustAnalyze(text, 'def draw', 'python').model;
  assert.equal(model.params.length, 2);
  assert.equal(model.params[0].name, 'a');
  assert.equal(model.params[0].type, 'int');
  assert.equal(model.params[1].name, 'b');
  assert.equal(model.params[1].type, 'str');
  const { plan } = planFor(text, 'def draw', 'python', (m) =>
    edited(m, { order: [1, 0] }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const rendered = applyEdits(text, plan.edits);
  assert.ok(rendered.includes('# alpha'), 'comment survives');
  assert.ok(rendered.includes('b: str'));
  assert.ok(rendered.includes('a: int'));
  assert.ok(rendered.includes('draw("x", 1)'));
});

test('Python call-site comments mark changed arguments ambiguous; reorder/delete skip them', () => {
  const text = 'def f(a, b):\n    return a\n\nf(1,  # beta\n  2)\nf(1, 2)\n';
  const { plan } = planFor(text, 'def f', 'python', (model) =>
    edited(model, { order: [1, 0] }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.deepEqual(
    plan.previews.map((row) => [row.status, row.code, row.after]),
    [
      ['skipped', 'ambiguous-args', 'f(1, # beta 2)'],
      ['reordered', 'reorder', 'f(2, 1)'],
    ],
  );
});

test('Python f-string call guard: structure changes and keyword labels fail closed with line', () => {
  const text = 'def f(a, b):\n    return a - b\nprint(f"{f(1, 2)}")\nf(3, 4)\n';
  const reorder = planFor(text, 'def f', 'python', (model) =>
    edited(model, { order: [1, 0] }),
  ).plan;
  assert.equal(reorder.ok, false);
  assert.ok(
    reorder.errors.some((error) => /f-string/.test(error.message) && /3/.test(error.message)),
    JSON.stringify(reorder.errors),
  );

  const addRequired = planFor(text, 'def f', 'python', (model) =>
    edited(model, { add: [{ name: 'c', type: '', defaultValue: '', callArg: '9' }] }),
  ).plan;
  assert.equal(addRequired.ok, false);
  assert.ok(
    addRequired.errors.some((error) => /f-string/.test(error.message) && /3/.test(error.message)),
    JSON.stringify(addRequired.errors),
  );

  const removed = planFor(text, 'def f', 'python', (model) =>
    edited(model, { removed: [0] }),
  ).plan;
  assert.equal(removed.ok, false);
  assert.ok(
    removed.errors.some((error) => /f-string/.test(error.message) && /3/.test(error.message)),
    JSON.stringify(removed.errors),
  );

  const keyword = 'def f(a, b):\n    return a - b\n\ns = f"{f(a=1, b=2)}"\nf(3, 4)\n';
  const keywordRename = planFor(keyword, 'def f', 'python', (model) =>
    edited(model, { names: { 0: 'x' } }),
  ).plan;
  assert.equal(keywordRename.ok, false);
  assert.ok(
    keywordRename.errors.some((error) => /f-string/.test(error.message) && /4/.test(error.message)),
    JSON.stringify(keywordRename.errors),
  );

  const keywordDelete = planFor(keyword, 'def f', 'python', (model) =>
    edited(model, { removed: [1] }),
  ).plan;
  assert.equal(keywordDelete.ok, false);
  assert.ok(
    keywordDelete.errors.some((error) => /f-string/.test(error.message) && /4/.test(error.message)),
    JSON.stringify(keywordDelete.errors),
  );

  // Escaped braces are literal text and must not trigger the guard.
  const escaped = 'def f(a):\n    return a - 1\nprint(f"{{f(1, 2)}}")\nf(3)\n';
  const escapedPlan = planFor(escaped, 'def f', 'python', (model) =>
    edited(model, { add: [{ name: 'b', type: '', defaultValue: '', callArg: '9' }] }),
  ).plan;
  assert.equal(escapedPlan.ok, true, JSON.stringify(escapedPlan.errors));
  assert.ok(applyEdits(escaped, escapedPlan.edits).includes('f(3, 9)'));

  // Unrelated f-string calls do not block changes to this function.
  const unrelated = 'def f(a, b):\n    return a - b\nprint(f"{other(2, 1)}")\nf(3, 4)\n';
  const unrelatedPlan = planFor(unrelated, 'def f', 'python', (model) =>
    edited(model, { order: [1, 0] }),
  ).plan;
  assert.equal(unrelatedPlan.ok, true, JSON.stringify(unrelatedPlan.errors));
  assert.ok(applyEdits(unrelated, unrelatedPlan.edits).includes('f(4, 3)'));

  // Adding a defaulted parameter, editing annotations, or renaming a
  // parameter that does not appear as a keyword inside the f-string stays
  // compatible and is not blocked.
  const defaultPlan = planFor(text, 'def f', 'python', (model) =>
    edited(model, { add: [{ name: 'c', type: 'int', defaultValue: '3', callArg: '' }] }),
  ).plan;
  assert.equal(defaultPlan.ok, true, JSON.stringify(defaultPlan.errors));
  assert.ok(applyEdits(text, defaultPlan.edits).includes('def f(a, b, c: int = 3):'));

  const annotationSource = 'def f(a):\n    return a\nprint(f"{f(1, 2)}")\n';
  const annotationPlan = planFor(annotationSource, 'def f', 'python', (model) =>
    edited(model, { returnType: 'int', types: { 0: 'int' } }),
  ).plan;
  assert.equal(annotationPlan.ok, true, JSON.stringify(annotationPlan.errors));

  const positionalOnly = 'def f(a):\n    return a\nprint(f"{f(1)}")\n';
  const positionalPlan = planFor(positionalOnly, 'def f', 'python', (model) =>
    edited(model, { names: { 0: 'x' } }),
  ).plan;
  assert.equal(positionalPlan.ok, true, JSON.stringify(positionalPlan.errors));
});

test('Python parameter rename ignores header annotations, defaults and return annotations', () => {
  const defaults = 'def g(x, y=x):\n    return y\n';
  const defaultPlan = planFor(defaults, 'def g', 'python', (model) =>
    edited(model, { names: { 0: 'a' } }),
  ).plan;
  assert.equal(defaultPlan.ok, true, JSON.stringify(defaultPlan.errors));
  assert.equal(applyEdits(defaults, defaultPlan.edits), 'def g(a, y=x):\n    return y\n');

  const annotated = 'def h(T, v: T) -> T:\n    return v\n';
  const annotatedPlan = planFor(annotated, 'def h', 'python', (model) =>
    edited(model, { names: { 0: 'U' } }),
  ).plan;
  assert.equal(annotatedPlan.ok, true, JSON.stringify(annotatedPlan.errors));
  assert.equal(applyEdits(annotated, annotatedPlan.edits), 'def h(U, v: T) -> T:\n    return v\n');
});

test('Python parameter rename treats slice/dict/lambda/single-line suite colons as references', () => {
  const slice = 'def window(items, start, end):\n    return items[start:end]\n';
  const slicePlan = planFor(slice, 'def window', 'python', (model) =>
    edited(model, { names: { 2: 'stop' } }),
  ).plan;
  assert.equal(slicePlan.ok, true, JSON.stringify(slicePlan.errors));
  assert.equal(
    applyEdits(slice, slicePlan.edits),
    'def window(items, start, stop):\n    return items[start:stop]\n',
  );

  const dict = 'def f(x):\n    return {"k":x, key: x}\n';
  const dictPlan = planFor(dict, 'def f', 'python', (model) =>
    edited(model, { names: { 0: 'val' } }),
  ).plan;
  assert.equal(dictPlan.ok, true, JSON.stringify(dictPlan.errors));
  assert.equal(applyEdits(dict, dictPlan.edits), 'def f(val):\n    return {"k":val, key: val}\n');

  const lambda = 'def f(x):\n    return list(map(lambda q:x, [1]))\n';
  const lambdaPlan = planFor(lambda, 'def f', 'python', (model) =>
    edited(model, { names: { 0: 'src' } }),
  ).plan;
  assert.equal(lambdaPlan.ok, true, JSON.stringify(lambdaPlan.errors));
  assert.equal(
    applyEdits(lambda, lambdaPlan.edits),
    'def f(src):\n    return list(map(lambda q:src, [1]))\n',
  );

  const suite = 'def f(c, x):\n    if c:x = 1\n    return x\n';
  const suitePlan = planFor(suite, 'def f', 'python', (model) =>
    edited(model, { names: { 1: 'val' } }),
  ).plan;
  assert.equal(suitePlan.ok, true, JSON.stringify(suitePlan.errors));
  assert.equal(
    applyEdits(suite, suitePlan.edits),
    'def f(c, val):\n    if c:val = 1\n    return val\n',
  );
});

test('Python parameter rename keeps member access and keyword labels untouched', () => {
  const source = 'def f(self, x):\n    self.x = x\n    other(x=1)\n    return self.x + x\n';
  const { plan } = planFor(source, 'def f', 'python', (model) =>
    edited(model, { names: { 1: 'val' } }),
  );
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(
    applyEdits(source, plan.edits),
    'def f(self, val):\n    self.x = val\n    other(x=1)\n    return self.x + val\n',
  );
});

test('Python usage counts slice references and excludes header annotations/defaults', () => {
  const sliceText = 'def window(items, start, end):\n    return items[start:end]\n';
  const slice = mustAnalyze(sliceText, 'def window', 'python');
  const endUsage = findParameterUsages(sliceText, slice.mask, slice.model, 2);
  assert.ok(endUsage.count > 0, 'slice upper bound counts as a usage');
  assert.deepEqual(endUsage.lines, [2]);
  assert.equal(endUsage.uncertain, false);

  const annotatedText = 'def h(T, v: T) -> T:\n    return v\n';
  const annotated = mustAnalyze(annotatedText, 'def h', 'python');
  const tUsage = findParameterUsages(annotatedText, annotated.mask, annotated.model, 0);
  const vUsage = findParameterUsages(annotatedText, annotated.mask, annotated.model, 1);
  assert.equal(tUsage.count, 0, 'header annotation/return annotation references do not count as body usage');
  assert.equal(vUsage.count, 1);

  const defaultText = 'def g(x, y=x):\n    return y\n';
  const defaulted = mustAnalyze(defaultText, 'def g', 'python');
  assert.equal(findParameterUsages(defaultText, defaulted.mask, defaulted.model, 0).count, 0);
  assert.equal(findParameterUsages(defaultText, defaulted.mask, defaulted.model, 1).count, 1);
});

test('Python scope chain: nested classes, local classes and nested functions do not link across parents', () => {
  const nestedClasses = [
    'class A:',
    '    class C:',
    '        def m(self, x, y): return x',
    'class B:',
    '    class C:',
    '        def m(self, x, y): return y',
    '',
  ].join('\n');
  const nc = mustAnalyze(nestedClasses, 'def m', 'python');
  assert.deepEqual(
    nc.declarations.map((decl) => [decl.qualifier, decl.syntax]),
    [
      ['A.C.', 'method'],
      ['B.C.', 'method'],
    ],
  );
  assert.notEqual(nc.declarations[0].scopeKey, nc.declarations[1].scopeKey);
  const ncPlan = planFor(nestedClasses, 'def m', 'python', (model) =>
    edited(model, { order: [0, 2, 1] }),
  ).plan;
  assert.equal(ncPlan.ok, true, JSON.stringify(ncPlan.errors));
  assert.equal(ncPlan.stats.syncedDeclarations, 0);
  const ncOut = applyEdits(nestedClasses, ncPlan.edits);
  assert.equal((ncOut.match(/def m\(self, y, x\)/g) || []).length, 1);
  assert.ok(ncOut.includes('class B:\n    class C:\n        def m(self, x, y): return y'));

  const localClasses = [
    'def f():',
    '    class C:',
    '        def m(self, x, y): return x',
    'def g():',
    '    class C:',
    '        def m(self, x, y): return y',
    '',
  ].join('\n');
  const lc = mustAnalyze(localClasses, 'def m', 'python');
  assert.deepEqual(
    lc.declarations.map((decl) => [decl.qualifier, decl.syntax]),
    [
      ['f.C.', 'method'],
      ['g.C.', 'method'],
    ],
  );
  const lcPlan = planFor(localClasses, 'def m', 'python', (model) =>
    edited(model, { names: { 1: 'a' } }),
  ).plan;
  assert.equal(lcPlan.ok, true, JSON.stringify(lcPlan.errors));
  assert.equal(lcPlan.stats.syncedDeclarations, 0);
  const lcOut = applyEdits(localClasses, lcPlan.edits);
  assert.ok(lcOut.includes('def m(self, a, y): return a'));
  assert.ok(lcOut.includes('def g():\n    class C:\n        def m(self, x, y): return y'));

  const nestedFns = [
    'def f():',
    '    def inner(x, y): return x',
    'def g():',
    '    def inner(x, y): return y',
    '',
  ].join('\n');
  const nf = mustAnalyze(nestedFns, 'def inner', 'python');
  assert.deepEqual(
    nf.declarations.map((decl) => [decl.qualifier, decl.syntax]),
    [
      ['', 'function'],
      ['', 'function'],
    ],
  );
  assert.notEqual(nf.declarations[0].scopeKey, nf.declarations[1].scopeKey);
  const nfPlan = planFor(nestedFns, 'def inner', 'python', (model) =>
    edited(model, { order: [1, 0] }),
  ).plan;
  assert.equal(nfPlan.ok, true, JSON.stringify(nfPlan.errors));
  assert.equal(nfPlan.stats.syncedDeclarations, 0);
  const nfOut = applyEdits(nestedFns, nfPlan.edits);
  assert.equal((nfOut.match(/def inner\(y, x\)/g) || []).length, 1);
  assert.ok(nfOut.includes('def g():\n    def inner(x, y): return y'));

  const duplicateClass = [
    'class A:',
    '    if flag:',
    '        def m(self, x, y): return x',
    '    else:',
    '        def m(self, x, y): return y',
    '',
  ].join('\n');
  const dc = mustAnalyze(duplicateClass, 'def m', 'python');
  assert.deepEqual(
    dc.declarations.map((decl) => [decl.qualifier, decl.syntax]),
    [
      ['A.', 'method'],
      ['A.', 'method'],
    ],
  );
  const dcPlan = planFor(duplicateClass, 'def m', 'python', (model) =>
    edited(model, { order: [0, 2, 1] }),
  ).plan;
  assert.equal(dcPlan.ok, true, JSON.stringify(dcPlan.errors));
  assert.equal(dcPlan.stats.syncedDeclarations, 1);
  assert.equal((applyEdits(duplicateClass, dcPlan.edits).match(/def m\(self, y, x\)/g) || []).length, 2);

  const duplicateFn = [
    'def outer():',
    '    if flag:',
    '        def inner(x, y): return x',
    '    else:',
    '        def inner(x, y): return y',
    '',
  ].join('\n');
  const df = mustAnalyze(duplicateFn, 'def inner', 'python');
  assert.deepEqual(
    df.declarations.map((decl) => [decl.qualifier, decl.syntax]),
    [
      ['', 'function'],
      ['', 'function'],
    ],
  );
  const dfPlan = planFor(duplicateFn, 'def inner', 'python', (model) =>
    edited(model, { order: [1, 0] }),
  ).plan;
  assert.equal(dfPlan.ok, true, JSON.stringify(dfPlan.errors));
  assert.equal(dfPlan.stats.syncedDeclarations, 1);
  assert.equal((applyEdits(duplicateFn, dfPlan.edits).match(/def inner\(y, x\)/g) || []).length, 2);

  const topAndClasses = [
    'def run(x, y): return x',
    'class A:',
    '    def run(self, x, y): return x',
    'class B:',
    '    def run(self, x, y): return y',
    '',
  ].join('\n');
  const rc = mustAnalyze(topAndClasses, 'def run', 'python');
  assert.deepEqual(
    rc.declarations.map((decl) => [decl.qualifier, decl.syntax]),
    [
      ['', 'function'],
      ['A.', 'method'],
      ['B.', 'method'],
    ],
  );
});

test('Python same-quote nested f-strings guard renames fail-closed', () => {
  const source = 'def g(d, k):\n    return f"{d["k"]}"\n';
  const paramPlan = planFor(source, 'def g', 'python', (model) =>
    edited(model, { names: { 0: 'm' } }),
  ).plan;
  assert.equal(paramPlan.ok, false);
  assert.ok(
    paramPlan.errors.some(
      (error) => /f-string/.test(error.message) && /2/.test(error.message) && /插值/.test(error.message),
    ),
    JSON.stringify(paramPlan.errors),
  );
  const functionPlan = planFor(source, 'def g', 'python', (model) =>
    edited(model, { name: 'h' }),
  ).plan;
  assert.equal(functionPlan.ok, false);
  assert.ok(functionPlan.errors.some((error) => /2/.test(error.message)));

  const safe = 'def g(d, k):\n    return f"{d}"\n';
  const safePlan = planFor(safe, 'def g', 'python', (model) =>
    edited(model, { names: { 1: 'm' } }),
  ).plan;
  assert.equal(safePlan.ok, true, JSON.stringify(safePlan.errors));
  const bodyRef = 'def g(d, k):\n    return f"{k}"\n';
  const bodyRefPlan = planFor(bodyRef, 'def g', 'python', (model) =>
    edited(model, { names: { 1: 'm' } }),
  ).plan;
  assert.equal(bodyRefPlan.ok, false);
  assert.ok(bodyRefPlan.errors.some((error) => /f-string/.test(error.message)));
});

test('Python comment-only parameter blocks fail closed with a dedicated reason', () => {
  const cases = [
    'def f(\n    a,\n    b,  # last\n):\n    return a\n',
    'def f(\n    a,\n    # note\n):\n    return a\n',
    'def f(  # no params\n):\n    return 1\n',
  ];
  for (const source of cases) {
    const analysis = analyze(source, 'def f', 'python');
    assert.equal(analysis.ok, false, source);
    assert.equal(analysis.code, 'not-a-function', source);
    assert.match(analysis.message, /仅含注释|comment-only/i, analysis.message);
    assert.ok(!/解包/.test(analysis.message), analysis.message);
    assert.deepEqual(listDeclarations(source, classifyCode(source, 'py'), langInfo('python')), []);
  }

  const attached = 'def f(\n    a,\n    # note\n    b,\n):\n    return a\n';
  const model = mustAnalyze(attached, 'def f', 'python').model;
  assert.deepEqual(model.params.map((param) => param.name), ['a', 'b']);
});

test('Python multi-line decorators are scanned for forbidden property accessors', () => {
  const propertyAbove = '@property\n@some.decorator(\n    arg\n)\ndef value(self, x):\n    return x\n';
  const blocked = analyze(propertyAbove, 'def value', 'python');
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'not-a-function');
  assert.match(blocked.message, /property/);

  const trailingComment = '@property\n@decorator(\narg\n)  # comment\ndef value(self, x):\n    return x\n';
  assert.equal(analyze(trailingComment, 'def value', 'python').ok, false);

  const allowed = '@some.decorator(\n    arg\n)\ndef value(self, x):\n    return x\n';
  const allowedAnalysis = mustAnalyze(allowed, 'def value', 'python');
  assert.equal(allowedAnalysis.model.name, 'value');
  assert.equal(allowedAnalysis.model.headStart, allowed.indexOf('def value'));

  const allowedMulti = '@staticmethod\n@some.decorator(\narg\n)\ndef value(self, x):\n    return x\n';
  assert.equal(mustAnalyze(allowedMulti, 'def value', 'python').model.name, 'value');
});

test('Python linked declarations: parameter rename fails closed on f-string bodies', () => {
  const branch = [
    'import sys',
    'if sys.version_info >= (3, 10):',
    '    def f(a):',
    '        return a',
    'else:',
    '    def f(a):',
    '        return f"{a}"',
    '',
  ].join('\n');
  const { plan } = planFor(branch, 'def f', 'python', (model) =>
    edited(model, { names: { 0: 'x' } }),
  );
  assert.equal(plan.ok, false);
  assert.equal(plan.edits.length, 0);
  assert.ok(
    plan.errors.some((error) => /f-string/.test(error.message) && /7/.test(error.message)),
    JSON.stringify(plan.errors),
  );

  // Linked declarations may use a different parameter name at the same slot.
  const differing = 'def f(a):\n    return a\ndef f(b):\n    return f"{b}"\n';
  const diffPlan = planFor(differing, 'def f', 'python', (model) =>
    edited(model, { names: { 0: 'x' } }),
  ).plan;
  assert.equal(diffPlan.ok, false);
  assert.ok(
    diffPlan.errors.some((error) => /f-string/.test(error.message) && /4/.test(error.message)),
    JSON.stringify(diffPlan.errors),
  );

  // Normal same-scope repeated definitions without f-strings still rename and
  // synchronize both bodies.
  const normal = 'def f(a):\n    return 1\ndef f(a):\n    return a + 2\n';
  const normalPlan = planFor(normal, 'def f', 'python', (model) =>
    edited(model, { names: { 0: 'x' } }),
  ).plan;
  assert.equal(normalPlan.ok, true, JSON.stringify(normalPlan.errors));
  assert.equal(normalPlan.stats.syncedDeclarations, 1);
  assert.equal(
    applyEdits(normal, normalPlan.edits),
    'def f(x):\n    return 1\ndef f(x):\n    return x + 2\n',
  );
});

test('Python linked declarations: usage covers linked CODE and f-string bodies', () => {
  const branch = [
    'import sys',
    'if sys.version_info >= (3, 10):',
    '    def f(a):',
    '        return 1',
    'else:',
    '    def f(a):',
    '        return f"{a}"',
    '',
  ].join('\n');
  const branchAnalysis = mustAnalyze(branch, 'def f', 'python');
  const branchUsage = findParameterUsages(
    branch,
    branchAnalysis.mask,
    branchAnalysis.model,
    0,
  );
  assert.ok(branchUsage.count > 0, 'linked f-string body counts as a usage');
  assert.deepEqual(branchUsage.lines, [7]);
  assert.equal(branchUsage.uncertain, false);
  assert.deepEqual(branchUsage.names, ['a']);

  const code = 'def f(a):\n    return 1\ndef f(a):\n    return a + 2\n';
  const codeAnalysis = mustAnalyze(code, 'def f', 'python');
  const codeUsage = findParameterUsages(code, codeAnalysis.mask, codeAnalysis.model, 0);
  assert.ok(codeUsage.count > 0, 'linked CODE body counts as a usage');
  assert.deepEqual(codeUsage.lines, [4]);

  const differing = 'def f(a):\n    return 1\ndef f(b):\n    return b\n';
  const diffAnalysis = mustAnalyze(differing, 'def f', 'python');
  const diffUsage = findParameterUsages(differing, diffAnalysis.mask, diffAnalysis.model, 0);
  assert.ok(diffUsage.count > 0, 'linked declaration uses its own parameter name at the same slot');
  assert.deepEqual(diffUsage.lines, [4]);
  assert.deepEqual(diffUsage.names, ['a'], 'returned names stay the primary parameter names');
});

