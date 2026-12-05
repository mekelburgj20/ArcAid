import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

/** Before the card opens: a mouse sweeping down the list opens nothing. */
export const HOVER_OPEN_MS = 150;
/** Before it closes: long enough to cross from the picture or name onto the card. */
export const HOVER_CLOSE_MS = 300;

/**
 * A51.4: the desktop hover card's timing, one card at a time for the whole
 * list. The picture and the name call `enter` (after 150 ms; at once when
 * another card is already open, so moving down the list switches straight
 * over) and `leaveSoon` (closes after 300 ms); the card calls `keep` while
 * the mouse is on it. Keyboard focus opens at once (`enterNow`). Escape closes.
 */
export function useHoverPreview() {
  const [openId, setOpenId] = useState<string | null>(null);
  const openTimer = useRef<number | undefined>(undefined);
  const closeTimer = useRef<number | undefined>(undefined);
  // What is open now, for the handlers (state is a render behind them).
  const current = useRef<string | null>(null);
  const show = useCallback((id: string | null) => { current.current = id; setOpenId(id); }, []);

  const clear = useCallback(() => {
    window.clearTimeout(openTimer.current);
    window.clearTimeout(closeTimer.current);
  }, []);

  const enter = useCallback((id: string) => {
    clear();
    if (current.current && current.current !== id) { show(id); return; }
    if (current.current === id) return;
    openTimer.current = window.setTimeout(() => show(id), HOVER_OPEN_MS);
  }, [clear, show]);

  const enterNow = useCallback((id: string) => { clear(); show(id); }, [clear, show]);

  const leaveSoon = useCallback(() => {
    clear();
    closeTimer.current = window.setTimeout(() => show(null), HOVER_CLOSE_MS);
  }, [clear, show]);

  const keep = useCallback(() => { window.clearTimeout(closeTimer.current); }, []);

  const close = useCallback(() => { clear(); show(null); }, [clear, show]);

  useEffect(() => {
    if (!openId) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [openId, close]);

  useEffect(() => clear, [clear]);

  return useMemo(() => ({ openId, enter, enterNow, leaveSoon, keep, close }), [openId, enter, enterNow, leaveSoon, keep, close]);
}

export type HoverPreview = ReturnType<typeof useHoverPreview>;
