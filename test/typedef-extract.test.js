import test from 'node:test';
import assert from 'node:assert/strict';

import { readFixture } from './fixtures.js';
import { analyzeAt } from '../src/core/signature.js';
import { applyEdits } from '../src/core/text.js';
import { verifyRendered } from '../src/core/plan.js';
import {
  canExtractTypedef,
  extractTypedef,
  suggestTypedefName,
} from '../src/core/typedef-extract.js';

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function analyze(text, needle, langId = 'c') {
  const index = text.indexOf(needle);
  assert.ok(index >= 0, `needle not found: ${needle}`);
  const analysis = analyzeAt(text, index, langId);
  assert.equal(analysis.ok, true, analysis.message);
  return analysis;
}

function analyzeDefinition(text, needle, after, langId = 'c') {
  const from = text.indexOf(after);
  assert.ok(from >= 0, `anchor not found: ${after}`);
  const index = text.indexOf(needle, from);
  assert.ok(index >= 0, `needle not found after ${after}: ${needle}`);
  const analysis = analyzeAt(text, index, langId);
  assert.equal(analysis.ok, true, analysis.message);
  return analysis;
}

function paramIndex(analysis, name) {
  const index = analysis.model.params.findIndex((param) => param.name === name);
  assert.ok(index >= 0, `parameter not found: ${name}`);
  return index;
}

function extraction(analysis, name, newName) {
  return extractTypedef(analysis, paramIndex(analysis, name), newName);
}

function verifyExtraction(analysis, result) {
  const index = result.stats.paramIndex;
  return verifyRendered({
    originalText: analysis.text,
    newText: result.newText,
    edits: result.edits,
    model: analysis.model,
    edited: {
      name: analysis.model.name,
      returnType: analysis.model.returnType.text,
      params: analysis.model.params.map((param, id) => ({
        id,
        name: param.name,
        type: id === index ? result.typedefName : param.type,
      })),
    },
    info: analysis.info,
    langId: analysis.langId,
    mask: analysis.mask,
    extraction: {
      name: result.typedefName,
      paramIndex: index,
      typedefStart: result.typedefStart,
    },
  });
}

/* ------------------------------------------------------------------ */
/* exact declarator spans                                              */
/* ------------------------------------------------------------------ */

test('nested parameter metadata excludes adjacent comments', () => {
  const text = readFixture('nested-comments.c');
  const analysis = analyze(text, 'make_runner');
  const flags = analysis.model.params[0];
  const stage = analysis.model.params[1];

  assert.equal(flags.name, 'flags');
  assert.equal(
    text.slice(flags.declaratorStart, flags.declaratorEnd),
    'int flags',
    'the leading /* bits */ comment is not part of the declarator',
  );

  assert.equal(stage.name, 'stage');
  assert.equal(stage.typeSynthetic, true);
  assert.equal(
    text.slice(stage.declaratorStart, stage.declaratorEnd),
    'int (*stage)(StageCallback, int)',
    'the trailing // stage comment is not part of the declarator',
  );
});

test('default values are excluded from the declarator span', () => {
  const text = 'void register_cb(int (*cb)(int) = nullptr);\n';
  const analysis = analyze(text, 'register_cb', 'cpp');
  const cb = analysis.model.params[0];

  assert.equal(cb.defaultValue, 'nullptr');
  assert.equal(text.slice(cb.declaratorStart, cb.declaratorEnd), 'int (*cb)(int)');
});

/* ------------------------------------------------------------------ */
/* extraction                                                          */
/* ------------------------------------------------------------------ */

