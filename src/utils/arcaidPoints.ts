import { competitionRanks } from './globalBoardSlice.js';

/**
 * Arcaid Points (B32.2, ADR 0044 decision 1). The formula, its floor and its cap
 * live here and nowhere else; the page gets the worked numbers from the server.
 * The player's explanation is `admin-ui/src/lib/arcaidPointsText.ts`.
 */

/** A table with fewer players than this is worth what it would be with this many. */
export const POINTS_FIELD_FLOOR = 10;

/** How many of a player's tables make up their total. */
export const POINTS_BEST_TABLES = 20;

/** One table's points, with the numbers the arithmetic is shown from. */
export interface TablePoints {
    /** Players the score finished level with or ahead of, the player included. */
    level_or_behind: number;
    /** `max(field, POINTS_FIELD_FLOOR)`. */
    divisor: number;
    points: number;
}

/** `round(100 x (field - rank + 1) / max(field, 10))`, `rank` being a competition rank. */
export function arcaidPoints(rank: number, field: number): TablePoints {
    const levelOrBehind = field - rank + 1;
    const divisor = Math.max(field, POINTS_FIELD_FLOOR);
    return { level_or_behind: levelOrBehind, divisor, points: Math.round((100 * levelOrBehind) / divisor) };
}

/** Places over a list already sorted by points, most first: equal totals share a place. */
export function standingPlaces(rows: ReadonlyArray<{ points: number }>): number[] {
    return competitionRanks(rows.map(r => ({ score: r.points })));
}
