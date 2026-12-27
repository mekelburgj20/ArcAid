import { useLayoutEffect, useState, type ComponentProps, type RefObject } from 'react';
import FixedHScrollbar from './FixedHScrollbar';
import type { HScrollMetrics } from '../HorizontalScrollNav';

export type ReportHScroll = (m: HScrollMetrics) => void;

/**
 * The fixed scrollbar with its own copy of the strip's geometry. The strip
 * reports on every scroll step; holding that here, not in the page, means a
 * scroll redraws this bar and never the cards (it cost the admin Leaderboard a
 * third of its frame rate while dragging).
 *
 * The page passes `reportRef`, an empty ref, and calls `reportRef.current?.(m)`. A
 * layout effect fills it, so it is ready before the strip's first report (an
 * ordinary effect). Give it a `key` that changes with the layout: the strip
 * can unmount without a word, and a new bar starts with no geometry.
 */
export default function StripScrollbar({ reportRef, ...rest }: Omit<ComponentProps<typeof FixedHScrollbar>, 'metrics'> & {
  reportRef: RefObject<ReportHScroll | null>;
}) {
  const [metrics, setMetrics] = useState<HScrollMetrics | null>(null);
  useLayoutEffect(() => {
    reportRef.current = setMetrics;
    return () => { reportRef.current = null; };
  }, [reportRef]);
  return <FixedHScrollbar metrics={metrics} {...rest} />;
}