test('extracts a nested parameter after its typedef dependency', () => {
  const text = readFixture('nested-comments.c');
  const analysis = analyze(text, 'make_runner');

  assert.equal(suggestTypedefName(analysis, paramIndex(analysis, 'stage')), 'StageCallbackType');
  const result = extraction(analysis, 'stage');
  assert.equal(result.ok, true, result.errors[0]?.message);

  assert.equal(result.typedefName, 'StageCallbackType');
  assert.equal(result.typedefText, 'typedef int (*StageCallbackType)(StageCallback, int);');
  assert.equal(result.insertPos, text.indexOf('int (*make_runner'));
  assert.equal(result.typedefStart, result.insertPos);

  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  assert.deepEqual(result.edits, [
    {
      start: result.insertPos,
      end: result.insertPos,
      newText: `typedef int (*StageCallbackType)(StageCallback, int);${eol}${eol}`,
    },
    {
      start: text.indexOf('int (*stage)'),
      end: text.indexOf('int (*stage)') + 'int (*stage)(StageCallback, int)'.length,
      newText: 'StageCallbackType stage',
    },
  ]);
  assert.equal(applyEdits(text, result.edits), result.newText);
  const expected = [
    '/* Runner factory: the returned pointer is called by the scheduler. */',
    'typedef int (*StageCallback)(int, int);',
    '',
    'typedef int (*StageCallbackType)(StageCallback, int);',
    '',
    'int (*make_runner(',
    '    int flags,                              /* bits */',
    '    StageCallbackType stage        // stage',
    '))(StageCallback, int) {',
    '    return stage;',
    '}',
    '',
    'int run_all(int primary_stage, int count) {',
    '    int (*runner)(StageCallback, int) = make_runner(',
    '        2,                                  /* flags */',
    '        primary_stage                       /* stage */',
    '    );',
    '    return runner(count, count);',
    '}',
  ].join(eol);
  assert.equal(result.newText, `${expected}${eol}`);
  assert.deepEqual(result.stats, {
    changed: true,
    editCount: 2,
    insertedTypedef: true,
    paramIndex: 1,
    typedefName: 'StageCallbackType',
  });
  assert.deepEqual(verifyExtraction(analysis, result), { ok: true });
});

test('uses the parameter name when the type has no local typedef', () => {
  const text =
    '#include <stdint.h>\n\nint (*factory(int (*stage)(int, int)))(int, int) { return stage; }\n';
  const analysis = analyze(text, 'factory');

  assert.equal(suggestTypedefName(analysis, 0), 'StageType');
  const result = extraction(analysis, 'stage');
  assert.equal(result.ok, true, result.errors[0]?.message);
  assert.equal(
    result.newText,
    [
      '#include <stdint.h>',
      '',
      'typedef int (*StageType)(int, int);',
      '',
      'int (*factory(StageType stage))(int, int) { return stage; }',
    ].join('\n') + '\n',
  );
});

test('honours a custom name and reports taken or invalid names', () => {
  const text = readFixture('nested-comments.c');
  const analysis = analyze(text, 'make_runner');

  const custom = extraction(analysis, 'stage', 'StageAlias');
  assert.equal(custom.ok, true, custom.errors[0]?.message);
  assert.equal(custom.typedefName, 'StageAlias');
  assert.match(custom.newText, /typedef int \(\*StageAlias\)\(StageCallback, int\);/);
  assert.match(custom.newText, /StageAlias stage/);

  assert.equal(extraction(analysis, 'stage', 'run_all').errors[0].code, 'nameTaken');
  assert.equal(extraction(analysis, 'stage', 'int').errors[0].code, 'invalidName');
  assert.equal(extraction(analysis, 'stage', 'make_runner').errors[0].code, 'nameTaken');
});

test('adds a numeric suffix when the suggested alias already exists', () => {
  const text =
    'typedef int (*StageCallback)(int, int);\n' +
    'typedef int (*StageCallbackType)(int, int);\n' +
    '\n' +
    'int (*factory(int (*stage)(StageCallback, int)))(int, int) { return stage; }\n';
  const analysis = analyze(text, 'factory');
  const index = paramIndex(analysis, 'stage');

  assert.equal(suggestTypedefName(analysis, index), 'StageCallbackType2');
  const result = extractTypedef(analysis, index);
  assert.equal(result.ok, true, result.errors[0]?.message);
  assert.equal(result.typedefText, 'typedef int (*StageCallbackType2)(StageCallback, int);');
});

test('an empty custom name falls back to the suggestion', () => {
  const text = readFixture('nested-comments.c');
  const analysis = analyze(text, 'make_runner');
  const result = extraction(analysis, 'stage', '   ');
  assert.equal(result.ok, true);
  assert.equal(result.typedefName, 'StageCallbackType');
});

