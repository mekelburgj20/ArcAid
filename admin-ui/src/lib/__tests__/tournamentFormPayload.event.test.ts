import { describe, it, expect } from 'vitest';
import { toPayload, tournamentToFormState, lockedRoundNumbers, roundDraftsFromRows, type Tournament } from '../tournamentFormPayload';
import { defaultFormState } from '../../components/tournamentFormState';
import { defaultEventState } from '../eventTime';

/**
 * The form <-> API boundary for Live Events (v2.135.0, ADR 0017).
 *
 * Two failure modes this pins down, both silent:
 *
 *   1. **An event emitting a cron.** The server rejects it, but more importantly
 *      a cron would hand the tournament to `Scheduler.scheduleTournament`, and
 *      `runMaintenance` would rotate the rounds out from under their own
 *      schedule. A rotation emitting NO cron is the mirror bug: it saves and
 *      then never runs.
 *   2. **Round times losing their timezone.** The admin types wall-clock in the
 *      event's zone; the API stores UTC. An off-by-an-hour conversion produces
 *      a schedule that is wrong with no error anywhere.
 */

const eventState = (overrides: Partial<typeof defaultEventState> = {}) => ({
  ...defaultFormState,
  name: 'Stream Night',
  tag: 'SN',
  format: 'event' as const,
  event: {
    ...defaultEventState,
    timezone: 'America/Chicago',
    checkinOpensLocal: '2026-09-01T19:30',
    checkinRequired: true,
    aggregateMethod: 'average' as const,
    minElapsedSec: 120,
    endGraceSec: 180,
    rounds: [
      { roundNo: 1, gameNames: ['Medieval Madness'], startLocal: '2026-09-01T20:00', endLocal: '2026-09-01T20:25' },
      { roundNo: 2, gameNames: ['Attack from Mars'], startLocal: '2026-09-01T20:30', endLocal: '2026-09-01T20:55' },
    ],
    ...overrides,
  },
});

/** A21 — the event block as the server reads it. */
interface EventBlock {
  rounds: Array<{ roundNo: number; gameName: string; scheduledStartAt: string | null; scheduledEndAt: string | null }>;
  aggregateMethod: string;
  bestN: number | null;
  minTables: number | null;
  pointsTop: number | null;
  tieBreak: string;
  checkinOpensAt?: string | null;
  checkinRequired?: boolean;
  minElapsedSec?: number | null;
  endGraceSec?: number;
}

/** The parts of the request body these tests read. */
interface WirePayload {
  format: string;
  cadence: { cron?: string; timezone?: string };
  event: EventBlock;
}
const eventOf = (state: Parameters<typeof toPayload>[0]) => (toPayload(state, {}) as unknown as { event: EventBlock }).event;

