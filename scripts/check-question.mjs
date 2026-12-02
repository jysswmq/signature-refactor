/**
 * Prints what the parser sees for samples/question.c, from both the nested
 * declaration and a call site. Useful when changing the declarator parser.
 */

import { readFileSync } from 'node:fs';
import { analyzeText } from '../src/host/session.js';
import { buildHierarchy } from '../src/core/hierarchy.js';
import { describeEditable } from '../src/core/plan.js';

const text = readFileSync(new URL('../samples/question.c', import.meta.url), 'utf8');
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
  const editable = analysis.editable || describeEditable(model, text, analysis.mask);
  const hierarchy = buildHierarchy(model, { typedefs: analysis.typedefs });
  console.log(
    `${label} -> L${analysis.lineOf(model.nameStart)} ${model.signatureText}`,
  );
  console.log(
    `  return=${JSON.stringify(model.returnType.text)} structureOnly=${editable.structureOnly}` +
      ` returnTypeReadonly=${!editable.returnType} reorder=${editable.reorder}` +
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
  if (hierarchy.root) {
    const aliases = [];
    const walk = (node) => {
      if (node.aliasName) {
        aliases.push(
          `${node.key}: ${node.aliasName}${node.truncated ? ' (truncated)' : ''}${
            node.cycle ? ' (cycle)' : ''
          } -> ${node.expandedTypeText}`,
        );
      }
      for (const child of node.children || []) walk(child);
    };
    walk(hierarchy.root);
    if (aliases.length > 0) console.log(`  typedef aliases:\n    ${aliases.join('\n    ')}`);
  }
}
