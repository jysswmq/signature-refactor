import { readFileSync } from 'node:fs';
import { analyzeText } from '../src/host/session.js';

const text = readFileSync('samples/question.c', 'utf8');
for (const needle of ['square_of_distance(x, y, z);', 'void square_of_distance']) {
  const offset = text.indexOf(needle) + (needle.startsWith('void ') ? 5 : 0);
  const analysis = analyzeText(text, offset, 'c');
  if (!analysis.ok) {
    console.log(`"${needle}" -> FAILED: ${analysis.message}`);
    continue;
  }
  console.log(
    `"${needle}" -> name=${analysis.model.name} return=${JSON.stringify(analysis.model.returnType.text)} kind=${analysis.model.kind} fromCallSite=${analysis.fromCallSite} params=${analysis.model.params.length}`,
  );
  console.log('  call sites:', analysis.sites.map((s) => `L${analysis.lineOf(s.nameStart)}:${s.callText.trim()}`));
  const decls = analysis.declarations.map((d) => `L${analysis.lineOf(d.nameStart)} kind=${d.kind} return=${JSON.stringify(d.returnType.text)}`);
  console.log('  declarations:', decls);
}
