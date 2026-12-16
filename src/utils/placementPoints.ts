/**
 * Placement points: the ONE scoring rule shared by ranking groups (the Rankings
 * page, Seasons) and Live Events (A21, owner 2026-12-15: an event's scoring
 * options match the Rankings options).
 *
 * Each table is ranked on its own. Equal scores share the place (competition
 * ranks: 1, 1, 3), each place earns points by the method, and a player's total
 * is the sum of their best N tables' points, or for `average_rank` the average
 * of their best N places (lower is better). Pure: no database, no I/O.
 */

import type { RankMethod } from '../types/index.js';

export type { RankMethod };

export const RANK_METHODS: readonly RankMethod[] = ['max_10', 'best_game_papa', 'best_game_linear', 'average_rank'];

export function isRankMethod(value: unknown): value is RankMethod {
    return typeof value === 'string' && (RANK_METHODS as readonly string[]).includes(value);
}

/** Points table for Max 10. */
export const MAX_10_POINTS = [100, 80, 65, 50, 40, 30, 20, 15, 10, 5];

/** Countdown's top value when none is set. */
export const DEFAULT_POINTS_TOP = 100;

/**
 * Points for finishing in `place` (1-based) on one table. For `average_rank`
 * the "points" are the place itself, which the caller averages.
 */
export function placementPoints(method: RankMethod, place: number, pointsTop: number = DEFAULT_POINTS_TOP): number {
    switch (method) {
        case 'max_10':
            return place > 10 ? 0 : (MAX_10_POINTS[place - 1] ?? 0);
        case 'best_game_papa':
            // 1st: 100, 2nd: 90, 3rd: 85, then 1 less per place.
            if (place === 1) return 100;
            if (place === 2) return 90;
            if (place === 3) return 85;
            return Math.max(85 - (place - 3), 0);
        case 'best_game_linear':
            // 1st: the top value, 2nd one less ... floored at 0.
            return Math.max(pointsTop + 1 - place, 0);
        case 'average_rank':
            return place;
        default:
            return 0;
    }
}

/**
 * Competition places for scores already sorted best first: equal scores share
 * the place and the next distinct score skips past them (1, 1, 3).
 */
export function competitionPlaces(scoresBestFirst: number[]): number[] {
    const places: number[] = [];
    scoresBestFirst.forEach((score, i) => {
        const prev = scoresBestFirst[i - 1];
        places.push(i > 0 && Number(prev) === Number(score) ? places[i - 1]! : i + 1);
    });
    return places;
}

export interface PlacedGame {
    place: number;
    points: number;
}

/**
 * The games that count toward a player's total: their best `bestN` (all when
 * `bestN` is null or not positive). Best = most points, or for `average_rank`
 * the lowest place. Stable, so equal games keep their input order.
 */
export function countedGames<T extends PlacedGame>(method: RankMethod, games: T[], bestN: number | null | undefined): T[] {
    const sorted = [...games].sort((a, b) => (method === 'average_rank' ? a.place - b.place : b.points - a.points));
    return bestN != null && bestN > 0 ? sorted.slice(0, bestN) : sorted;
}

/**
 * A player's total over their counted games: points summed, or for
 * `average_rank` the mean place rounded to 2 decimals (0 when nothing counts).
 */
export function placementTotal(method: RankMethod, counted: PlacedGame[]): number {
    if (method === 'average_rank') {
        if (counted.length === 0) return 0;
        const avg = counted.reduce((sum, g) => sum + g.place, 0) / counted.length;
        return Math.round(avg * 100) / 100;
    }
    return counted.reduce((sum, g) => sum + g.points, 0);
}

/** Which way a total ranks: `average_rank` is lower-is-better, every other method higher. */
export function compareTotals(method: RankMethod, a: number, b: number): number {
    return method === 'average_rank' ? a - b : b - a;
}
