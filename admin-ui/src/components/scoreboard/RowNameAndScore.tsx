import { useCallback, useLayoutEffect, useRef, type ReactNode } from 'react';

/** The smallest a player name is drawn on a desktop (G49, owner 2026-12-26). */
const FLOOR_PX = 12;
/** The phone breakpoint the `.sb-row-name` sizes use (index.css). */
const PHONE = '(max-width: 640px)';
const LINE_HEIGHT = 1.2;

/**
 * G49 — the name and the score of a Minimal or Arcade row, between the avatar
 * and the row's arrow. The name takes the first of these that fits:
 *
 *  1. one line at its own size, beside the score;
 *  2. one line beside the score, shrunk to 12px at the smallest;
 *  3. two lines at 12px beside the score, broken at spaces;
 *  4. the score moves to its own line under the name, which gets the whole
 *     width: shrunk to 12px at the smallest, then wrapped. Only here may it
 *     break inside a word, one wider than the whole line.
 *
 * Never an ellipsis. On a phone (640px and below) only 1 and 2 apply, with no
 * floor, as before.
 *
 * **It cannot flip back and forth.** Every reading is taken with the row put
 * back to form 1, and what is read (this box's width, the score's, the name's)
 * does not depend on the form chosen: the box is `flex: 1 1 0` in the row, so
 * its width is what the rank, avatar and arrow leave. The form is written
 * straight to the elements, not kept in state, and a resize is acted on only
 * when the width changed, so the height it causes starts nothing.
 *
 * jsdom measures 0 everywhere: the row stays in form 1.
 */
export default function RowNameAndScore({ name, nameClassName, gapClassName, children }: {
  /** The name, inline (`PlayerNameLink`). */
  name: ReactNode;
  nameClassName: string;
  /** The row's own gap. */
  gapClassName: string;
  /** The marks and the score. */
  children: ReactNode;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const clampRef = useRef<HTMLSpanElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  const measured = useRef<string | null>(null);

  const fit = useCallback(() => {
    const box = boxRef.current;
    const clamp = clampRef.current;
    const text = textRef.current;
    if (!box || !clamp || !text) return;
    const reset = () => {
      for (const el of [box, clamp, text]) if (el.getAttribute('style')) el.removeAttribute('style');
      box.removeAttribute('data-stacked');
    };
    reset();
    const natural = text.offsetWidth;
    const beside = clamp.clientWidth;
    if (!natural || natural <= beside) return;

    const shrink = (room: number) => {
      if (natural > room) Object.assign(text.style, { transform: `scale(${Math.max(0.5, room / natural)})`, transformOrigin: 'left center' });
    };
    if (window.matchMedia?.(PHONE).matches) {
      if (beside) shrink(beside);
      return;
    }

    const size = parseFloat(getComputedStyle(clamp).fontSize);
    const floor = Math.min(FLOOR_PX, size);
    if (size * beside / natural >= floor) { shrink(beside); return; }

    // At the floor, wrapped at spaces: does every word fit, on two lines at most?
    Object.assign(text.style, { fontSize: `${floor}px`, lineHeight: String(LINE_HEIGHT) });
    const line = text.offsetHeight;
    Object.assign(text.style, { width: 'auto', whiteSpace: 'normal', textWrap: 'balance' });
    if (text.scrollWidth <= beside && text.offsetHeight < line * 2.5) return;

    reset();
    box.dataset.stacked = '';
    Object.assign(box.style, { flexWrap: 'wrap', justifyContent: 'flex-end', rowGap: '0' });
    clamp.style.flex = '1 0 100%';
    text.style.lineHeight = String(LINE_HEIGHT);
    const whole = clamp.clientWidth;
    if (size * whole / natural >= floor) { shrink(whole); return; }
    Object.assign(text.style, { fontSize: `${floor}px`, width: 'auto', whiteSpace: 'normal', overflowWrap: 'break-word' });
  }, []);

  // After a render that changed what is drawn: a new name, score or mark.
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const drawn = `${box.childElementCount} ${clampRef.current?.className} ${box.textContent}`;
    if (measured.current === drawn) return;
    measured.current = drawn;
    fit();
  });

  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    let width = box.clientWidth;
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => {
      if (box.clientWidth === width) return;
      width = box.clientWidth;
      fit();
    }) : null;
    ro?.observe(box);
    // The phone's name size can change with the width of this box staying put.
    const phone = window.matchMedia?.(PHONE);
    phone?.addEventListener?.('change', fit);
    // A swap to the real font widens the text and resizes nothing.
    let gone = false;
    document.fonts?.ready.then(() => { if (!gone) fit(); });
    return () => { gone = true; ro?.disconnect(); phone?.removeEventListener?.('change', fit); };
  }, [fit]);

  return (
    <div ref={boxRef} className={`flex min-w-0 flex-1 items-center ${gapClassName}`}>
      <span ref={clampRef} className={`block min-w-0 flex-1 overflow-hidden whitespace-nowrap ${nameClassName}`}>
        <span ref={textRef} className="block w-max">{name}</span>
      </span>
      {children}
    </div>
  );
}
