import { createContext, useContext } from 'react';

/**
 * Toasts (G23, v2.260.0): the Arcaid toast on Sonner.
 *
 * Sonner carries the behaviour only (the live region, stacking, swipe away,
 * Alt+T to reach them); the look is Arcaid's own and lives in `index.css`
 * ("The Arcaid toast"). The owner picked it from the G23 mockup because
 * library-default toasts "look pretty similar to a lot of other current AI
 * generated website artifacts" (2026-11-22, style plan decision 6). Never
 * switch Sonner's default look back on.
 *
 * The rules from before stay: an ERROR stays until tapped (a long refusal
 * vanished after 4 s before a phone user could read it, owner 2026-11-08);
 * success and info clear themselves after 4 s; at most three are on screen,
 * so a burst of errors cannot bury the page. The clock is the pinball rail:
 * its CSS animation ending is what dismisses the toast, so it stops with it
 * (pointer over the toasts, focus inside them, or the tab hidden).
 *
 * A caller may name the heading and lengthen the clock (`ToastOptions`): the
 * room page's "Arcaid Witness" toast says where the player's devices send
 * their scores, one sentence per line, and stays 2 s longer per extra line.
 * A caller may also make the toast a link (`href`): that same toast opens the
 * player's Witness device settings when pressed (owner 2026-11-23).
 *
 * This file is the API (`useToast`, the types); the toasts themselves and
 * `ToastProvider` are in `ToastProvider.tsx` (X8: a module exports components
 * or non-components, never both, for React Fast Refresh).
 */

export type ToastType = 'success' | 'error' | 'info';

export interface ToastOptions {
  /**
   * The heading, in place of the type's own (Done / Heads up / Didn't work):
   * for a toast that reports a standing fact, not the result of something the
   * person just did. Drawn exactly like the default headings.
   */
  label?: string;
  /**
   * How long a success or info toast stays (4 s when left out); a message of
   * several lines needs longer to read. An error has no clock, so this does
   * nothing there.
   */
  durationMs?: number;
  /**
   * Makes the whole toast one link to this in-app path: a press goes there and
   * closes the toast (the corner × still only closes it). Needs the router
   * above the toasts, which the app has.
   */
  href?: string;
  /** Where `href` goes, in words: the link's tooltip and its description for a screen reader. */
  hrefHint?: string;
}

export interface ToastContextValue {
  /** A line break in `message` starts a new line in the toast. */
  toast: (message: string, type?: ToastType, options?: ToastOptions) => void;
}

export const ToastContext = createContext<ToastContextValue>({ toast: () => {} });

export function useToast() {
  return useContext(ToastContext);
}
