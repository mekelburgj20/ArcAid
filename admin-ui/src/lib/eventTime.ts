/**
 * Wall-clock <-> UTC conversion for Live Event round windows (v2.135.0, ADR 0017).
 *
 * ## Why this exists at all
 *
 * An admin schedules a round in THEIR tournament's timezone ("round 1 at 8pm
 * Central"), the browser renders `<input type="datetime-local">` which has no
 * timezone at all, and the API stores ISO UTC. Something has to sit between
 * those three, and `admin-ui` has no date library — so this is it. Deliberately
 * ~60 lines rather than a dependency.
 *
 * ## Why the two-pass offset
 *
 * The offset of a zone depends on the instant, and the instant is what we're
 * trying to find — that is genuinely circular at a DST boundary. So: guess the
 * offset using the wall time read as if it were UTC, apply it, then re-read the
 * offset at that corrected instant and apply it again. One correction is enough
 * for every real zone, because no zone's offset changes by more than the ~1h
 * error the first pass can carry.
 *
 * Times inside a DST "spring forward" gap (e.g. 02:30 on the US spring change,
 * which does not exist) resolve to the instant the clock jumps to. That is the
 * same thing every calendar app does and is the only sane answer available.
 */

import type { EventAggregateMethod } from './rankMethods';

/**
 * `datetime-local` shape. A LENGTH check is not enough: `Date.parse` is
 * famously lenient, and V8 turns `'not-a-date-at-al:00Z'` into a real instant
 * (2000-01-01) rather than NaN. A garbage field silently becoming a valid
 * schedule is precisely the failure this module exists to prevent, so every
 * entry point matches the shape first.
 */
const LOCAL_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

/** Parse a datetime-local string as if its wall clock were UTC. NaN when malformed. */
function parseNaive(local: string): number {
    if (!local || !LOCAL_DATETIME.test(local)) return NaN;
    return Date.parse(`${local.slice(0, 16)}:00Z`);
}

/** Milliseconds to ADD to a UTC instant to get the zone's wall-clock reading. */
function zoneOffsetMs(utcMs: number, timeZone: string): number {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone,
        hour12: false,
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(new Date(utcMs));

    const get = (type: string) => Number(parts.find(p => p.type === type)?.value ?? '0');
    // Some ICU builds render midnight as hour 24 under hour12:false.
    const hour = get('hour') % 24;
    const wallAsUtc = Date.UTC(get('year'), get('month') - 1, get('day'), hour, get('minute'), get('second'));
    return wallAsUtc - utcMs;
}

/**
 * `'2026-09-01T20:00'` in `timeZone` -> `'2026-09-02T01:00:00.000Z'`.
 *
 * @returns null when the input is not a complete datetime-local value, so a
 *   half-typed field never produces a bogus instant.
 */
export function wallTimeToUtcIso(local: string, timeZone: string): string | null {
    const naive = parseNaive(local);
    if (Number.isNaN(naive)) return null;

    let utc = naive - zoneOffsetMs(naive, timeZone);
    utc = naive - zoneOffsetMs(utc, timeZone);
    return new Date(utc).toISOString();
}

/**
 * The inverse, for hydrating the form from a saved event:
 * `'2026-09-02T01:00:00.000Z'` in `timeZone` -> `'2026-09-01T20:00'`.
 */
export function utcIsoToWallTime(iso: string | null | undefined, timeZone: string): string {
    if (!iso) return '';
    const ms = Date.parse(iso);
    if (Number.isNaN(ms)) return '';
    return new Date(ms + zoneOffsetMs(ms, timeZone)).toISOString().slice(0, 16);
}

/** Minutes between two datetime-local strings; null when either is incomplete. */
export function durationMinutes(startLocal: string, endLocal: string): number | null {
    const a = parseNaive(startLocal);
    const b = parseNaive(endLocal);
    if (Number.isNaN(a) || Number.isNaN(b)) return null;
    return Math.round((b - a) / 60000);
}

/** `startLocal` + `minutes`, as a datetime-local string. */
export function addMinutes(startLocal: string, minutes: number): string {
    const a = parseNaive(startLocal);
    if (Number.isNaN(a)) return '';
    return new Date(a + minutes * 60000).toISOString().slice(0, 16);
}

/** A21 — the most tables one round may hold, rounds in an event, and tables in all (the server's limits). */
export const MAX_TABLES_PER_ROUND = 20;
export const MAX_ROUNDS = 12;
export const MAX_EVENT_TABLES = 60;

/**
 * One round of an event: a time window and the tables played in it (A21,
 * owner 2026-12-15). Every table of a round shares the round's one window;
 * rounds run one after another. On the wire a round is one entry PER TABLE
 * (`tournamentFormPayload.ts` flattens and regroups).
 */
export interface RoundDraft {
    roundNo: number;
    /** The round's tables, in the order the host listed them. Never empty. */
    gameNames: string[];
    /**
     * v2.336.0: the catalogue game of each table, in step with `gameNames`.
     * Needed only for a name several games share; absent or null = not chosen.
     */
    gameIds?: (string | null)[];
    /** datetime-local, in the event's timezone. */
    startLocal: string;
    /**
     * datetime-local, in the event's timezone. v2.167.2: rounds are edited as
     * start + END (two labelled pickers), not start + duration — owner ruling
     * 2026-10-22 after configuring the first multi-day event ("unlabelled
     * boxes and a box at the end that is the duration"). The wire shape
     * (`scheduledStartAt` / `scheduledEndAt`) never carried a duration anyway.
     */
    endLocal: string;
}

/**
 * The SAME rules `EventService.validateRounds` enforces server-side, run
 * client-side so an admin sees the problem while typing instead of on save.
 *
 * The server remains the authority — the Discord path and the admin
 * "start now" control reach that validation without passing through this
 * function at all. This is a convenience, never a gate.
 *
 * @returns one message per offending round, keyed by round number.
 */
