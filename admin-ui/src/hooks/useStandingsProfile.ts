import { useEffect, useState } from 'react';
import { useViewerAuth } from '../contexts/ViewerAuthContext';
import type { BoardGroupSlice } from '../lib/boardGroups';
import { useRetryingLoad } from './useRetryingLoad';

/** `GET /api/me/standings-profile` (B32.5): the viewer's own country, state and birth decade. Sent to nobody else. */
export interface StandingsProfile {
  country: string | null;
  /** A whole ISO 3166-2 code, `US-AL`. */
  state: string | null;
  birth_decade: number | null;
  show_country: boolean;
  show_state: boolean;
  show_decade: boolean;
  /** When a new value can next be saved; null = now. */
  country_change_at: string | null;
  state_change_at: string | null;
  decade_change_at: string | null;
  /** The boards these facts belong to, shown on or not. */
  boards: BoardGroupSlice[];
}

/** Whether the viewer shows themself on one of their own boards. */
export function isShownOn(profile: StandingsProfile, board: BoardGroupSlice): boolean {
  if (board.startsWith('country-')) return profile.show_country;
  return board.startsWith('state-') ? profile.show_state : profile.show_decade;
}

/**
 * The viewer's Standings profile, read when `wanted` and signed in. Null until it
 * has been READ: a failed read must never look like a profile with nothing in it,
 * or a save would be made against the wrong one.
 */
export function useStandingsProfile(wanted = true) {
  const { playerToken } = useViewerAuth();
  const [answer, setAnswer] = useState<{ token: string; profile: StandingsProfile } | null>(null);
  const { load, phase } = useRetryingLoad(
    () => fetch('/api/me/standings-profile', { headers: { Authorization: `Bearer ${playerToken}` } }),
    async res => {
      const profile: StandingsProfile | null = await res.json();
      if (!Array.isArray(profile?.boards)) throw new Error('shape');
      setAnswer({ token: playerToken!, profile });
    },
    playerToken,
  );
  const reading = wanted && Boolean(playerToken);
  useEffect(() => { if (reading) load(); }, [reading, load, playerToken]);
  return {
    signedIn: Boolean(playerToken),
    profile: answer && answer.token === playerToken ? answer.profile : null,
    setProfile: (profile: StandingsProfile) => setAnswer({ token: playerToken!, profile }),
    failed: phase === 'retrying',
    retry: load,
  };
}
