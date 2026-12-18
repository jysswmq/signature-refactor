/**
 * Tiny bounded-concurrency helper shared by the workspace scanner and the
 * call-site confidence resolver. Keeps two promises:
 *
 *   - at most `concurrency` workers run at the same time,
 *   - results keep the input order, so callers get deterministic output even
 *     when the underlying VS Code requests finish out of order.
 *
 * Cancellation is cooperative: `isCancelled` is checked before every task; when
 * it turns true the pool stops handing out work and reports `cancelled` so the
 * caller can discard partial results.
 */

export const DEFAULT_CONCURRENCY = 4;
export const MAX_CONCURRENCY = 8;

/**
 * @template T, R
 * @param {T[]} items
 * @param {number|undefined} concurrency
 * @param {(item: T, index: number) => Promise<R>} worker
 * @param {() => boolean} [isCancelled]
 * @returns {Promise<{results: (R|undefined)[], cancelled: boolean}>}
 */
export async function mapLimit(items, concurrency, worker, isCancelled) {
  const list = Array.isArray(items) ? items : [];
  const results = new Array(list.length);
  if (list.length === 0) return { results, cancelled: false };

  const requested = Number(concurrency);
  const limit = Number.isFinite(requested) && requested >= 1
    ? Math.min(MAX_CONCURRENCY, Math.floor(requested))
    : DEFAULT_CONCURRENCY;
  const workers = Math.min(limit, list.length);
  const check = typeof isCancelled === 'function' ? isCancelled : () => false;

  let next = 0;
  let cancelled = false;

  async function run() {
    for (;;) {
      if (check()) {
        cancelled = true;
        return;
      }
      const index = next++;
      if (index >= list.length) return;
      results[index] = await worker(list[index], index);
    }
  }

  await Promise.all(Array.from({ length: workers }, run));
  return { results, cancelled };
}
