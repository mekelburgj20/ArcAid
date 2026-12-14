import { useCallback, useEffect, useLayoutEffect, type RefObject } from 'react';

/** Goes on a card's title box; its `minHeight` is `cardTitleMinHeight(...)`. */
export const CARD_TITLE = { 'data-card-title': '' } as const;

/** Room for `px`, or for the tallest title beside it (`useLevelCardTitles`). */
export const cardTitleMinHeight = (px: number) => `max(${px}px, var(--card-title-h, 0px))`;

/**
 * B47 - a game title wraps to as many lines as it needs. So that one long title
 * does not leave its scores lower than the cards beside it, every title box
 * that starts at the same height gets the height of the tallest. Runs after
 * each render of the board, and when its width or the fonts change.
 */
export function useLevelCardTitles(ref: RefObject<HTMLElement | null>): void {
  const level = useCallback(() => {
    const boxes = [...(ref.current?.querySelectorAll<HTMLElement>('[data-card-title]') ?? [])];
    for (const box of boxes) box.style.removeProperty('--card-title-h');
    const rows: Array<{ top: number; boxes: HTMLElement[]; heights: number[] }> = [];
    for (const box of boxes) {
      const { top } = box.getBoundingClientRect();
      const row = rows.find(r => Math.abs(r.top - top) < 2);
      if (row) { row.boxes.push(box); row.heights.push(box.offsetHeight); }
      else rows.push({ top, boxes: [box], heights: [box.offsetHeight] });
    }
    for (const row of rows) {
      const tallest = Math.max(...row.heights);
      row.boxes.forEach((box, i) => {
        if (row.heights[i]! < tallest) box.style.setProperty('--card-title-h', `${tallest}px`);
      });
    }
  }, [ref]);

  // No dependency list on purpose: whatever re-rendered the board may have changed a title.
  useLayoutEffect(level);

  useEffect(() => { void document.fonts?.ready.then(level); }, [level]);

  // Also after each render: a board that first shows a spinner has no element yet.
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let width = el.clientWidth;
    const watcher = new ResizeObserver(() => {
      if (el.clientWidth === width) return; // levelling changes the height only
      width = el.clientWidth;
      level();
    });
    watcher.observe(el);
    return () => watcher.disconnect();
  });
}
