/**
 * Remove generated build/test artifacts without touching tracked sources.
 *
 * `media/panel.js` is a generated esbuild bundle, but it is also kept in git
 * (and listed in .vscodeignore inputs for packaging), so `clean` leaves it
 * alone; `npm run build` refreshes it.
 */

import { existsSync, readdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');

const targets = ['dist', '.preview', 'test/.tmp', '.tmp', 'coverage'];
for (const relative of targets) {
  const absolute = resolve(root, relative);
  if (!existsSync(absolute)) continue;
  rmSync(absolute, { recursive: true, force: true });
  console.log(`[clean] removed ${relative}`);
}

// Root-level `.vsix` packages produced by `npm run vsix`.
let removedVsix = 0;
for (const name of readdirSync(root)) {
  if (!/^signature-refactor-.*\.vsix$/.test(name)) continue;
  rmSync(resolve(root, name), { force: true });
  console.log(`[clean] removed ${name}`);
  removedVsix++;
}
if (removedVsix === 0) console.log('[clean] nothing else to remove');