describe('toPayload — event', () => {
  it('emits the event block with UTC round windows and NO cron', () => {
    const payload = toPayload(eventState(), { id: 'x', is_active: true }) as unknown as WirePayload;

    expect(payload.format).toBe('event');
    expect(payload.cadence.cron).toBeUndefined();
    expect(payload.cadence.timezone).toBe('America/Chicago');

    // 2026-09-01 is CDT (UTC-5), so 20:00 local is 01:00 UTC the next day.
    expect(payload.event.rounds[0].scheduledStartAt).toBe('2026-09-02T01:00:00.000Z');
    expect(payload.event.rounds[0].scheduledEndAt).toBe('2026-09-02T01:25:00.000Z');
    expect(payload.event.rounds[1].scheduledStartAt).toBe('2026-09-02T01:30:00.000Z');
    expect(payload.event.checkinOpensAt).toBe('2026-09-02T00:30:00.000Z');

    expect(payload.event.checkinRequired).toBe(true);
    expect(payload.event.aggregateMethod).toBe('average');
    expect(payload.event.minElapsedSec).toBe(120);
    expect(payload.event.endGraceSec).toBe(180);
  });

  it('sends null rather than 0 when the gear-up badge is off', () => {
    const payload = { event: eventOf(eventState({ minElapsedSec: 0 })) };
    expect(payload.event.minElapsedSec).toBeNull();
  });

  it('sends a null check-in time when the field is blank (opens immediately)', () => {
    const payload = { event: eventOf(eventState({ checkinOpensLocal: '' })) };
    expect(payload.event.checkinOpensAt).toBeNull();
  });

  it('trims round game names', () => {
    const payload = toPayload(eventState({
      rounds: [{ roundNo: 1, gameNames: ['  Medieval Madness  '], startLocal: '2026-09-01T20:00', endLocal: '2026-09-01T20:25' }],
    }), {}) as unknown as WirePayload;
    expect(payload.event.rounds[0].gameName).toBe('Medieval Madness');
  });

  // A21 (owner 2026-12-15): one wire entry per TABLE, sharing the round's number and window.
  it('flattens a round of several tables into one entry per table with the same window', () => {
    const payload = { event: eventOf(eventState({
      rounds: [
        { roundNo: 1, gameNames: ['Dune', 'Avengers, The (Stern 2012)'], startLocal: '2026-12-15T18:00', endLocal: '2026-12-29T18:00' },
        { roundNo: 2, gameNames: ['Congo'], startLocal: '2026-12-29T18:00', endLocal: '2026-12-30T18:00' },
      ],
    })) };
    expect(payload.event.rounds).toEqual([
      { roundNo: 1, gameName: 'Dune', scheduledStartAt: '2026-12-16T00:00:00.000Z', scheduledEndAt: '2026-12-30T00:00:00.000Z' },
      { roundNo: 1, gameName: 'Avengers, The (Stern 2012)', scheduledStartAt: '2026-12-16T00:00:00.000Z', scheduledEndAt: '2026-12-30T00:00:00.000Z' },
      { roundNo: 2, gameName: 'Congo', scheduledStartAt: '2026-12-30T00:00:00.000Z', scheduledEndAt: '2026-12-31T00:00:00.000Z' },
    ]);
  });

  it('sends each scoring setting only for the method that reads it, 0 as null', () => {
    const papa = { event: eventOf(eventState({ aggregateMethod: 'best_game_papa', bestN: 3, minTables: 2, pointsTop: 50, tieBreak: 'best_finish' })) };
    expect(papa.event).toMatchObject({ aggregateMethod: 'best_game_papa', bestN: 3, minTables: null, pointsTop: null, tieBreak: 'best_finish' });

    const all = { event: eventOf(eventState({ aggregateMethod: 'max_10', bestN: 0 })) };
    expect(all.event.bestN).toBeNull();

    const avg = { event: eventOf(eventState({ aggregateMethod: 'average_rank', bestN: 0, minTables: 2 })) };
    expect(avg.event).toMatchObject({ bestN: null, minTables: 2, pointsTop: null, tieBreak: 'none' });

    const countdown = { event: eventOf(eventState({ aggregateMethod: 'best_game_linear', pointsTop: 50 })) };
    expect(countdown.event.pointsTop).toBe(50);
    expect(eventOf(eventState({ aggregateMethod: 'best_game_linear', pointsTop: 0 })).pointsTop).toBeNull();

    // A raw-score method reads none of them.
    const sum = { event: eventOf(eventState({ aggregateMethod: 'sum', bestN: 3, minTables: 2, pointsTop: 50 })) };
    expect(sum.event).toMatchObject({ aggregateMethod: 'sum', bestN: null, minTables: null, pointsTop: null });
  });
});

describe('toPayload — rotation is unchanged', () => {
  it('still emits its cron and no event block', () => {
    const payload = toPayload({ ...defaultFormState, name: 'Daily Grind', tag: 'DG' }, { id: 'x' }) as unknown as WirePayload;
    expect(payload.format).toBe('rotation');
    expect(payload.cadence.cron).toBe(defaultFormState.schedule.cron);
    expect(payload.event).toBeUndefined();
  });
});

