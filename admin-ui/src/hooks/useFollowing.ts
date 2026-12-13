import { useEffect, useSyncExternalStore } from 'react';
import { useViewerAuth } from '../contexts/ViewerAuthContext';
import { getFollowing, retainFollowing, subscribeFollowing, toggleFollow } from '../lib/followingStore';

const NOBODY: ReadonlySet<string> = new Set();

/**
 * The viewer's follow list (B32.1), shared by everything on the page that shows
 * or changes it (`lib/followingStore.ts`). A page whose rows come and go calls
 * it once itself, so the list is read once for the page and not per table.
 * `enabled: false` reads nothing.
 */
export function useFollowing(enabled = true) {
  const { discordUser, playerToken } = useViewerAuth();
  const viewerId = playerToken ? discordUser?.discordId ?? null : null;
  const state = useSyncExternalStore(subscribeFollowing, getFollowing);

  useEffect(() => {
    if (!enabled || !viewerId || !playerToken) return;
    return retainFollowing(viewerId, playerToken);
  }, [enabled, viewerId, playerToken]);

  const mine = viewerId !== null && state.viewerId === viewerId;
  return {
    viewerId,
    /** The list has been read: until then nobody can say who is followed. */
    ready: mine && state.known,
    ids: mine ? state.ids : NOBODY,
    pending: mine ? state.pending : NOBODY,
    version: state.version,
    toggle: toggleFollow,
  };
}
