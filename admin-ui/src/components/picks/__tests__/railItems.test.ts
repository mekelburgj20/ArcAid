import { describe, it, expect } from 'vitest';
import { buildRailItems } from '../railItems';
import { pickTimeLeft, pickTimeSpan } from '../pickTime';

/** A51.3: the tournament rail's words, and the time left on a turn. */

const T = [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Bravo' }];
const base = {
  tournaments: T,
  signedIn: true,
  pendingPicks: [],
  queuedGames: [],
  ineligibleGameIds: new Set<string>(),
  pollIds: new Set<string>(),
  nextRotation: new Map<string, string | null>(),
  disposition: null,
  now: Date.parse('2026-12-01T12:00:00Z'),
};
const q = (id: string, tid: string, extra: object = {}) => ({
  id, game_name: `Game ${id}`, tournament_id: tid, tournament_name: tid, queue_order: 1, ...extra,
});
const texts = (item: { chips: { text: string }[]; lines: { text: string }[] }) =>
  [...item.chips.map(c => c.text), ...item.lines.map(l => l.text)];

describe('buildRailItems', () => {
  it('says a held head of queue is on hold, and an ineligible one is on cooldown', () => {
    const [a, b] = buildRailItems({
      ...base,
      queuedGames: [q('a1', 'a', { held: true }), q('b1', 'b')],
      ineligibleGameIds: new Set(['b1']),
    });
    expect(texts(a!)).toEqual(['Next pick on hold', '1 queued', 'Next: Game a1']);
    expect(texts(b!)).toEqual(['Next pick on cooldown', '1 queued', 'Next: Game b1']);
  });

  it('names the pick that plays next, not one that waits for its cooldown (A6)', () => {
    const allowed = { state: 'allowed', canAsk: false } as const;
    const rows = (over: object) => texts(buildRailItems({ ...base, queuedGames: [q('a1', 'a', { held: true, daysUntilAvailable: 4, ...over }), q('a2', 'a')] })[0]!);
    expect(rows({})).toEqual(['1 on hold', '2 queued', 'Next: Game a2']);
    // Allowed once, or its cooldown is over: it plays next.
    expect(rows({ exception: allowed })).toEqual(['2 queued', 'Next: Game a1']);
    expect(rows({ daysUntilAvailable: 0 })).toEqual(['2 queued', 'Next: Game a1']);
  });

  it('marks a paused tournament Paused, keeps its queue words, and gives it no rotation time', () => {
    const [a, b] = buildRailItems({
      ...base,
      queuedGames: [q('a1', 'a'), q('b1', 'b')],
      pausedIds: new Set(['a']),
      nextRotation: new Map([['a', '2026-12-01T20:00:00Z'], ['b', '2026-12-01T20:00:00Z']]),
    });
    expect(a!.chips[0]).toEqual({ text: 'Paused', tone: 'amber' });
    expect(texts(a!)).toEqual(['Paused', '1 queued', 'Next: Game a1']);
    expect(texts(b!)).not.toContain('Paused');
    expect(texts(b!).some(t => t.startsWith('Next rotation'))).toBe(true);
  });

  it('names the next-win choice only when it is not the default', () => {
    const [a, b] = buildRailItems({ ...base, disposition: { tournamentId: 'b', kind: 'forfeit' } });
    expect(texts(a!)).toEqual(['Nothing queued']);
    expect(texts(b!)).toContain('If you win: Forfeit to runner-up');
  });

  it('a turn replaces "Nothing queued" and says what was won', () => {
    const [a] = buildRailItems({
      ...base,
      pendingPicks: [{
        pick_slot_id: 'p', tournament_id: 'a', tournament_name: 'Alpha', picker_type: 'winner',
        picker_designated_at: '', won_game_name: 'Space Shuttle', pick_deadline: '2026-12-01T13:30:00Z',
      }],
    });
    expect(texts(a!)).toEqual(['Your turn to pick', 'You won Space Shuttle · 1 hour 30 minutes left']);
  });

  it('a guest sees only poll tournaments and the clock', () => {
    const [a, b] = buildRailItems({
      ...base,
      signedIn: false,
      queuedGames: [q('a1', 'a')],
      pollIds: new Set(['b']),
      nextRotation: new Map([['a', '2026-12-01T20:00:00Z']]),
    });
    expect(a!.chips).toEqual([]);
    expect(a!.lines.map(l => l.text)[0]).toMatch(/^Next rotation /);
    expect(texts(b!)).toEqual(['Picked by poll']);
  });
});

describe('pickTime', () => {
  const now = Date.parse('2026-12-01T12:00:00Z');
  it('says nothing without a deadline', () => {
    expect(pickTimeLeft(null, now)).toBeNull();
    expect(pickTimeLeft(undefined, now)).toBeNull();
    expect(pickTimeLeft('not a date', now)).toBeNull();
  });
  it('counts minutes, hours and days in plain words', () => {
    expect(pickTimeSpan('2026-12-01T12:38:30Z', now)).toBe('38 minutes');
    expect(pickTimeSpan('2026-12-01T12:01:00Z', now)).toBe('1 minute');
    expect(pickTimeSpan('2026-12-01T12:00:20Z', now)).toBe('less than a minute');
    expect(pickTimeSpan('2026-12-01T14:00:00Z', now)).toBe('2 hours');
    expect(pickTimeSpan('2026-12-01T23:59:00Z', now)).toBe('11 hours');
    expect(pickTimeLeft('2026-12-03T13:00:00Z', now)).toBe('2 days left');
  });
});
