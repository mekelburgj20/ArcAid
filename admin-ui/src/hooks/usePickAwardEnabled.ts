import { useEffect, useState } from 'react';
import { getPortalPatiently } from '../lib/portal';

type State = { loading: boolean; enabled: boolean };

const cache = new Map<string, boolean>();

/**
 * Reads the room-scoped pick-award flag via the shared portal cache (S18 — was
 * its own private fetch of /api/portal?slug=...). v2.56.0: the backing value is
 * "any tournament in this room has winner-picks on"; the room-level
 * ENABLE_GAME_PICK_AWARD setting it used to read no longer exists.
 *
 * Returns `{ loading, enabled }`. Treat `loading` as "unknown" — callers that
 * conditionally render a nav item should render nothing until loading resolves
 * to avoid flicker.
 */
export function usePickAwardEnabled(slug: string | undefined): State {
  const [state, setState] = useState<State>(() => {
    if (!slug) return { loading: false, enabled: false };
    if (cache.has(slug)) return { loading: false, enabled: cache.get(slug)! };
    return { loading: true, enabled: false };
  });

  // No room: off. A room the cache already knows: its answer. Both are taken
  // in the render that names the room, not an effect later (X8.2); an
  // uncached room keeps the last answer until its read lands, as before.
  const cached = slug ? cache.get(slug) : undefined;
  if (!slug && (state.loading || state.enabled)) setState({ loading: false, enabled: false });
  if (cached !== undefined && (state.loading || state.enabled !== cached)) setState({ loading: false, enabled: cached });

  useEffect(() => {
    if (!slug || cached !== undefined) return;

    let cancelled = false;
    // G31 — waits out a lookup that fails for now, like the layout does. A
    // plain `getPortal` here answered "off" on a dropped request and the
    // Picks nav item stayed hidden until a reload.
    const leaving = new AbortController();
    getPortalPatiently(slug, { signal: leaving.signal })
      .then(data => {
        if (cancelled) return;
        const enabled = !!data?.pick_award_enabled;
        cache.set(slug, enabled);
        setState({ loading: false, enabled });
      })
      .catch(() => {
        if (!cancelled) setState({ loading: false, enabled: false });
      });
    return () => { cancelled = true; leaving.abort(); };
  }, [slug, cached]);

  return state;
}
