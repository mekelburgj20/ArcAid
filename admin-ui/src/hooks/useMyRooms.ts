import { useCallback, useEffect, useState } from 'react';
import { useViewerAuth } from '../contexts/ViewerAuthContext';
import type { MemberRoom } from '../lib/landingRooms';
import { joinErrorMessage } from '../lib/joinErrors';
import { noteRefusal } from '../lib/playerRefused';
import { useRetryingLoad } from './useRetryingLoad';
import { useDepsChanged } from './useDepsChanged';
import type { LoadPhase } from '../lib/loadRetry';

/** v2.213.0 - the full answer of a self-join: joined, queued for an admin
 * (a "Discord role required" room whose role check could not be made), or
 * refused with a readable message (`DISCORD_LINK_REQUIRED`, `ROLE_REQUIRED`). */
export type JoinOutcome =
  | { ok: true; status: 'member' | 'pending' }
  | { ok: false; code?: string; message: string };

export interface UseMyRoomsResult {
  /** Rooms the signed-in user belongs to (empty, static for guests). */
  rooms: MemberRoom[];
  loading: boolean;
  /**
   * G35c: the read's phase (`lib/loadRetry.ts`). With `{ retry: true }` a read
   * that fails for now is `retrying` and asks again by itself; without it the
   * read is the old single try and the phase is `loading` then `ready`.
   * A guest is `ready` at once.
   */
  phase: LoadPhase;
  isMember: (roomId: string) => boolean;
  /** POST /api/me/rooms/:roomId (source='self_join'). Optimistic — reverts on
   * failure. `meta` fills in the card fields for the optimistic row; omit if
   * the caller doesn't have them handy (a follow-up refetch will fill in the
   * real values, but the row still appears immediately with blanks). Resolves
   * `false` on failure (network error or non-2xx) so callers can surface it. */
  join: (roomId: string, meta?: { name?: string; slug?: string; logoUrl?: string | null }) => Promise<boolean>;
  /** Same POST as `join`, answering the whole outcome (v2.213.0). */
  joinDetailed: (roomId: string, meta?: { name?: string; slug?: string; logoUrl?: string | null }) => Promise<JoinOutcome>;
  /** DELETE /api/me/rooms/:roomId. Optimistic — restores the row on failure.
   * Never touches game_room_admins (server-side; see RoomMembershipService). */
  leave: (roomId: string) => Promise<boolean>;
  /** POST /api/me/rooms/:roomId/join-request (v2.39.0, approval rooms). Not
   * optimistic — membership isn't granted until a room admin approves, so
   * there's no "member" state to optimistically add. Returns the server's
   * status ('pending' | 'member') or null on failure. On 'member' (the room
   * turned out to already have the user, or was flipped back to open),
   * refetches so the room shows up as joined without a page reload. */
  requestJoin: (roomId: string) => Promise<'pending' | 'member' | null>;
  refetch: () => Promise<void>;
}

/**
 * Shared "My Game Rooms" membership state + explicit join/leave mutations
 * (v2.38.0 join-leave contract, docs/contracts/join-leave-contract.md). Extracted so
 * LandingPage (bookmark toggle on room cards) and PublicLayout (room-page
 * join/leave affordance) share one fetch + one optimistic-update strategy
 * instead of duplicating the /api/me/rooms plumbing.
 *
 * Guests (no playerToken) get a static empty list — callers must gate
 * rendering of any join/leave UI on `discordUser` from useViewerAuth()
 * directly (this hook doesn't hide itself, it just has nothing to show).
 *
 * `{ retry: true }` (G35c, the landing page's "Your rooms"): the first read
 * goes through `useRetryingLoad`, so a failure for now is `phase: 'retrying'`
 * (the page shows `LoadFailedNotice`) and is asked again by itself, never an
 * empty list. The other callers keep the single best-effort read.
 */
