import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

const TIP_WIDTH = 256;

/**
 * The "?" beside a label: help for people who want it (G22).
 *
 * It opens by mouse (hover), finger (tap) and keyboard (focus), and closes on
 * leaving it, Escape, a scroll or a press elsewhere. It often sits inside a
 * `<label>`, which is why it is a `span` with the button role: a `<button>`
 * there becomes the control the label names. A press on it never reaches the
 * label, or reading the help would flip a checkbox.
 */
export function InfoTip({ text }: { text: string }) {
  const [at, setAt] = useState<{ top: number; left: number; above: boolean } | null>(null);
  const ref = useRef<HTMLSpanElement>(null);
  const id = useId();
  const isOpen = at !== null;

  const open = () => {
    const rect = ref.current?.getBoundingClientRect();
    if (!rect) return;
    // Keep the whole box on the screen, sideways and up.
    const half = TIP_WIDTH / 2;
    const left = Math.max(8 + half, Math.min(rect.left + rect.width / 2, window.innerWidth - 8 - half));
    const above = rect.top > window.innerHeight / 2;
    setAt({ top: above ? rect.top - 8 : rect.bottom + 8, left, above });
  };
  const close = () => setAt(null);

  // The box is fixed to the screen, so a scroll would leave it behind. Safari
  // gives a tapped button no focus, so a press elsewhere has to close it too.
  useEffect(() => {
    if (!isOpen) return;
    const away = (e: Event) => { if (!ref.current?.contains(e.target as Node)) setAt(null); };
    window.addEventListener('scroll', close, true);
    document.addEventListener('pointerdown', away, true);
    return () => {
      window.removeEventListener('scroll', close, true);
      document.removeEventListener('pointerdown', away, true);
    };
  }, [isOpen]);

  return (
    <>
      <span
        ref={ref}
        role="button"
        tabIndex={0}
        aria-label="Help"
        aria-describedby={isOpen ? id : undefined}
        onMouseEnter={open}
        onMouseLeave={close}
        onFocus={open}
        onBlur={close}
        // Always opens, never toggles: a tap already opened it through hover or focus.
        onClick={e => { e.preventDefault(); e.stopPropagation(); open(); }}
        // An open tip takes Escape, so the pop-up it sits in stays.
        onKeyDown={e => {
          if (e.key === 'Escape' && isOpen) { e.stopPropagation(); close(); }
          else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
        }}
        className="part-focus relative ml-1.5 inline-flex h-[18px] w-[18px] shrink-0 cursor-help items-center justify-center rounded-full border border-muted bg-transparent p-0 align-middle font-sans text-xs font-semibold leading-none text-muted transition-colors hover:border-neon-cyan hover:text-neon-cyan pointer-coarse:before:absolute pointer-coarse:before:-inset-[9px] pointer-coarse:before:content-['']"
      ><span aria-hidden="true">?</span></span>
      {at && createPortal(
        <div
          id={id}
          role="tooltip"
          style={{
            position: 'fixed', top: at.top, left: at.left, width: TIP_WIDTH, zIndex: 9999,
            transform: at.above ? 'translate(-50%, -100%)' : 'translate(-50%, 0)',
          }}
          className="pointer-events-none whitespace-normal rounded border border-border bg-raised px-3 py-2 text-[13px] leading-snug text-primary shadow-lg"
        >
          {text}
        </div>,
        document.body,
      )}
    </>
  );
}
