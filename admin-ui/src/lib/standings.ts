import type { StandingsScores } from './boardView';

/** `GET /api/global/standings` and its breakdown (B32.2), as `GlobalStandingsService` sends them. */

export interface StandingsPlayer {
  user_id: string;
  name: string;
  avatar_hash: string | null;
  avatar_url: string | null;
}

export interface StandingsRow extends StandingsPlayer {
  place: number;
  points: number;
  tables_counted: number;
  tables_played: number;
  is_me: boolean;
}

export interface StandingsPage {
  data: StandingsRow[];
  me: StandingsRow | null;
  total: number;
  hasMore: boolean;
}

export interface StandingsTable {
  global_game_id: string;
  name: string;
  manufacturer: string | null;
  year: number | null;
  category: string;
  rank: number;
  field: number;
  score: number;
  level_or_behind: number;
  divisor: number;
  points: number;
  counts: boolean;
}

export interface StandingsBreakdown {
  player: StandingsPlayer;
  standing: { place: number; players: number; points: number; tables_counted: number; tables_played: number } | null;
  best_tables: number;
  tables: StandingsTable[];
  not_verified?: Array<StandingsNote & { global_game_id: string; name: string; category: string; score: number }>;
}

/** B32.3 - one of the viewer's own scores that fails the Arcaid standard, and where its appeal stands. */
export interface StandingsNote {
  score_id: string;
  reasons: string[];
  appeal: { status: 'pending' | 'upheld' | 'denied'; sent_at: string; decided_at: string | null; reason: string | null } | null;
  /** Null when it cannot be appealed (any more). */
  appeal_until: string | null;
}

interface AppealLogs {
  id: string;
  status: 'pending' | 'ready' | 'failed' | 'expired';
  requestedAt: string;
  readyAt: string | null;
  failReason: string | null;
  sharedAt: string | null;
}

/** `GET /api/me/standings/appeals/:scoreId`. */
export interface AppealForm extends StandingsNote {
  name: string;
  score: number;
  device: { id: string; name: string | null; kind: 'cabinet' | 'pc'; state: 'ok' | 'unpaired' | 'not_owner' | 'unsupported'; owners: string[] } | null;
  request: AppealLogs | null;
  bundle: AppealLogs | null;
}

/** The server's limit (`src/utils/appealLimits.ts`), for the note and for the decision's reason. */
export const APPEAL_NOTE_MAX = 500;

/** An appeal's dates carry the time: its last day ends at the hour the game did. */
export function appealDateText(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/** "12 tables" while all of them count, "20 of 34 tables" once only the best do. */
export function tablesCounted(row: { tables_counted: number; tables_played: number }): string {
  if (row.tables_played > row.tables_counted) return `${row.tables_counted} of ${row.tables_played} tables`;
  return `${row.tables_played} ${row.tables_played === 1 ? 'table' : 'tables'}`;
}

/** One table's arithmetic in full: "38 of 40 players level or behind: 100 × 38 ÷ 40 = 95". */
export function pointsArithmetic(t: Pick<StandingsTable, 'level_or_behind' | 'field' | 'divisor' | 'points'>): string {
  const floor = t.divisor > t.field ? ` (under ${t.divisor} players counts as ${t.divisor})` : '';
  return `${t.level_or_behind} of ${t.field} ${t.field === 1 ? 'player' : 'players'} level or behind: 100 × ${t.level_or_behind} ÷ ${t.divisor} = ${t.points}${floor}`;
}

/**
 * Types of table that no machine, or hardly one, reports to Arcaid (plan 4.3).
 * An empty Witness only board says so instead of "no scores yet". Simulation is
 * not here: VPX is what Arcaid Witness records.
 */
const NO_MACHINE: Record<string, { title: string; text: string }> = {
  real: {
    title: 'No machine recording for real machines yet',
    text: 'Nothing reads the score off a real pinball machine for Arcaid, so those scores are typed in.',
  },
  arcade_style: {
    title: 'No machine recording for Pinball FX yet',
    text: "Pinball FX, Zaccaria and Star Wars Pinball scores are typed in. AtGames' own tables count here when they are played in an AtGames tournament that is linked to an Arcaid one.",
  },
  video: {
    title: 'No machine recording for video games yet',
    text: 'Arcaid Witness records pinball only, so video game scores are typed in.',
  },
};

export function noMachineFor(scores: StandingsScores, category: string): { title: string; text: string } | null {
  return scores === 'witness' ? NO_MACHINE[category] ?? null : null;
}
