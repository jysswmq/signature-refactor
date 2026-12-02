import { readFileSync } from 'node:fs';

/** Read a C fixture without coupling tests to the demo files in `samples/`. */
export function readFixture(name) {
  return readFileSync(new URL(`./fixtures/c/${name}`, import.meta.url), 'utf8');
}
