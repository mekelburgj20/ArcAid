import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { backPage } from '../lib/tigerBacking';
import type { TigerColumn } from '../lib/tigerColumn';
import { tigerStripes } from '../lib/tigerStripes';

/** The viewport, its height only ever growing: a phone's address bar sliding away must not redraw the coat. */
function useViewport() {
  const [size, setSize] = useState(() => ({ width: window.innerWidth, height: window.innerHeight }));
  useEffect(() => {
    const onResize = () => setSize(was => {
      const width = window.innerWidth;
      const height = width === was.width ? Math.max(was.height, window.innerHeight) : window.innerHeight;
      return width === was.width && height === was.height ? was : { width, height };
    });
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  return size;
}

/**
 * The Speegle theme's floor (G38): tiger stripes instead of the carpet. Only
 * `ThemeFloor` mounts it, only on that theme and only while the floor is on,
 * and everything it does hangs off its own element (the "Tiger floor" rules in
 * index.css are all `.tiger-floor` or its siblings), so no other theme can
 * ever be touched by it.
 *
 * The navy is drawn only once the page's text has its backing
 * (`lib/tigerBacking.ts`): without it, text on a navy stripe can't be read.
 */
export default function TigerFloor({ column }: { column: TigerColumn }) {
  const ref = useRef<HTMLDivElement>(null);
  const { width, height } = useViewport();
  const [backed, setBacked] = useState(false);
  const art = useMemo(() => tigerStripes(width, height, column), [width, height, column]);

  useLayoutEffect(() => {
    const undo = ref.current && backPage(ref.current);
    if (!undo) return;
    // One extra render, before the first paint: the navy waits for this.
    setBacked(true);
    return undo;
  }, []);

  return (
    <div ref={ref} className="tiger-floor" aria-hidden="true" data-testid="tiger-floor">
      <svg xmlns="http://www.w3.org/2000/svg" width={width} height={height} viewBox={`0 0 ${width} ${height}`} focusable="false">
        <path className="tiger-floor__amber" d={art.amber} />
        {backed && <path className="tiger-floor__navy" d={art.navy} strokeWidth={art.edge} />}
      </svg>
    </div>
  );
}