/* ------------------------------------------------------------------ */
/* insertion + dependency order                                        */
/* ------------------------------------------------------------------ */

test('keeps preprocessor directives above the generated typedef', () => {
  const text = '#include <stdint.h>\n#define LIMIT 4\n\nvoid drive(int (*cb)(int));\n';
  const analysis = analyze(text, 'drive');
  const result = extraction(analysis, 'cb');

  assert.equal(result.ok, true, result.errors[0]?.message);
  assert.equal(
    result.newText,
    [
      '#include <stdint.h>',
      '#define LIMIT 4',
      '',
      'typedef int (*CbType)(int);',
      '',
      'void drive(CbType cb);',
    ].join('\n') + '\n',
  );
});

test('rejects extraction when the referenced typedef is declared later', () => {
  const text =
    'int (*factory(int (*cb)(Later)))(int) { return cb; }\ntypedef int (*Later)(int);\n';
  const analysis = analyze(text, 'factory');
  const index = paramIndex(analysis, 'cb');

  assert.equal(canExtractTypedef(analysis, index), false);
  assert.equal(suggestTypedefName(analysis, index), '');
  assert.equal(extractTypedef(analysis, index).errors[0].code, 'dependency');
});

test('preserves CRLF when inserting the typedef', () => {
  const text =
    '#include <stdint.h>\r\n\r\nint (*factory(int (*stage)(int, int)))(int, int) { return stage; }\r\n';
  const analysis = analyze(text, 'factory');
  const result = extraction(analysis, 'stage');

  assert.equal(result.ok, true, result.errors[0]?.message);
  assert.equal(
    result.newText,
    '#include <stdint.h>\r\n\r\ntypedef int (*StageType)(int, int);\r\n\r\n' +
      'int (*factory(StageType stage))(int, int) { return stage; }\r\n',
  );
});

test('top placement lands below includes and the leading typedef block', () => {
  const text = readFixture('typedef-placement.c');
  const analysis = analyze(text, 'render_pipeline');
  const index = paramIndex(analysis, 'stage');
  const local = extractTypedef(analysis, index);
  const top = extractTypedef(analysis, index, undefined, { placement: 'top' });

  assert.equal(local.ok, true, local.errors[0]?.message);
  assert.equal(top.ok, true, top.errors[0]?.message);
  assert.ok(
    local.insertPos > text.indexOf('void unrelated'),
    'the default placement stays next to the target declaration',
  );
  assert.ok(
    top.insertPos > text.indexOf('typedef StageCallback (*PipelineHandler)'),
    'the top placement follows the typedef it depends on',
  );
  assert.ok(
    top.insertPos <= text.indexOf('void unrelated'),
    'the top placement stays with the leading typedef block',
  );
  assert.deepEqual(verifyExtraction(analysis, top), { ok: true });
});

test('extraction below a banner still lands after its typedef dependency', () => {
  const text = readFixture('commented-prototype.c');
  const analysis = analyze(text, 'render_pipeline');
  const result = extraction(analysis, 'stage');

  assert.equal(result.ok, true, result.errors[0]?.message);
  assert.equal(result.typedefText, 'typedef int (*StageCallbackType)(StageCallback, int);');
  assert.ok(
    result.insertPos > text.indexOf('typedef StageCallback (*PipelineHandler)'),
    'the generated typedef follows the typedef it references',
  );
  assert.ok(
    result.insertPos < text.indexOf('void render_pipeline'),
    'the generated typedef stays before the prototype',
  );
  assert.deepEqual(verifyExtraction(analysis, result), { ok: true });
});

test('extracting from a later definition never inserts inside the previous function', () => {
  const text = readFixture('commented-prototype.c');
  const analysis = analyzeDefinition(text, 'render_pipeline', 'return 0;');
  assert.equal(analysis.model.kind, 'definition');

  const result = extraction(analysis, 'stage');
  assert.equal(result.ok, true, result.errors[0]?.message);
  const mainClose = text.indexOf('}', text.indexOf('int main')) + 1;
  const definitionStart = text.indexOf('void render_pipeline', text.indexOf('void process_array'));

  assert.ok(result.insertPos > mainClose, 'the typedef is not inserted inside main');
  assert.ok(result.insertPos <= definitionStart, 'the typedef is inserted before the definition');
  assert.deepEqual(verifyExtraction(analysis, result), { ok: true });
});

