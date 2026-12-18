/**
 * The smallest and largest of a list of numbers, by a loop. `Math.min(...list)` passes every item as an argument,
 * and V8 stops at about 125,000 of them ("Maximum call stack size exceeded"): a usage export or a send log is often
 * longer. An empty list gives Infinity and -Infinity, as Math.min() and Math.max() do.
 */
export function minOf(list: Iterable<number>): number {
  let m = Number.POSITIVE_INFINITY;
  for (const v of list) if (v < m) m = v;
  return m;
}

export function maxOf(list: Iterable<number>): number {
  let m = Number.NEGATIVE_INFINITY;
  for (const v of list) if (v > m) m = v;
  return m;
}
