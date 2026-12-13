import { RetryingLoader } from './loadRetry';

/**
 * The players the viewer follows, held once for the whole page (B32.1).
 *
 * A Global board has a Follow button on every row, and the player quick view can
 * open over a page that has one too: they share this one read of
 * `GET /api/me/friends` and all change together on a press. `useFollowing` is
 * the only way in; it counts the mounted users, so a new page reads again.
 */
export interface FollowingState {
  /** Whose list this is; null until somebody signed in needs it. */
  viewerId: string | null;
  ids: ReadonlySet<string>;
  /** The list has been read: until then (or if it was refused) nobody can say who is followed. */
  known: boolean;
  /** Presses still being saved. */
  pending: ReadonlySet<string>;
  /** Goes up with every saved change, so a Friends board knows to read itself again. */
  version: number;
}

const NOBODY: ReadonlySet<string> = new Set();
let state: FollowingState = { viewerId: null, ids: NOBODY, known: false, pending: NOBODY, version: 0 };
const listeners = new Set<() => void>();
let token = '';
let users = 0;
/** Goes up as a press starts and as it ends: a list read across either may be out of date. */
let writes = 0;

function set(patch: Partial<FollowingState>) {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

const having = (ids: ReadonlySet<string>, id: string, on: boolean): ReadonlySet<string> => {
  const next = new Set(ids);
  if (on) next.add(id); else next.delete(id);
  return next;
};

const loader = new RetryingLoader();
function load() {
  const askedAt = writes;
  loader.setHooks({
    request: () => fetch('/api/me/friends', { headers: { Authorization: `Bearer ${token}` } }),
    onOk: async res => {
      const list: unknown = await res.json();
      if (!Array.isArray(list)) throw new Error('shape');
      if (writes !== askedAt) return;
      set({ ids: new Set(list.map((f: { friend_user_id: string }) => f.friend_user_id)), known: true });
    },
    onPhase: () => {},
  });
  loader.load();
}

export const getFollowing = (): FollowingState => state;

export function subscribeFollowing(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** One more user of this viewer's list. The first one reads it; call the answer on unmount. */
export function retainFollowing(viewerId: string, playerToken: string): () => void {
  users++;
  token = playerToken;
  if (viewerId !== state.viewerId) {
    loader.reset();
    set({ viewerId, ids: NOBODY, known: false, pending: NOBODY });
    load();
  } else if (users === 1) {
    load();
  }
  return () => {
    users--;
    if (users === 0) loader.reset();
  };
}

/**
 * Follow, or stop following. The change shows at once and is taken back if the
 * server refuses it. Answers whether it was saved (true for a press ignored
 * because the last one is still being saved: nothing failed).
 */
export async function toggleFollow(userId: string): Promise<boolean> {
  const { viewerId, ids, pending } = state;
  if (!viewerId || pending.has(userId)) return true;
  const follow = !ids.has(userId);
  writes++;
  set({ ids: having(ids, userId, follow), pending: having(pending, userId, true) });
  let saved = false;
  try {
    const res = follow
      ? await fetch('/api/me/friends', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ friendUserId: userId }),
        })
      : await fetch(`/api/me/friends/${encodeURIComponent(userId)}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` },
        });
    saved = res.ok;
  } catch { /* not saved */ }
  writes++;
  if (state.viewerId !== viewerId) return true; // somebody else signed in meanwhile
  set({
    pending: having(state.pending, userId, false),
    ...(saved ? { version: state.version + 1 } : { ids: having(state.ids, userId, !follow) }),
  });
  return saved;
}

/** Tests only: forget everything. */
export function resetFollowingForTests(): void {
  loader.reset();
  users = 0;
  writes = 0;
  state = { viewerId: null, ids: NOBODY, known: false, pending: NOBODY, version: 0 };
}