describe('tournamentToFormState', () => {
  const row: Tournament = {
    id: 't1',
    name: 'Stream Night',
    type: 'SN',
    mode: 'pinball',
    cadence: JSON.stringify({ timezone: 'America/Chicago' }),
    platform_rules: '{}',
    is_active: 1,
    display_order: 0,
    max_active_games: 1,
    cleanup_rule: '{"mode":"retain","count":0}',
    winner_picks: 1,
    auto_pick: 1,
    eligibility_days: 120,
    winner_pick_window_min: 60,
    runnerup_pick_window_min: 30,
    format: 'event',
    checkin_opens_at: '2026-09-02T00:30:00.000Z',
    checkin_required: 0,
    aggregate_method: 'sum',
    min_elapsed_sec: 90,
    end_grace_sec: 150,
    rounds: [
      { id: 'g1', name: 'Medieval Madness', status: 'COMPLETED', round_no: 1, scheduled_start_at: '2026-09-02T01:00:00.000Z', scheduled_end_at: '2026-09-02T01:25:00.000Z' },
      { id: 'g2', name: 'Attack from Mars', status: 'SCHEDULED', round_no: 2, scheduled_start_at: '2026-09-02T01:30:00.000Z', scheduled_end_at: '2026-09-02T01:55:00.000Z' },
    ],
  };

  it('hydrates rounds back into local wall-clock start and end', () => {
    const state = tournamentToFormState(row);
    expect(state.format).toBe('event');
    expect(state.event.timezone).toBe('America/Chicago');
    expect(state.event.checkinOpensLocal).toBe('2026-09-01T19:30');
    expect(state.event.checkinRequired).toBe(false);
    expect(state.event.aggregateMethod).toBe('sum');
    expect(state.event.savedAggregateMethod).toBe('sum');
    expect(state.event.minElapsedSec).toBe(90);
    expect(state.event.endGraceSec).toBe(150);
    expect(state.event.rounds).toEqual([
      { roundNo: 1, gameNames: ['Medieval Madness'], startLocal: '2026-09-01T20:00', endLocal: '2026-09-01T20:25' },
      { roundNo: 2, gameNames: ['Attack from Mars'], startLocal: '2026-09-01T20:30', endLocal: '2026-09-01T20:55' },
    ]);
  });

  it('survives a full round-trip without drifting the schedule', () => {
    const payload = toPayload(tournamentToFormState(row), {}) as unknown as WirePayload;
    expect(payload.event.rounds[0].scheduledStartAt).toBe(row.rounds![0]!.scheduled_start_at);
    expect(payload.event.rounds[0].scheduledEndAt).toBe(row.rounds![0]!.scheduled_end_at);
    expect(payload.event.rounds[1].scheduledStartAt).toBe(row.rounds![1]!.scheduled_start_at);
    expect(payload.event.checkinOpensAt).toBe(row.checkin_opens_at);
  });

  it('groups the per-table rows back into rounds and reads the scoring columns (A21)', () => {
    const state = tournamentToFormState({
      ...row,
      aggregate_method: 'best_game_linear',
      event_best_n: 2,
      event_min_tables: null,
      event_points_top: 50,
      event_tie_break: 'best_finish',
      rounds: [
        { id: 'a', name: 'Dune', status: 'ACTIVE', round_no: 1, scheduled_start_at: '2026-09-02T01:00:00.000Z', scheduled_end_at: '2026-09-02T01:25:00.000Z' },
        { id: 'b', name: 'Congo', status: 'ACTIVE', round_no: 1, scheduled_start_at: '2026-09-02T01:00:00.000Z', scheduled_end_at: '2026-09-02T01:25:00.000Z' },
        { id: 'c', name: 'Taxi', status: 'SCHEDULED', round_no: 2, scheduled_start_at: '2026-09-02T01:30:00.000Z', scheduled_end_at: '2026-09-02T01:55:00.000Z' },
      ],
    });
    expect(state.event.rounds).toEqual([
      { roundNo: 1, gameNames: ['Dune', 'Congo'], startLocal: '2026-09-01T20:00', endLocal: '2026-09-01T20:25' },
      { roundNo: 2, gameNames: ['Taxi'], startLocal: '2026-09-01T20:30', endLocal: '2026-09-01T20:55' },
    ]);
    expect(state.event).toMatchObject({
      aggregateMethod: 'best_game_linear', savedAggregateMethod: 'best_game_linear',
      bestN: 2, minTables: 0, pointsTop: 50, tieBreak: 'best_finish',
    });
    // And back out: one entry per table again.
    expect(eventOf(state).rounds.map(r => [r.roundNo, r.gameName])).toEqual([[1, 'Dune'], [1, 'Congo'], [2, 'Taxi']]);
  });

  it('reads an old event with no stored method as best, and unknown columns as the defaults', () => {
    const state = tournamentToFormState({ ...row, aggregate_method: undefined });
    expect(state.event).toMatchObject({ aggregateMethod: 'best', savedAggregateMethod: 'best', bestN: 0, minTables: 0, pointsTop: 100, tieBreak: 'none' });
  });

  it('sorts rounds that arrive out of order', () => {
    const drafts = roundDraftsFromRows([
      { id: 'c', name: 'Taxi', status: 'SCHEDULED', round_no: 2, scheduled_start_at: '2026-09-02T01:30:00.000Z', scheduled_end_at: '2026-09-02T01:55:00.000Z' },
      { id: 'a', name: 'Dune', status: 'SCHEDULED', round_no: 1, scheduled_start_at: '2026-09-02T01:00:00.000Z', scheduled_end_at: '2026-09-02T01:25:00.000Z' },
    ], 'UTC');
    expect(drafts.map(d => d.roundNo)).toEqual([1, 2]);
  });

  it('treats a row with no format as rotation', () => {
    const state = tournamentToFormState({ ...row, format: undefined, rounds: undefined });
    expect(state.format).toBe('rotation');
    expect(state.event.rounds).toEqual(defaultEventState.rounds);
  });

  it('reports only non-SCHEDULED rounds as locked', () => {
    expect(lockedRoundNumbers(row)).toEqual([1]);
    expect(lockedRoundNumbers({ ...row, rounds: undefined })).toEqual([]);
    // A21: a round of several started tables is one locked round, listed once.
    expect(lockedRoundNumbers({ ...row, rounds: [row.rounds![0]!, { ...row.rounds![0]!, id: 'g1b', name: 'Congo' }, row.rounds![1]!] })).toEqual([1]);
  });
});
