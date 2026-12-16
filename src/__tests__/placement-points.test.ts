import { describe, it, expect } from 'vitest';
import {
    placementPoints, competitionPlaces, countedGames, placementTotal, compareTotals, isRankMethod,
    DEFAULT_POINTS_TOP,
} from '../utils/placementPoints.js';

/**
 * A21: the ONE placement-points rule, shared by ranking groups and events
 * scored by the Rankings methods. These pin the numbers the Rankings page has
 * always produced, so moving the rule here changed nothing there.
 */
describe('placementPoints', () => {
    it('Max 10 pays the table and nothing past 10th', () => {
        expect([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map(p => placementPoints('max_10', p, 100)))
            .toEqual([100, 80, 65, 50, 40, 30, 20, 15, 10, 5, 0]);
    });

    it('Best Game (PAPA) pays 100, 90, 85, then one less a place, never below 0', () => {
        expect([1, 2, 3, 4, 5].map(p => placementPoints('best_game_papa', p, 100))).toEqual([100, 90, 85, 84, 83]);
        expect(placementPoints('best_game_papa', 200, 100)).toBe(0);
    });

    it('Countdown counts down from its top value', () => {
        expect([1, 2, 3].map(p => placementPoints('best_game_linear', p, 50))).toEqual([50, 49, 48]);
        expect(placementPoints('best_game_linear', 60, 50)).toBe(0);
        expect(placementPoints('best_game_linear', 1, DEFAULT_POINTS_TOP)).toBe(100);
    });

    it('Average Rank scores the place itself', () => {
        expect(placementPoints('average_rank', 4, 100)).toBe(4);
    });
});

describe('competitionPlaces', () => {
    it('shares a place on equal scores and skips the next', () => {
        expect(competitionPlaces([900, 800, 800, 700])).toEqual([1, 2, 2, 4]);
        expect(competitionPlaces([])).toEqual([]);
    });
});

describe('countedGames and placementTotal', () => {
    const games = [
        { place: 3, points: 65 },
        { place: 1, points: 100 },
        { place: 5, points: 40 },
    ];

    it('keeps the best N by points, or by place for Average Rank', () => {
        expect(countedGames('max_10', games, 2).map(g => g.points)).toEqual([100, 65]);
        expect(countedGames('average_rank', games, 2).map(g => g.place)).toEqual([1, 3]);
        expect(countedGames('max_10', games, null)).toHaveLength(3);
    });

    it('sums points, or averages places to two decimals', () => {
        expect(placementTotal('max_10', games)).toBe(205);
        expect(placementTotal('average_rank', games)).toBe(3);
        expect(placementTotal('average_rank', [{ place: 1, points: 1 }, { place: 2, points: 2 }, { place: 2, points: 2 }])).toBe(1.67);
        expect(placementTotal('max_10', [])).toBe(0);
    });

    it('orders totals high first, except Average Rank low first', () => {
        expect(compareTotals('max_10', 200, 100)).toBeLessThan(0);
        expect(compareTotals('average_rank', 1.5, 2)).toBeLessThan(0);
        expect(compareTotals('max_10', 100, 100)).toBe(0);
    });

    it('knows the four Rankings methods and nothing else', () => {
        expect(['max_10', 'best_game_papa', 'best_game_linear', 'average_rank'].every(isRankMethod)).toBe(true);
        expect(isRankMethod('sum')).toBe(false);
        expect(isRankMethod('best')).toBe(false);
    });
});
