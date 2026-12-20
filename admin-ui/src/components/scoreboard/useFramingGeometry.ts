import { useEffect, useState, type RefObject } from 'react';
import type { CoverFramingGeometry } from '../../lib/bgFraming';
import { readLayerGeometry, BG_FRAMING_LAYER_ATTR } from './useCoverFraming';
import { CARD_EDIT_OVERLAY_TESTID } from './CardFramingDragOverlay';

/**
 * The edited card's LIVE fill geometry, mirrored into state so the editor can
 * offer "Fit whole image" with a real number on it.
 *
 * The card publishes it as data attributes (`useCoverFraming`) because the
 * measurement belongs to the card, not the panel; a MutationObserver is how a
 * sibling learns it changed. Scoped to `root` and to an open session,
 * coalesced into one animation frame, and torn down with the session — it
 * observes nothing when `sessionKey` is null.
 */
export function useFramingGeometry(
  sessionKey: string | null,
  root: RefObject<HTMLElement | null>,
): CoverFramingGeometry | null {
  const [geom, setGeom] = useState<CoverFramingGeometry | null>(null);
  // No session, no geometry: cleared in the render that closes it (X8.2).
  if (!sessionKey && geom !== null) setGeom(null);
  useEffect(() => {
    if (!sessionKey) return;
    let raf = 0;
    const read = () => {
      const overlay = document.querySelector(`[data-testid="${CARD_EDIT_OVERLAY_TESTID}"]`);
      const next = readLayerGeometry(overlay?.parentElement?.querySelector(`[${BG_FRAMING_LAYER_ATTR}]`));
      setGeom(prev => (
        prev && next && prev.cardW === next.cardW && prev.cardH === next.cardH
          && prev.dispW === next.dispW && prev.dispH === next.dispH ? prev : next
      ));
    };
    read();
    if (typeof MutationObserver === 'undefined') return;
    const obs = new MutationObserver(() => {
      if (typeof requestAnimationFrame === 'undefined') { read(); return; }
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(read);
    });
    obs.observe(root.current ?? document.body, {
      subtree: true, childList: true, attributes: true,
      attributeFilter: ['data-bg-card-w', 'data-bg-card-h', 'data-bg-disp-w', 'data-bg-disp-h'],
    });
    return () => {
      obs.disconnect();
      if (typeof cancelAnimationFrame !== 'undefined') cancelAnimationFrame(raf);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionKey]);
  return geom;
}
