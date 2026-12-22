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
import { analyzeAt, findDeclarations } from '../src/core/signature.js';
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
import { langInfo } from '../src/core/lang.js';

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
  const ts = mustAnalyze(tsText, 'greet', 'ts');
  assert.deepEqual(
    verifyRendered({
      originalText: tsText,
      newText: `${tsText}// later\n`,
      edits: [{ start: tsText.length, end: tsText.length, newText: '// later\n' }],
      model: ts.model,
      edited: edited(ts.model),
      info: ts.info,
      langId: 'ts',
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

  // Go / Rust / Kotlin spell parameters differently; appending through the
  // C-family formatter would produce invalid code, so addition is not offered.
  for (const [langId, source] of [
    ['go', 'func f(a int) {}\n'],
    ['rust', 'fn f(a: i32) {}\n'],
    ['kotlin', 'fun f(a: Int) {}\n'],
  ]) {
    const analysis = mustAnalyze(source, 'f(', langId);
    const edit = describeEditable(analysis.model, source, analysis.mask);
    assert.equal(
      canAddParameter(analysis.model, source, analysis.mask, edit, analysis.info),
      false,
      langId,
    );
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
  const tsAnalysis = mustAnalyze(ts, 'function pick', 'ts');
  const pattern = findParameterUsages(ts, tsAnalysis.mask, tsAnalysis.model, 0);
  assert.equal(pattern.uncertain, true);
  assert.equal(pattern.count, 1);
  assert.deepEqual(pattern.lines, [2]);
});

