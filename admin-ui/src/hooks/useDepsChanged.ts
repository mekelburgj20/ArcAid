import { useState } from 'react';

/**
 * True on the render where any of `deps` differs (Object.is, like an effect's
 * deps) from the render before; false on the first render. Lets a component
 * reset a piece of state DURING the render that changes its inputs, the
 * pattern React recommends over a reset effect (no extra commit with the old
 * value, X8):
 *
 *   const filtersChanged = useDepsChanged([search, sortKey]);
 *   if (filtersChanged) setPage(1);
 */
export function useDepsChanged(deps: readonly unknown[]): boolean {
  const [seen, setSeen] = useState(deps);
  const changed = deps.length !== seen.length || deps.some((d, i) => !Object.is(d, seen[i]));
  if (changed) setSeen(deps);
  return changed;
}
