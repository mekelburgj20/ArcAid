import { useCallback, useEffect, useRef, useState } from 'react';
import type { AnimationEvent, CSSProperties, MouseEvent, PointerEvent, ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Toaster, toast as sonner } from 'sonner';
import { ToastContext, type ToastOptions, type ToastType } from './Toast';

// The Arcaid toast on Sonner (G23, v2.260.0): see `Toast.tsx` for the rules.

const MAX_ON_SCREEN = 3;
const CLEARS_AFTER_MS = 4000;

const LOOK: Record<ToastType, { tone: 'cyan' | 'ice' | 'pink'; label: string }> = {
  success: { tone: 'cyan', label: 'Done' },
  info: { tone: 'ice', label: 'Heads up' },
  error: { tone: 'pink', label: "Didn't work" },
};

/** The Arcaid triangle, double-lined like the logo's and tilted like the ones on the Witness background. */
export function Emblem() {
  return (
    <svg className="arc-toast__emblem" viewBox="0 0 32 32" aria-hidden="true">
      <polygon className="arc-toast__emblem-outer" points="13.1,3.3 29.3,21.3 5.6,26.4" />
      <polygon className="arc-toast__emblem-inner" points="14.1,8 24.8,19.9 9.1,23.2" />
    </svg>
  );
}

/** A swipe that ends further than this from where it began is a swipe, not a press. */
const PRESS_SLOP_PX = 8;

/**
 * The label and message as one link that covers the toast (`.arc-toast__go` in
 * `index.css`). An `<a>`, not a `<button>`: Sonner does not start a swipe on a
 * button, and a toast must still swipe away. The price is that the click after
 * a swipe lands here too, so a press that travelled is dropped.
 */
function ToastLink({ href, hint, onGo, children }: { href: string; hint?: string; onGo: () => void; children: ReactNode }) {
  const down = useRef<{ x: number; y: number } | null>(null);
  const pressed = (e: PointerEvent<HTMLAnchorElement>) => { down.current = { x: e.clientX, y: e.clientY }; };
  const clicked = (e: MouseEvent<HTMLAnchorElement>) => {
    const from = down.current;
    down.current = null;
    if (from && Math.hypot(e.clientX - from.x, e.clientY - from.y) > PRESS_SLOP_PX) {
      e.preventDefault();
      return;
    }
    // A plain press: the router follows the link, and the toast has done its job.
    if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) onGo();
  };
  return (
    <Link className="arc-toast__body arc-toast__go" to={href} title={hint} draggable={false} onPointerDown={pressed} onClick={clicked}>
      {children}
    </Link>
  );
}

function ArcaidToast({ id, message, type, options }: { id: string | number; message: string; type: ToastType; options?: ToastOptions }) {
  const { tone } = LOOK[type];
  const label = options?.label ?? LOOK[type].label;
  const clearsAfterMs = options?.durationMs ?? CLEARS_AFTER_MS;
  const stays = type === 'error';
  const dismiss = () => sonner.dismiss(id);
  // Only the rail's own animation is the clock (a child's animationend bubbles here too).
  const railEnded = (e: AnimationEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget) dismiss();
  };
  const words = (
    <>
      <p className="arc-toast__label">{label}</p>
      <p className="arc-toast__msg">{message}</p>
    </>
  );
  // An error keeps its Dismiss button under the message, so it is never one big link.
  const href = stays ? undefined : options?.href;
  return (
    <div className={`arc-toast arc-toast--${tone}`} role={stays ? 'alert' : 'status'}>
      <Emblem />
      {href ? (
        <ToastLink href={href} hint={options?.hrefHint} onGo={dismiss}>{words}</ToastLink>
      ) : (
        <div className="arc-toast__body">
          {words}
          {stays && (
            <button type="button" className="arc-toast__chip" onClick={dismiss}>Dismiss</button>
          )}
        </div>
      )}
      {!stays && (
        <>
          <button type="button" className="arc-toast__x" aria-label="Dismiss" onClick={dismiss}>×</button>
          <div className="arc-toast__rail" aria-hidden="true">
            <div
              className="arc-toast__run"
              style={{ '--arc-toast-ms': `${clearsAfterMs}ms` } as CSSProperties}
              onAnimationEnd={railEnded}
            >
              <span className="arc-toast__ball" />
            </div>
          </div>
        </>
      )}
    </div>
  );
}

/**
 * Phones get the toasts at the TOP (owner, 2026-11-22). At the bottom, stacked Arcaid toasts
 * covered a centred dialog's buttons and the bottom sheets' (toasts sit above dialogs so a
 * dialog's own errors show). 600 px is Sonner's own phone breakpoint, where it also goes full
 * width, so the two switch together. Bottom-right when `matchMedia` is missing (jsdom).
 */
const PHONE_QUERY = '(max-width: 600px)';

function usePhoneViewport(): boolean {
  const [phone, setPhone] = useState(
    () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(PHONE_QUERY).matches,
  );
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia(PHONE_QUERY);
    const sync = () => setPhone(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);
  return phone;
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const toast = useCallback((message: string, type: ToastType = 'info', options?: ToastOptions) => {
    // Make room first, oldest out, so a fourth never waits hidden behind three errors.
    const active = sonner.getToasts();
    active.slice(0, Math.max(0, active.length - (MAX_ON_SCREEN - 1))).forEach(t => sonner.dismiss(t.id));
    sonner.custom(id => <ArcaidToast id={id} message={message} type={type} options={options} />, { duration: Infinity });
  }, []);

  // The rail's CSS clock would keep running in a hidden tab and the toast would be gone
  // before anyone saw it; this class stops it until the tab is back.
  useEffect(() => {
    const sync = () => document.documentElement.classList.toggle('tab-hidden', document.hidden);
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => {
      document.removeEventListener('visibilitychange', sync);
      document.documentElement.classList.remove('tab-hidden');
    };
  }, []);

  const phone = usePhoneViewport();

  return (
    <ToastContext.Provider value={{ toast }}>
      {children}
      <Toaster
        theme="dark"
        position={phone ? 'top-center' : 'bottom-right'}
        mobileOffset={{ top: 'calc(env(safe-area-inset-top, 0px) + 12px)' }}
        expand
        visibleToasts={MAX_ON_SCREEN}
        gap={10}
        duration={Infinity}
        style={{ '--width': '392px' } as CSSProperties}
        toastOptions={{ className: 'arc-toast-li' }}
      />
    </ToastContext.Provider>
  );
}
