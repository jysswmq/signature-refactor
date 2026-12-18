import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Create a throwaway directory under the OS temp directory and remove it when
 * Node exits, so tests never write build bundles or generated artifacts into
 * the repository.
 */
export function createTempDir(name) {
  const safe = String(name || 'test').replace(/[^a-z0-9_-]+/gi, '-');
  const dir = mkdtempSync(join(tmpdir(), `sigref-${safe}-`));
  process.once('exit', () => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // A lingering child process can still hold files on Windows; leaving a
      // temp directory behind is better than failing an otherwise passing run.
    }
  });
  return dir;
}