export function validateRoundDrafts(
    rounds: RoundDraft[],
    checkinOpensLocal: string,
): Record<number, string> {
    const errors: Record<number, string> = {};
    const sorted = [...rounds].sort((a, b) => a.roundNo - b.roundNo);

    for (const r of sorted) {
        const names = r.gameNames.map(n => n.trim());
        const seen = new Set<string>();
        const duplicate = names.find(n => {
            const key = n.toLowerCase();
            if (!key) return false;
            if (seen.has(key)) return true;
            seen.add(key);
            return false;
        });
        if (names.length === 0 || names.some(n => !n)) {
            errors[r.roundNo] = names.length > 1 ? 'Pick a game for every table.' : 'Pick a game for this round.';
        } else if (duplicate) errors[r.roundNo] = `${duplicate} is in this round twice.`;
        else if (names.length > MAX_TABLES_PER_ROUND) errors[r.roundNo] = `A round can have at most ${MAX_TABLES_PER_ROUND} tables.`;
        else if (!r.startLocal) errors[r.roundNo] = 'Set a start time.';
        else if (!r.endLocal) errors[r.roundNo] = 'Set an end time.';
        else if (!(parseNaive(r.endLocal) > parseNaive(r.startLocal))) errors[r.roundNo] = 'Must end after it starts.';
    }

    for (let i = 1; i < sorted.length; i++) {
        const prev = sorted[i - 1]!;
        const cur = sorted[i]!;
        if (errors[prev.roundNo] || errors[cur.roundNo]) continue;
        const prevEnd = parseNaive(prev.endLocal);
        const curStart = parseNaive(cur.startLocal);
        if (Number.isNaN(prevEnd) || Number.isNaN(curStart)) continue;
        if (curStart < prevEnd) {
            errors[cur.roundNo] = `Starts before round ${prev.roundNo} ends.`;
        }
    }

    const first = sorted[0];
    if (first && checkinOpensLocal && !errors[first.roundNo]) {
        const opens = parseNaive(checkinOpensLocal);
        const start = parseNaive(first.startLocal);
        if (!Number.isNaN(opens) && opens >= start) {
            errors[first.roundNo] = 'Check-in must open before round 1 starts.';
        }
    }

    const last = sorted[sorted.length - 1];
    const tables = sorted.reduce((n, r) => n + r.gameNames.length, 0);
    if (last && tables > MAX_EVENT_TABLES && !errors[last.roundNo]) {
        errors[last.roundNo] = `An event can have at most ${MAX_EVENT_TABLES} tables in all (this one has ${tables}).`;
    }

    return errors;
}

/** True when every named table in the event is the same game (blank tables are ignored). */
export function allTablesSameGame(rounds: RoundDraft[]): boolean {
    const names = new Set(rounds.flatMap(r => r.gameNames).map(n => n.trim().toLowerCase()).filter(Boolean));
    // Two games of one name are two games, once the host has said which.
    const ids = new Set(rounds.flatMap(r => r.gameIds ?? []).filter(Boolean));
    return names.size <= 1 && ids.size <= 1;
}

/**
 * The Live Event half of the tournament form's state.
 *
 * Lives here rather than beside `EventSettingsFields` for the reason
 * `tournamentFormPayload.ts` documents: Vite fast-refresh requires a component
 * file to export ONLY components, so shared constants and types belong in a
 * plain module.
 */
export interface EventFormState {
    timezone: string;
    /** datetime-local in `timezone`; empty = check-in opens as soon as the event is saved. */
    checkinOpensLocal: string;
    checkinRequired: boolean;
    /** A21 — the four Rankings methods, or one of the three raw-score methods. */
    aggregateMethod: EventAggregateMethod;
    /**
     * The method the event was saved with, when editing one (null for a new
     * event). Never sent: it keeps a saved raw-score method on offer even when
     * the tables are not all the same game.
     */
    savedAggregateMethod: EventAggregateMethod | null;
    /** Tables that count toward the total (the best N). 0 = every table. Rankings methods only. */
    bestN: number;
    /** Average Rank: the fewest tables a player must play to be ranked. 0 = every table. */
    minTables: number;
    /** Countdown: points for 1st place. */
    pointsTop: number;
    /** What breaks a tied total: 'none' shares the place (as Rankings does). */
    tieBreak: EventTieBreak;
    /** 0 = no gear-up badge. */
    minElapsedSec: number;
    endGraceSec: number;
    rounds: RoundDraft[];
    /** Editing convenience only — never sent. Keeps every round on the same tables. */
    sameTablesForAllRounds: boolean;
}

export type EventTieBreak = 'none' | 'best_finish';

/** Countdown's top value when none is set (the server's `DEFAULT_POINTS_TOP`). */
export const DEFAULT_POINTS_TOP = 100;

export const defaultEventState: EventFormState = {
    timezone: 'America/Chicago',
    checkinOpensLocal: '',
    checkinRequired: true,
    aggregateMethod: 'best_game_papa',
    savedAggregateMethod: null,
    bestN: 0,
    minTables: 0,
    pointsTop: DEFAULT_POINTS_TOP,
    tieBreak: 'none',
    minElapsedSec: 0,
    endGraceSec: 60,
    rounds: [{ roundNo: 1, gameNames: [''], startLocal: '', endLocal: '' }],
    sameTablesForAllRounds: false,
};

/** True when any round is misconfigured — the save button gates on this. */
export function hasRoundErrors(event: EventFormState): boolean {
    return Object.keys(validateRoundDrafts(event.rounds, event.checkinOpensLocal)).length > 0;
}
