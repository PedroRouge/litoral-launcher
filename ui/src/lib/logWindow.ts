/**
 * The Console keeps up to 2000 lines and appends them in batches. Rows keyed by array index all shift on
 * every batch (the list is sliced from the front), so React repainted every row each time. A line keeps the
 * same key for its whole life instead, and only the newest lines are drawn until the player asks for more.
 */
export const LOG_PAGE = 500;

const ids = new WeakMap<object, number>();
let next = 1;

/** A stable id per line object: the same line has the same key across batches and re-slices. */
export function logKey(line: object): number {
  let id = ids.get(line);
  if (id === undefined) {
    id = next++;
    ids.set(line, id);
  }
  return id;
}

/** The newest `limit` lines, and how many older ones stay hidden. */
export function windowLines<T>(lines: readonly T[], limit: number): { shown: readonly T[]; hidden: number } {
  const hidden = Math.max(0, lines.length - limit);
  return { shown: hidden === 0 ? lines : lines.slice(hidden), hidden };
}