/* ------------------------------------------------------------------ */
/* comments + multiline declarators                                    */
/* ------------------------------------------------------------------ */

test('internal declarator comments move into the typedef', () => {
  const text = 'int (*factory(int (*cb)(int /* argc */, char **argv)))(int);\n';
  const analysis = analyze(text, 'factory');
  const result = extraction(analysis, 'cb');

  assert.equal(result.ok, true, result.errors[0]?.message);
  assert.equal(result.typedefText, 'typedef int (*CbType)(int /* argc */, char **argv);');
  assert.equal(
    result.newText,
    'typedef int (*CbType)(int /* argc */, char **argv);\n\n' +
      'int (*factory(CbType cb))(int);\n',
  );
  assert.deepEqual(verifyExtraction(analysis, result), { ok: true });
});

test('multiline declarator layout survives extraction', () => {
  const text =
    'int (*factory(\n' +
    '    int (*cb)(\n' +
    '        int /* argc */,\n' +
    '        char **argv\n' +
    '    )\n' +
    '))(int);\n';
  const analysis = analyze(text, 'factory');
  const result = extraction(analysis, 'cb');

  assert.equal(result.ok, true, result.errors[0]?.message);
  assert.equal(
    result.typedefText,
    [
      'typedef int (*CbType)(',
      '        int /* argc */,',
      '        char **argv',
      '    );',
    ].join('\n'),
  );
  assert.equal(
    result.newText,
    [
      'typedef int (*CbType)(',
      '        int /* argc */,',
      '        char **argv',
      '    );',
      '',
      'int (*factory(',
      '    CbType cb',
      '))(int);',
    ].join('\n') + '\n',
  );
});

/* ------------------------------------------------------------------ */
/* unsupported shapes                                                  */
/* ------------------------------------------------------------------ */

test('rejects ordinary, unnamed and variadic parameters', () => {
  const ordinary = analyze('void drive(int a);\n', 'drive');
  assert.equal(canExtractTypedef(ordinary, 0), false);
  assert.equal(extractTypedef(ordinary, 0).errors[0].code, 'notNested');

  const unnamed = analyze('int (*factory(int (*)(int)))(int);\n', 'factory');
  assert.equal(extractTypedef(unnamed, 0).errors[0].code, 'unnamed');

  const variadic = analyze(
    'void logf(const char *fmt, int (*cb)(int), ...);\n',
    'logf',
  );
  assert.equal(extractTypedef(variadic, 2).errors[0].code, 'notNested');
});

test('rejects templates, nested scopes, non-C++ sources and bad indexes', () => {
  const template = analyze(
    'template <typename T>\nvoid register_cb(int (*cb)(T));\n',
    'register_cb',
    'cpp',
  );
  assert.equal(extractTypedef(template, 0).errors[0].code, 'template');

  const nested = analyze(
    'namespace app {\nint (*factory(int (*cb)(int)))(int);\n}\n',
    'factory',
    'cpp',
  );
  assert.equal(extractTypedef(nested, 0).errors[0].code, 'notTopLevel');

  const ts = analyze(
    'function drive(cb: (value: number) => void) { cb(1); }\n',
    'drive',
    'typescript',
  );
  assert.equal(extractTypedef(ts, 0).errors[0].code, 'language');

  const normal = analyze('void drive(int (*cb)(int));\n', 'drive');
  assert.equal(extractTypedef(normal, -1).errors[0].code, 'param');
  assert.equal(extractTypedef(normal, 1).errors[0].code, 'param');
  assert.equal(extractTypedef(null, 0).errors[0].code, 'context');
});

/* ------------------------------------------------------------------ */
/* verifier barriers                                                   */
/* ------------------------------------------------------------------ */

