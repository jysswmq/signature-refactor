/**
 * Prints what the parser sees for samples/question.c, from both the nested
 * declaration and a call site. Useful when changing the declarator parser.
 */

import { readFileSync } from 'node:fs';
import { analyzeText } from '../src/host/session.js';
import { buildHierarchy } from '../src/core/hierarchy.js';

const text = readFileSync('samples/question.c', 'utf8');
const declaration = text.indexOf('Function_shift');
const call = text.lastIndexOf('Function_shift');

for (const [label, offset] of [
  ['declaration', declaration],
  ['call site', call],
]) {
  const analysis = analyzeText(text, offset, 'c');
  if (!analysis.ok) {
    console.log(`${label} -> FAILED: ${analysis.message}`);
    continue;
  }
  const model = analysis.model;
  const hierarchy = buildHierarchy(model);
  console.log(
    `${label} -> L${analysis.lineOf(model.nameStart)} ${model.signatureText}`,
  );
  console.log(
    `  return=${JSON.stringify(model.returnType.text)} structureOnly=${model.structureOnly}` +
      ` fromCallSite=${Boolean(analysis.fromCallSite)} calls=${analysis.sites.length}`,
  );
  console.log(
    `  params: ${model.params
      .map((param) => `${param.name || '<unnamed>'}: ${param.type}`)
      .join(' | ')}`,
  );
  console.log(
    `  hierarchy: available=${hierarchy.available} nested=${hierarchy.nestedCount}` +
      (hierarchy.root ? ` root=${hierarchy.root.name}` : ''),
  );
}
