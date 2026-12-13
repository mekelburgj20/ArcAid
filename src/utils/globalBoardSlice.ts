/**
 * Who and when on a Global Scoreboard board (B32.1, `docs/global-standings-plan.md`
 * sections 1 and 3.3): `window` = all | year | month, `slice` = everyone | friends |
 * one country, state or birth decade (B32.5, `boardGroups.ts`).
 *
 * The one rule: a filter narrows the list, it never re-scores it. A window does
 * change which score is a player's best (their best submitted inside it); a slice
 * only removes players. Either way the places are renumbered among whoever is
 * left, as competition ranks (ties share a place).
 *
 * With neither on, `boardSliceSql` adds nothing, so the default read keeps the
 * exact SQL it had.
 */
import { boardGroupSlice, readBoardGroup, type BoardGroupSlice } from './boardGroups.js';

export const BOARD_WINDOWS = ['all', 'year', 'month'] as const;
export type BoardWindow = typeof BOARD_WINDOWS[number];

export type BoardSliceName = 'everyone' | 'friends' | BoardGroupSlice;

/** A narrowed board. Absent (undefined) means the default read: everyone, all time. */
export interface BoardNarrowing {
    /** Submitted at or after `from` and before `to`: UTC dates, `YYYY-MM-DD`. Null = all time. */
    window: { from: string; to: string } | null;
    /** Every id the sliced players' rows may carry (`FriendsService.getFriendCircle`, `PlayerAttributesService.playersIn`). Null = everyone. */
    playerIds: string[] | null;
}

/** Unknown, missing or repeated values read as the default, never an error. */
export function parseBoardWindow(raw: unknown): BoardWindow {
    return raw === 'year' || raw === 'month' ? raw : 'all';
}

/** A group comes back as the one it is shown as, so a young decade is already the youngest group. */
export function parseBoardSlice(raw: unknown): BoardSliceName {
    if (raw === 'friends') return 'friends';
    const group = readBoardGroup(raw);
    return group ? boardGroupSlice(group) : 'everyone';
}

/**
 * The calendar year or month (UTC) holding `now`, as two bare dates.
 *
 * Bare dates on purpose. `global_scores.submitted_at` is TEXT in two shapes:
 * ISO (`2026-12-01T00:00:00.000Z`, what every live write stamps) and SQLite's
 * own (`2026-12-01 00:00:00`, the column default and the admin backfill), both
 * UTC. A space sorts before a `T`, so an ISO boundary would put a midnight row
 * of the second shape in the month before; `2026-12-01` is a prefix of both and
 * sorts before either.
 */
export function boardWindowBounds(window: BoardWindow, now: Date = new Date()): { from: string; to: string } | null {
    if (window === 'all') return null;
    const year = now.getUTCFullYear();
    const month = now.getUTCMonth();
    const day = (y: number, m: number) => new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
    return window === 'year'
        ? { from: day(year, 0), to: day(year + 1, 0) }
        : { from: day(year, month), to: day(year, month + 1) };
}

/**
 * The account a `global_scores` row belongs to: its submitter, else whoever the
 * iScored name is linked to when the row only carries an `iscored:*` id, else
 * the row's own player id. `table` is the name or alias the query reads it under.
 */
export function boardOwnerExpr(table: string): string {
    return `COALESCE(
        CASE WHEN ${table}.submitted_by_user_id NOT LIKE 'iscored:%' THEN ${table}.submitted_by_user_id END,
        CASE WHEN ${table}.player_id LIKE 'iscored:%' THEN (
            SELECT um.discord_user_id FROM user_mappings um
            WHERE um.iscored_username = ${table}.iscored_username COLLATE NOCASE
            LIMIT 1
        ) END,
        ${table}.player_id
    )`;
}

/**
 * The extra `AND` terms for a narrowed read. The ids travel as ONE JSON
 * parameter, so a viewer who follows thousands of players never meets SQLite's
 * parameter limit.
 */
export function boardSliceSql(table: string, narrowing?: BoardNarrowing): { clause: string; params: string[] } {
    if (!narrowing) return { clause: '', params: [] };
    const terms: string[] = [];
    const params: string[] = [];
    if (narrowing.window) {
        terms.push(`AND ${table}.submitted_at >= ? AND ${table}.submitted_at < ?`);
        params.push(narrowing.window.from, narrowing.window.to);
    }
    if (narrowing.playerIds) {
        terms.push(`AND ${boardOwnerExpr(table)} IN (SELECT value FROM json_each(?))`);
        params.push(JSON.stringify(narrowing.playerIds));
    }
    return { clause: terms.join(' '), params };
}

/** Competition ranks over rows already sorted best first: equal scores share a place, the next one skips past them. */
export function competitionRanks(rows: ReadonlyArray<{ score: number }>): number[] {
    const ranks: number[] = [];
    rows.forEach((row, i) => {
        ranks.push(i > 0 && rows[i - 1]!.score === row.score ? ranks[i - 1]! : i + 1);
    });
    return ranks;
}
