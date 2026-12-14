import { describe, it, expect } from 'vitest';
import { isNarrowed, readBoardView, withBoardView } from '../boardView';
import { isFollowable } from '../followable';
import { cardDetailHref } from '../../components/GlobalGameCard';
import { planRows } from '../scoreboardDensity';
import type { GlobalGameCardGame, TopScoreEntry } from '../../components/GlobalGameCard';

/** B32.1 — the who / when choice, and what it does to a card's link and lines. */

const read = (query: string) => readBoardView(new URLSearchParams(query));

describe('board view in the URL', () => {
  it('reads both choices, and anything unknown as the default', () => {
    expect(read('slice=friends&window=month')).toEqual({ slice: 'friends', window: 'month' });
    expect(read('window=year')).toEqual({ slice: 'everyone', window: 'year' });
    expect(read('slice=rivals&window=week')).toEqual({ slice: 'everyone', window: 'all' });
    expect(isNarrowed(read(''))).toBe(false);
    expect(isNarrowed(read('slice=friends'))).toBe(true);
  });

  it('reads a country, a state and a decade, and a young decade as the youngest group (B32.5)', () => {
    for (const slice of ['country-US', 'state-US-AL', 'born-1970']) expect(read(`slice=${slice}`).slice).toBe(slice);
    expect(read('slice=born-2010').slice).toMatch(/^born-20[0-9]0$/);
    expect(read('slice=born-2010')).toEqual(read('slice=born-2020'));
    for (const slice of ['country-XX', 'state-US-ZZ', 'born-1974', 'country-us']) expect(read(`slice=${slice}`).slice).toBe('everyone');
    expect(withBoardView('', read('slice=state-US-AL&window=month')).toString()).toBe('slice=state-US-AL&window=month');
  });

  it('writes only what is not the default and keeps every other parameter', () => {
    expect(withBoardView('room=x&window=year', { slice: 'friends', window: 'all' }).toString()).toBe('room=x&slice=friends');
  });

  it("goes along on a card's link, and a plain board's link is unchanged", () => {
    expect(cardDetailHref('g1', 'simulation', { slice: 'friends', window: 'month' }))
      .toBe('/games/g1?category=simulation&slice=friends&window=month');
    expect(cardDetailHref('g1', null, { slice: 'everyone', window: 'year' })).toBe('/games/g1?window=year');
    expect(cardDetailHref('g1', 'simulation')).toBe('/games/g1?category=simulation');
    expect(cardDetailHref('g1')).toBe('/games/g1');
  });
});

describe('who can be followed', () => {
  it('is an account, never a name nobody has linked or a placeholder id', () => {
    expect(isFollowable('100000000000000002', '100000000000000002')).toBe(true);
    expect(isFollowable('google:5551')).toBe(true);
    for (const id of [null, undefined, '', 'ANON', 'SYSTEM', 'COMMUNITY', 'DELETED', 'iscored:leon', 'atgames:9']) {
      expect(isFollowable(id)).toBe(false);
    }
    expect(isFollowable('100000000000000002', 'iscored:leon')).toBe(false);
  });
});

describe("a narrowed card's lines", () => {
  const entry = (name: string, score: number, over: Partial<TopScoreEntry> = {}) =>
    ({ iscored_username: name, display_name: null, score, ...over }) as TopScoreEntry;
  const game = (over: Partial<GlobalGameCardGame>) => ({ global_game_id: 'g', top_scores: [], ...over }) as GlobalGameCardGame;

  it('prints a shared place on both tied lines, drops neither, and marks only mine as mine', () => {
    const rows = planRows(game({
      top_scores: [entry('Pete', 500, { rank: 1 }), entry('Leon', 500, { rank: 1 }), entry('Me', 400, { rank: 3 })],
      my_rank: 3, my_position: 3, my_score: 400,
      neighbors: [entry('Leon', 500, { rank: 1, position: 2 }), entry('Me', 400, { rank: 3, position: 3 })],
    }), 'mine').rows;
    expect(rows.map(r => [r.rank, r.place, r.entry.iscored_username, r.isYou, r.isNext]))
      .toEqual([[1, 1, 'Pete', false, false], [2, 1, 'Leon', false, true], [3, 3, 'Me', true, false]]);
  });

  it('does not call a player level with me the next one to pass', () => {
    const rows = planRows(game({
      top_scores: [entry('Leon', 500, { rank: 1 }), entry('Me', 500, { rank: 1 })],
      my_rank: 1, my_position: 2, my_score: 500, neighbors: [],
    }), 'mine').rows;
    expect(rows.map(r => [r.place, r.isYou, r.isNext])).toEqual([[1, false, false], [1, true, false]]);
  });
});
