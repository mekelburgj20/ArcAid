/**
 * C23.1 (ADR 0053) — the catalogue health report's shape (`GET /api/admin/catalogue/health`,
 * `src/services/CatalogueHealthService.ts`) and the words each check is shown with.
 * A new check is a key here, in the service, and in the service's `HEALTH_LABELS`.
 */

export type HealthCheckKey =
  | 'shared_ids'
  | 'likely_duplicates'
  | 'no_source'
  | 'old_wizard_rows'
  | 'old_wizard_rows_hidden'
  | 'no_id_unused'
  | 'no_id_used'
  | 'review_waiting'
  | 'room_games_tied'
  | 'shared_names';

export interface HealthRow {
  id: string;
  name: string;
  manufacturer: string | null;
  year: number | null;
  type: string;
  imported_from: string | null;
  vps_id: string | null;
  opdb_id: string | null;
  igdb_id: number | null;
  atgames_id: number | null;
  ra_id: number | null;
  ipdb_url: string | null;
  /** Room games only (C23.4.3): what else tells two games of one name apart. */
  image_url?: string | null;
  platforms?: string[];
  /** "Original 2022, Balutito and team" */
  told_apart_by?: string | null;
}

/** C23.4.3: the room game an item is about. A Throwdown has no room, so its tournament names it. */
export interface HealthRoomGame {
  roomId: string | null;
  tournamentId: string | null;
  name: string;
  /** The catalogue game it is linked to; null = nothing says. */
  linkedTo: string | null;
  live: number;
  finished: number;
}

export interface HealthItem {
  label?: string;
  rows: HealthRow[];
  game?: HealthRoomGame;
}

/** The answer of `POST /api/admin/catalogue/room-game-link`. */
export interface RoomGameLinkResult {
  to: { id: string; name: string };
  games: number;
  scores: number;
  globalScores: number;
  ratings: number;
}

/** The answer of `POST /api/admin/catalogue/health/delete-unused` (C23.6), row by row. */
export interface DeleteUnusedResult {
  deleted: Array<{ id: string; name: string }>;
  skipped: Array<{ id: string; name: string | null; reason: string }>;
  failed: Array<{ id: string; name: string | null; reason: string }>;
}

export interface HealthReport {
  checkedAt: string;
  approvedRows: number;
  checks: Array<{
    key: HealthCheckKey;
    count: number;
    alerts: boolean;
    items: HealthItem[];
    /** `room_games_tied` only: room games of a shared name that are linked, to change a wrong one. */
    linked?: HealthItem[];
  }>;
  previous: { takenAt: string; counts: Partial<Record<HealthCheckKey, number>> } | null;
}

export const CHECK_TEXT: Record<HealthCheckKey, { label: string; about: string }> = {
  shared_ids: {
    label: 'A source id on more than one row',
    about: 'Two rows claim the same VPS, OPDB, IGDB, AtGames or RetroAchievements game. Should always be zero.',
  },
  likely_duplicates: {
    label: 'Likely duplicates',
    about: 'The same name spelled two ways with the same maker and year ("X-Files" and "The X Files"). Merge them.',
  },
  no_source: {
    label: 'Rows with no source',
    about: 'Nothing records which import made the row, so tools that act by source cannot see it.',
  },
  old_wizard_rows: {
    label: 'Old Wizard rows',
    about: 'Rows the old Wizard README import made, with no VPS id. Merge them through Old Wizard Rows below.',
  },
  old_wizard_rows_hidden: {
    label: 'Old Wizard rows the tool cannot see',
    about: 'Old Wizard rows with no source recorded, so Old Wizard Rows does not list them yet.',
  },
  no_id_unused: {
    label: 'No source id, nothing uses it',
    about: 'No source vouches for the row (no id, Wizard folder or Steam table names it) and nothing holds it: no score, room game, rating, comment, My Tables entry, pin, poll, room style, table file or ROM link. Open this to tick rows and delete them. Video and arcade games typed in by hand are left out: none has a source.',
  },
  no_id_used: {
    label: 'No source id, in use',
    about: 'No source vouches for the row (no id, Wizard folder or Steam table names it), but something holds it: a merge keeps those, a delete would not.',
  },
  review_waiting: {
    label: 'New games waiting for review over a week',
    about: 'Provisional games (a pinball table an import made, or a video or arcade game a room added by hand) that nobody has kept or merged in seven days. See New games to review below.',
  },
  room_games_tied: {
    label: 'Live room games whose name more than one row holds',
    about: 'A room game that is live, queued or scheduled, not linked to a catalogue game, under a name two or more rows hold. Nothing can say which machine it is, so its scores stay off the Global Scoreboard. If the rows are the same game, merge them; if not, open this and say which one it is.',
  },
  shared_names: {
    label: 'Names held by more than one row',
    about: 'Often different machines (Domino: Gottlieb 1968, Williams 1952). A lookup by name alone cannot tell them apart. Not alerted.',
  },
};
