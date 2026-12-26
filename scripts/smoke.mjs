/** Ad-hoc end-to-end smoke test on the bundled samples (not part of `npm test`). */
import { readFileSync } from 'node:fs';
import { analyzeText } from '../src/host/session.js';
import { buildPlan } from '../src/core/plan.js';
import { applyEdits } from '../src/core/text.js';

function run(file, langId, needle, mutate) {
  const text = readFileSync(file, 'utf8');
  const offset = text.indexOf(needle);
  const analysis = analyzeText(text, offset, langId);
  if (!analysis.ok) {
    console.log(`${file}: ${analysis.message}`);
    return;
  }
  const edited = mutate(analysis.model, (model) => ({
    name: model.name,
    returnType: model.returnType.text,
    params: model.params.map((p) => ({ id: p.index, name: p.name, type: p.type })),
  }));
  const plan = buildPlan({
    text,
    mask: analysis.mask,
    info: analysis.info,
    model: analysis.model,
    edited,
    sites: analysis.sites,
    options: {},
  });
  console.log(`\n=== ${file} — ${analysis.model.name} (${analysis.sites.length} call sites)`);
  console.log('ok:', plan.ok, JSON.stringify(plan.errors));
  console.log('stats:', JSON.stringify(plan.stats));
  if (!plan.ok) return;
  const result = applyEdits(text, plan.edits);
  const before = text.split('\n');
  const after = result.split('\n');
  for (let i = 0; i < Math.max(before.length, after.length); i++) {
    if (before[i] === after[i]) continue;
    if (before[i] !== undefined) console.log(`- ${before[i]}`);
    if (after[i] !== undefined) console.log(`+ ${after[i]}`);
  }
}

run('samples/demo.cpp', 'cpp', 'format_record', (model) => {
  const order = [2, 0, 1]; // verbose, record, indent
  return {
    name: 'render_record',
    returnType: 'std::string',
    params: order.map((id) => ({
      id,
      name: { 0: 'record', 1: 'indent', 2: 'verbose' }[id],
      type: model.params[id].type,
    })),
  };
});

run('samples/demo.ts', 'typescript', 'send', (model) => {
  const order = [1, 0, 2]; // options, to, retries
  return {
    name: 'dispatch',
    returnType: 'Promise<boolean>',
    params: order.map((id) => ({
      id,
      name: { 0: 'recipient', 1: 'options', 2: 'retries' }[id],
      type: model.params[id].type,
    })),
  };
});

run('samples/demo.py', 'python', 'join_values', (model) => {
  const order = [1, 0, 2]; // values, prefix, separator
  return {
    name: 'merge_values',
    returnType: 'str',
    params: order.map((id) => ({
      id,
      name: { 0: 'label', 1: 'items', 2: 'delimiter' }[id],
      type: model.params[id].type,
    })),
  };
});
