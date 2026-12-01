import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { classifyCode, KIND } from '../src/core/lex.js';
import {
  applyEdits,
  findWordAt,
  matchClose,
  splitTopLevel,
  trimRange,
} from '../src/core/text.js';
import { analyzeAt, parseDeclaration } from '../src/core/signature.js';
import { findCallSites } from '../src/core/callsites.js';
import { buildPlan, previewSignature } from '../src/core/plan.js';
import { buildHierarchy } from '../src/core/hierarchy.js';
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

/** Shorthand: rename/reorder helper producing the `edited` payload. */
function edited(model, { name, returnType, names = {}, types = {}, order } = {}) {
  const params = model.params.map((param, index) => ({
    id: index,
    name: names[index] !== undefined ? names[index] : param.name,
    type: types[index] !== undefined ? types[index] : param.type,
  }));
  const ordered = order ? order.map((id) => params[id]) : params;
  return {
    name: name !== undefined ? name : model.name,
    returnType: returnType !== undefined ? returnType : model.returnType.text,
    params: ordered,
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

test('parses the function-pointer-returning declaration from question.c', () => {
  const text = readFileSync(new URL('../samples/question.c', import.meta.url), 'utf8');
  const { model } = mustAnalyze(text, 'int (*Function_shift', 'c');

  assert.equal(model.name, 'Function_shift');
  assert.equal(model.returnType.text, 'int (*)(int, int)');
  assert.equal(model.returnType.synthetic, true);
  assert.equal(model.structureOnly, true);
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
  assert.equal(named.structureOnly, true);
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
  const text = readFileSync(new URL('../samples/question.c', import.meta.url), 'utf8');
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

test('keeps nested declarators read-only in the edit planner', () => {
  const text = readFileSync(new URL('../samples/question.c', import.meta.url), 'utf8');

  const identity = planFor(text, 'int (*Function_shift', 'c', (model) => edited(model));
  assert.equal(identity.plan.ok, true, JSON.stringify(identity.plan.errors));
  assert.equal(identity.plan.stats.changed, false);

  const rename = planFor(text, 'int (*Function_shift', 'c', (model) =>
    edited(model, { name: 'UseShift' }),
  ).plan;
  assert.equal(rename.ok, false);
  assert.match(rename.errors[0].message, /只读|read-only/i);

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

test('does not treat call statements as declarations', () => {
  const text = 'void run() {\n  helper(1, 2);\n  obj.method(3);\n}\nvoid helper(int a, int b) {}\n';
  const analysis = analyzeAt(text, offsetOf(text, 'helper(1'), 'cpp');
  assert.equal(analysis.ok, true);
  assert.equal(analysis.fromCallSite, true);
  assert.equal(analysis.model.name, 'helper');
  assert.equal(analysis.model.params.length, 2);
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
