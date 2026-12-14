/** Shapes the Picks page reads (`pages/Picks.tsx` and its parts in this folder). */

export interface GameAvailabilityEntry {
  name: string;
  available: boolean;
  daysUntilAvailable: number;
  lastPlayedDate: string | null;
  lastEndDate: string | null;
  lastStatus: string | null;
  winnerName: string | null;
  winnerScore: number | null;
  allTimeHigh: number | null;
  allTimeHighPlayer: string | null;
  /** Catalogue metadata (v2.84.0) — additive, absent on responses from an older server. */
  manufacturer?: string | null;
  year?: number | null;
  /** Catalogue engine ids (post-v2.62 taxonomy; legacy ids still possible on old rows). */
  platforms?: string[];
  /** Availability facts (`atgames`, `vr`, `vpxs`, …) — carried but not rendered. */
  features?: string[];
  /** This room's per-game tags (ADR 0008). */
  room_tags?: string[];
  /** Catalogue identity — powers the quick-view popup's metadata fetch + Global Scoreboard link. */
  global_game_id?: string | null;
  /** A51.2: "Original 2022, Balutito and team" when another row shares the name. */
  disambiguation?: string | null;
  /** Catalogue artwork, already normalized server-side. */
  image_url?: string | null;
  /** C2: how many registered players own this table (My Tables). Absent on an older server. */
  owner_count?: number;
  /** A14.1: per-rater average (one decimal) and distinct raters. Absent on an older server. */
  avg_rating?: number;
  rating_count?: number;
}

export interface PendingPick {
  /** Unique id of the picker placeholder row — needed for React keys when
   *  one user holds multiple pending picks for the same tournament. */
  pick_slot_id: string;
  tournament_id: string;
  tournament_name: string;
  picker_type: string;
  picker_designated_at: string;
  /** The COMPLETED game row this pick is the reward for. NULL only on legacy
   *  rows from before per-slot DMs (pre-fix collapsed multi-slot wins). */
  won_game_id?: string | null;
  won_game_name?: string | null;
  /** When the turn passes on (ISO). Absent on an older server, null when the
   *  tournament has no pick window. The page shows the time left only when set. */
  pick_deadline?: string | null;
}

export interface QueuedGame {
  id: string;
  game_name: string;
  tournament_id: string;
  tournament_name: string;
  queue_order: number;
  /** A51.2: the catalogue game the pick named, when it named one. */
  global_game_id?: string | null;
  /** A51.2: the VPS table the pick suggested; none means any of its tables. */
  picked_vps_table_id?: string | null;
  /** v2.126.0 — the rotation reached this pick during its cooldown and parked
   *  it at the FRONT of the queue rather than dropping it. Its position is
   *  governed by the hold, so the move buttons are disabled while it lasts. */
  held?: boolean;
  /** Days left on that cooldown, 0 once it is over; only sent for held rows. */
  daysUntilAvailable?: number | null;
  /** A6: where a held pick stands with "allow it once". Absent on an older server. */
  exception?: { state: 'none' | 'pending' | 'allowed' | 'denied'; canAsk: boolean } | null;
}

/** Still waiting for its cooldown: not over, and not allowed once (A6). */
export function isWaiting(q: QueuedGame): boolean {
  return !!q.held && q.daysUntilAvailable !== 0 && q.exception?.state !== 'allowed';
}

export type DispositionKind = 'nominate' | 'forfeit' | 'auto';
