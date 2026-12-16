import type { EventRoundRow, Tournament } from './tournamentFormPayload';

/**
 * How a Live Event reads in the admin list (v2.135.0, ADR 0017).
 *
 * The state is derived from the SCHEDULE, not from the rounds' statuses — the
 * same rule `EventService.deriveState` uses server-side. The per-minute tick
 * can be up to 60 seconds behind the clock, and an admin watching the page
 * during an event should see "live" the moment the round is due, not a minute
 * later when the row finally flips.
 */

/**
 * A21 — `t.rounds` is one row per TABLE; the tables of a round share its
 * number and window. These read it as rounds.
 */
export interface EventRoundGroup {
  roundNo: number;
  /** The round's tables, in the server's order. */
  tables: EventRoundRow[];
  /** ACTIVE when any table is live, SCHEDULED when none has started, else the first table's state. */
  status: string;
  scheduled_start_at: string;
  scheduled_end_at: string;
}

export function groupEventRounds(rows: EventRoundRow[] | undefined): EventRoundGroup[] {
  const byRound = new Map<number, EventRoundRow[]>();
  for (const r of rows ?? []) {
    const list = byRound.get(r.round_no);
    if (list) list.push(r);
    else byRound.set(r.round_no, [r]);
  }
  return [...byRound.entries()]
    .sort(([a], [b]) => a - b)
    .map(([roundNo, tables]) => {
      const first = tables[0]!;
      const status = tables.some(t => t.status === 'ACTIVE') ? 'ACTIVE'
        : tables.every(t => t.status === 'SCHEDULED') ? 'SCHEDULED'
          : (tables.find(t => t.status !== 'SCHEDULED') ?? first).status;
      return { roundNo, tables, status, scheduled_start_at: first.scheduled_start_at, scheduled_end_at: first.scheduled_end_at };
    });
}

/** How many ROUNDS an event has (not tables). */
export function eventRoundCount(t: Pick<Tournament, 'rounds'>): number {
  return new Set((t.rounds ?? []).map(r => r.round_no)).size;
}

/** "3R", or "1R · 2T" when a round holds more than one table. */
export function eventShapeLabel(t: Pick<Tournament, 'rounds'>): string {
  const rounds = eventRoundCount(t);
  const tables = t.rounds?.length ?? 0;
  return tables > rounds ? `${rounds}R · ${tables}T` : `${rounds}R`;
}

/** The names of one round's tables, joined for a line of text. */
export function roundTableNames(t: Pick<Tournament, 'rounds'>, roundNo: number): string {
  return (t.rounds ?? []).filter(r => r.round_no === roundNo).map(r => r.name).join(', ');
}

export type EventState = 'upcoming' | 'checkin' | 'live' | 'between_rounds' | 'finished' | 'cancelled';

export function deriveEventState(t: Tournament, now: number = Date.now()): EventState | null {
  if (t.format !== 'event') return null;
  if (t.event_finished_at) return 'finished';
  if (t.is_active === 0) return 'cancelled';

  const rounds = [...(t.rounds ?? [])].sort((a, b) => a.round_no - b.round_no);
  if (rounds.length === 0) return 'upcoming';

  if (t.checkin_opens_at && now < Date.parse(t.checkin_opens_at)) return 'upcoming';
  if (now < Date.parse(rounds[0]!.scheduled_start_at)) return 'checkin';

  for (const r of rounds) {
    if (now >= Date.parse(r.scheduled_start_at) && now < Date.parse(r.scheduled_end_at)) return 'live';
  }
  if (now >= Date.parse(rounds[rounds.length - 1]!.scheduled_end_at)) return 'finished';
  return 'between_rounds';
}

/** The round happening now, or the next one due. Null once everything is over. */
export function currentOrNextRound(t: Tournament, now: number = Date.now()): EventRoundRow | null {
  const rounds = [...(t.rounds ?? [])].sort((a, b) => a.round_no - b.round_no);
  return rounds.find(r => now < Date.parse(r.scheduled_end_at)) ?? null;
}

export function eventStateLabel(state: EventState, t?: Tournament, now: number = Date.now()): {
  text: string;
  tone: 'live' | 'soon' | 'done' | 'idle';
} {
  switch (state) {
    case 'live': {
      const round = t ? currentOrNextRound(t, now) : null;
      const total = t ? eventRoundCount(t) : 0;
      return {
        text: round && total > 1 ? `Live · R${round.round_no}/${total}` : 'Live',
        tone: 'live',
      };
    }
    case 'checkin': return { text: 'Check-in open', tone: 'soon' };
    case 'between_rounds': {
      const round = t ? currentOrNextRound(t, now) : null;
      return { text: round ? `Between rounds · R${round.round_no} next` : 'Between rounds', tone: 'soon' };
    }
    case 'upcoming': return { text: 'Upcoming', tone: 'idle' };
    case 'finished': return { text: 'Finished', tone: 'done' };
    case 'cancelled': return { text: 'Cancelled', tone: 'done' };
  }
}

export function roundStatusLabel(status: string): string {
  switch (status) {
    case 'SCHEDULED': return 'Scheduled';
    case 'ACTIVE': return 'Live';
    case 'COMPLETED': return 'Finished';
    default: return status;
  }
}

/**
 * "in 12m" / "3h 5m" — a coarse relative time for the admin list. Deliberately
 * not a live countdown: the list is a management view, and the event page is
 * where a second-by-second clock belongs.
 */
export function formatRelative(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return '—';
  const diff = ms - now;
  const past = diff < 0;
  const mins = Math.round(Math.abs(diff) / 60000);
  if (mins < 1) return past ? 'just now' : 'now';
  const hours = Math.floor(mins / 60);
  const rest = mins % 60;
  const body = mins < 60 ? `${mins}m` : rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
  return past ? `${body} ago` : `in ${body}`;
}
