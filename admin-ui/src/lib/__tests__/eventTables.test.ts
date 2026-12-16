import { describe, it, expect } from 'vitest';
import { eventRoundCount, eventShapeLabel, eventStateLabel, groupEventRounds, roundTableNames } from '../eventDisplay';
import { eventMethodLabel, eventRankedByText, eventTotalHeader, isRankMethod, parseEventMethod, RANK_METHOD_IDS } from '../rankMethods';
import type { EventRoundRow, Tournament } from '../tournamentFormPayload';

/**
 * A21 (owner 2026-12-15) — `rounds` on a tournament row is one row per TABLE.
 * The admin list and the run-an-event panel read it as rounds.
 */

const row = (id: string, round_no: number, name: string, status = 'SCHEDULED', hour = 18 + round_no): EventRoundRow => ({
  id, name, status, round_no,
  scheduled_start_at: `2026-12-15T${hour}:00:00.000Z`, scheduled_end_at: `2026-12-15T${hour}:59:00.000Z`,
});

const event = (rounds: EventRoundRow[]) => ({ format: 'event', rounds, is_active: 1 } as unknown as Tournament);

describe('reading per-table rows as rounds', () => {
  const rows = [row('a', 1, 'Dune', 'ACTIVE'), row('b', 1, 'Avengers, The (Stern 2012)', 'ACTIVE'), row('c', 2, 'Taxi')];

  it('counts rounds, not tables, and labels the shape', () => {
    expect(eventRoundCount(event(rows))).toBe(2);
    expect(eventShapeLabel(event(rows))).toBe('2R · 3T');
    expect(eventShapeLabel(event([row('a', 1, 'Dune'), row('b', 2, 'Taxi')]))).toBe('2R');
    expect(eventShapeLabel(event([]))).toBe('0R');
  });

  it('groups a round\'s tables in order, with the round\'s state and window', () => {
    const groups = groupEventRounds([rows[2]!, ...rows.slice(0, 2)]);
    expect(groups.map(g => [g.roundNo, g.tables.map(t => t.name), g.status])).toEqual([
      [1, ['Dune', 'Avengers, The (Stern 2012)'], 'ACTIVE'],
      [2, ['Taxi'], 'SCHEDULED'],
    ]);
    expect(groups[0]!.scheduled_start_at).toBe(rows[0]!.scheduled_start_at);
    expect(groupEventRounds([row('x', 1, 'A', 'COMPLETED'), row('y', 1, 'B', 'COMPLETED')])[0]!.status).toBe('COMPLETED');
  });

  it('names a round\'s tables, and "Live · R1/2" counts rounds', () => {
    expect(roundTableNames(event(rows), 1)).toBe('Dune, Avengers, The (Stern 2012)');
    const now = Date.parse('2026-12-15T19:30:00.000Z');
    expect(eventStateLabel('live', event(rows), now).text).toBe('Live · R1/2');
  });
});

describe('event scoring methods (one list with Rankings)', () => {
  it('knows the seven methods and nothing else', () => {
    expect(RANK_METHOD_IDS).toEqual(['max_10', 'average_rank', 'best_game_papa', 'best_game_linear']);
    expect(isRankMethod('best_game_papa')).toBe(true);
    expect(isRankMethod('sum')).toBe(false);
    expect(parseEventMethod('average')).toBe('average');
    expect(parseEventMethod('nonsense')).toBeNull();
    expect(eventMethodLabel('best_game_linear')).toBe('Countdown');
    expect(eventMethodLabel('best')).toBe('Best single table score');
  });

  it('words the result line and the total column plainly', () => {
    expect(eventRankedByText('best_game_papa', 3)).toBe('Best Game (PAPA) points, best 3 tables count');
    expect(eventRankedByText('best_game_linear', null)).toBe('Countdown points');
    expect(eventRankedByText('average_rank', null)).toBe('average place across the tables, lower is better');
    expect(eventRankedByText('sum')).toBe('the total of all table scores');
    expect(eventTotalHeader('max_10')).toBe('Points');
    expect(eventTotalHeader('average_rank')).toBe('Avg place');
    expect(eventTotalHeader('average')).toBe('Average');
    expect(eventTotalHeader('best')).toBe('Best');
  });
});