export function useMyRooms(options?: { retry?: boolean }): UseMyRoomsResult {
  const retry = options?.retry === true;
  const { playerToken } = useViewerAuth();
  const [rooms, setRooms] = useState<MemberRoom[]>([]);
  // A guest has no rooms to wait for: settled from the first render, and in
  // the render that signs out (X8.2).
  const [loading, setLoading] = useState(() => Boolean(playerToken));
  const tokenChanged = useDepsChanged([playerToken]);
  if (tokenChanged && !playerToken) {
    setRooms([]);
    setLoading(false);
  }

  // The signed-in read; state is set in its promise callbacks (X8.2).
  const readRooms = useCallback(() => fetch('/api/me/rooms', { headers: { Authorization: `Bearer ${playerToken}` } })
    .then(async res => {
      if (noteRefusal(res, playerToken).ok) setRooms(await res.json());
    })
    .catch(() => { /* best-effort — leave existing state on transient failure */ })
    .finally(() => setLoading(false)), [playerToken]);

  const load = useCallback(async () => {
    if (!playerToken) {
      setRooms([]);
      setLoading(false);
      return;
    }
    await readRooms();
  }, [playerToken, readRooms]);

  const patient = useRetryingLoad(
    () => fetch('/api/me/rooms', { headers: { Authorization: `Bearer ${playerToken}` } }).then(res => noteRefusal(res, playerToken)),
    async res => {
      const json: unknown = await res.json();
      if (!Array.isArray(json)) throw new Error('shape');
      setRooms(json as MemberRoom[]);
    },
    playerToken,
  );
  const patientLoad = patient.load;

  useEffect(() => {
    if (!playerToken) return;
    if (retry) patientLoad();
    else void readRooms();
  }, [retry, playerToken, readRooms, patientLoad]);

  // A definite refusal (401) answers with no rooms; the list stays as it was.
  const phase: LoadPhase = !playerToken ? 'ready' : retry ? patient.phase : loading ? 'loading' : 'ready';

  const isMember = useCallback(
    (roomId: string) => rooms.some(r => r.roomId === roomId),
    [rooms],
  );

  const joinDetailed = useCallback(async (
    roomId: string,
    meta?: { name?: string; slug?: string; logoUrl?: string | null },
  ): Promise<JoinOutcome> => {
    if (!playerToken) return { ok: false, message: 'Sign in to join this room.' };

    setRooms(prev => prev.some(r => r.roomId === roomId) ? prev : [
      ...prev,
      {
        roomId,
        name: meta?.name ?? '',
        slug: meta?.slug ?? '',
        logoUrl: meta?.logoUrl ?? null,
        joinedAt: new Date().toISOString(),
        source: 'self_join',
        lastActivityAt: null,
      },
    ]);

    try {
      const res = await fetch(`/api/me/rooms/${roomId}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${playerToken}` },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setRooms(prev => prev.filter(r => r.roomId !== roomId));
        return { ok: false, code: data?.code, message: joinErrorMessage(data?.code, data?.error) };
      }
      if (data?.status === 'pending') {
        setRooms(prev => prev.filter(r => r.roomId !== roomId));
        return { ok: true, status: 'pending' };
      }
      return { ok: true, status: 'member' };
    } catch {
      setRooms(prev => prev.filter(r => r.roomId !== roomId));
      return { ok: false, message: joinErrorMessage(null) };
    }
  }, [playerToken]);

  const join = useCallback(async (
    roomId: string,
    meta?: { name?: string; slug?: string; logoUrl?: string | null },
  ): Promise<boolean> => {
    if (!playerToken) return false;

    setRooms(prev => prev.some(r => r.roomId === roomId) ? prev : [
      ...prev,
      {
        roomId,
        name: meta?.name ?? '',
        slug: meta?.slug ?? '',
        logoUrl: meta?.logoUrl ?? null,
        joinedAt: new Date().toISOString(),
        source: 'self_join',
        lastActivityAt: null,
      },
    ]);

    try {
      const res = await fetch(`/api/me/rooms/${roomId}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${playerToken}` },
      });
      if (!res.ok) throw new Error('join failed');
      return true;
    } catch {
      setRooms(prev => prev.filter(r => r.roomId !== roomId));
      return false;
    }
  }, [playerToken]);

  const leave = useCallback(async (roomId: string): Promise<boolean> => {
    if (!playerToken) return false;

    let removed: MemberRoom | undefined;
    setRooms(prev => {
      removed = prev.find(r => r.roomId === roomId);
      return prev.filter(r => r.roomId !== roomId);
    });

    try {
      const res = await fetch(`/api/me/rooms/${roomId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${playerToken}` },
      });
      if (!res.ok) throw new Error('leave failed');
      return true;
    } catch {
      setRooms(prev => (removed && !prev.some(r => r.roomId === roomId)) ? [...prev, removed] : prev);
      return false;
    }
  }, [playerToken]);

  const requestJoin = useCallback(async (roomId: string): Promise<'pending' | 'member' | null> => {
    if (!playerToken) return null;
    try {
      const res = await fetch(`/api/me/rooms/${roomId}/join-request`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${playerToken}` },
      });
      if (!res.ok) return null;
      const data = await res.json();
      if (data.status === 'member') await load();
      return data.status ?? null;
    } catch {
      return null;
    }
  }, [playerToken, load]);

  // With `retry`, asking again goes through the patient read, so its phase follows ("Try now").
  const refetch = useCallback(async () => {
    if (retry && playerToken) patientLoad();
    else await load();
  }, [retry, playerToken, patientLoad, load]);

  return { rooms, loading: phase !== 'ready', phase, isMember, join, joinDetailed, leave, requestJoin, refetch };
}