test('verifyRendered rejects a typedef whose alias name was deleted', () => {
  const text = readFixture('nested-comments.c');
  const analysis = analyze(text, 'make_runner');
  const result = extraction(analysis, 'stage');
  assert.equal(result.ok, true);

  const broken = result.newText.replace(
    result.typedefText,
    'typedef int (*)(StageCallback, int);',
  );
  const verdict = verifyExtraction(analysis, { ...result, newText: broken });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.reason, 'the validator must expose a failure reason');
});

test('verifyRendered rejects lost comments during extraction', () => {
  const text = readFixture('nested-comments.c');
  const analysis = analyze(text, 'make_runner');
  const result = extraction(analysis, 'stage');
  assert.equal(result.ok, true);

  const broken = result.newText.replace('// stage', '');
  assert.notEqual(broken, result.newText);
  assert.deepEqual(
    verifyExtraction(analysis, { ...result, newText: broken }),
    { ok: false, reason: 'typedefComments' },
  );
});

test('verifyRendered rejects a typedef inserted before its dependency', () => {
  const text = readFixture('nested-comments.c');
  const analysis = analyze(text, 'make_runner');
  const result = extraction(analysis, 'stage');
  assert.equal(result.ok, true);

  const index = result.stats.paramIndex;
  const param = analysis.model.params[index];
  const replacement = {
    start: param.declaratorStart,
    end: param.declaratorEnd,
    newText: `${result.typedefName} ${param.name}`,
  };
  const block = `${result.typedefText}\n\n`;
  const broken = block + applyEdits(text, [replacement]);
  const verdict = verifyRendered({
    originalText: text,
    newText: broken,
    edits: [{ start: 0, end: 0, newText: block }, replacement],
    model: analysis.model,
    edited: {
      name: analysis.model.name,
      returnType: analysis.model.returnType.text,
      params: analysis.model.params.map((entry, id) => ({
        id,
        name: entry.name,
        type: id === index ? result.typedefName : entry.type,
      })),
    },
    info: analysis.info,
    langId: analysis.langId,
    mask: analysis.mask,
    extraction: {
      name: result.typedefName,
      paramIndex: index,
      typedefStart: 0,
    },
  });
  assert.deepEqual(verdict, { ok: false, reason: 'typedefDependency' });
});

test('verifyRendered rejects a typedef placed after the refactored function', () => {
  const text = readFixture('nested-comments.c');
  const analysis = analyze(text, 'make_runner');
  const result = extraction(analysis, 'stage');
  assert.equal(result.ok, true);

  const index = result.stats.paramIndex;
  const param = analysis.model.params[index];
  const replacement = {
    start: param.declaratorStart,
    end: param.declaratorEnd,
    newText: `${result.typedefName} ${param.name}`,
  };
  const suffix = `\n${result.typedefText}\n`;
  const broken = applyEdits(text, [replacement]) + suffix;
  const typedefStart = broken.indexOf(result.typedefText);

  const verdict = verifyRendered({
    originalText: text,
    newText: broken,
    edits: [
      replacement,
      { start: text.length, end: text.length, newText: suffix },
    ],
    model: analysis.model,
    edited: {
      name: analysis.model.name,
      returnType: analysis.model.returnType.text,
      params: analysis.model.params.map((entry, id) => ({
        id,
        name: entry.name,
        type: id === index ? result.typedefName : entry.type,
      })),
    },
    info: analysis.info,
    langId: analysis.langId,
    mask: analysis.mask,
    extraction: {
      name: result.typedefName,
      paramIndex: index,
      typedefStart,
    },
  });
  assert.deepEqual(verdict, { ok: false, reason: 'typedefStart' });
});

test('verifyRendered deeply compares the typedef type tree, not just its text', () => {
  const text = readFixture('nested-comments.c');
  const analysis = analyze(text, 'make_runner');
  const result = extraction(analysis, 'stage');
  assert.equal(result.ok, true);

  const swapped = 'typedef int (*StageCallbackType)(int, StageCallback);';
  assert.equal(swapped.length, result.typedefText.length, 'the rendered length is unchanged');
  const broken = result.newText.replace(result.typedefText, swapped);
  assert.equal(broken.length, result.newText.length);

  assert.deepEqual(
    verifyExtraction(analysis, { ...result, newText: broken }),
    { ok: false, reason: 'typedefType' },
  );
});
