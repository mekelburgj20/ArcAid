/**
 * Country, state and birth-decade boards (B32.5, ADR 0044 decision 6): BACKEND copy.
 * Same text below the marker as `admin-ui/src/lib/boardGroups.ts`, held together by
 * `src/__tests__/board-groups-parity.test.ts`. Change both.
 */
import { COUNTRIES, SUBDIVISIONS } from './places.js';

// ─── MIRRORED REGION BEGINS ────────────────────────────────────────────────

/**
 * A board of the players from one country, from one state, or born in one
 * decade. Written into `?slice=` as `country-US`, `state-US-AL`, `born-1970`.
 */
export type BoardGroup =
    | { kind: 'country'; country: string }
    | { kind: 'state'; country: string; state: string }
    /** `open`: this decade and every later one, the youngest group. */
    | { kind: 'born'; decade: number; open: boolean };
export type BoardGroupSlice = `country-${string}` | `state-${string}` | `born-${number}`;

const OLDEST_DECADE = 1900;

/**
 * The first decade of the youngest group ("Born 2000 or later"), from the
 * current year (UTC), so the groups move on with no change to any stored row.
 *
 * It is the newest decade whose first five birth years are all 18 or over. Two
 * things follow, and both are the point (ADR 0044 decision 6):
 * - every decade that could hold somebody under 18 is inside the youngest group,
 *   and a decade with a board of its own holds adults only;
 * - the youngest group itself always has five birth years of adults in it. Cutting
 *   at the first decade with a possible minor instead would, in 2028, leave a
 *   "Born 2010 or later" board with nobody over 18 on it: a minors' board.
 */
export function youngestGroupDecade(now: Date = new Date()): number {
    return Math.floor((now.getUTCFullYear() - 23) / 10) * 10;
}

/** The group a decade is shown as. The exact decade of a young player never leaves this function. */
function bornGroup(decade: number, now: Date): BoardGroup {
    const open = youngestGroupDecade(now);
    return decade >= open ? { kind: 'born', decade: open, open: true } : { kind: 'born', decade, open: false };
}

/** The decades a player may choose, newest first. */
export function birthDecades(now: Date = new Date()): number[] {
    const out: number[] = [];
    for (let d = Math.floor(now.getUTCFullYear() / 10) * 10; d >= OLDEST_DECADE; d -= 10) out.push(d);
    return out;
}

export function isBirthDecade(value: unknown, now: Date = new Date()): value is number {
    return typeof value === 'number' && birthDecades(now).includes(value);
}

/** The decade of a typed year, or null when it is no year a player can be born in. Runs in the browser only. */
export function decadeOfYear(year: number, now: Date = new Date()): number | null {
    if (!Number.isInteger(year) || year < OLDEST_DECADE || year > now.getUTCFullYear()) return null;
    return Math.floor(year / 10) * 10;
}

const has = (record: object, key: string) => Object.prototype.hasOwnProperty.call(record, key);

export function isCountry(value: unknown): value is string {
    return typeof value === 'string' && has(COUNTRIES, value);
}

/** Whether `state` (a whole ISO 3166-2 code, `US-AL`) is one of `country`'s. */
export function isStateOf(country: unknown, state: unknown): state is string {
    return isCountry(country) && typeof state === 'string' && has(SUBDIVISIONS, country)
        && state.startsWith(`${country}-`) && has(SUBDIVISIONS[country]!, state.slice(country.length + 1));
}

/** `?slice=` as a group, or null when it names none. A decade too young for a board of its own reads as the youngest group. */
export function readBoardGroup(raw: unknown, now: Date = new Date()): BoardGroup | null {
    if (typeof raw !== 'string') return null;
    const country = /^country-([A-Z]{2})$/.exec(raw)?.[1];
    if (country) return isCountry(country) ? { kind: 'country', country } : null;
    const state = /^state-([A-Z]{2}-[A-Z0-9]{1,3})$/.exec(raw)?.[1];
    if (state) {
        const of = state.slice(0, 2);
        return isStateOf(of, state) ? { kind: 'state', country: of, state } : null;
    }
    const decade = Number(/^born-(\d{3}0)$/.exec(raw)?.[1] ?? NaN);
    return decade >= OLDEST_DECADE ? bornGroup(decade, now) : null;
}

export function boardGroupSlice(group: BoardGroup): BoardGroupSlice {
    if (group.kind === 'country') return `country-${group.country}`;
    if (group.kind === 'state') return `state-${group.state}`;
    return `born-${group.decade}`;
}

/** The boards a player's own facts put them in front of: country, state, decade, the ones they have set. */
export function boardGroupsOf(
    facts: { country: string | null; state: string | null; birth_decade: number | null }, now: Date = new Date(),
): BoardGroup[] {
    const groups: BoardGroup[] = [];
    if (facts.country) groups.push({ kind: 'country', country: facts.country });
    if (facts.country && facts.state) groups.push({ kind: 'state', country: facts.country, state: facts.state });
    if (facts.birth_decade !== null) groups.push(bornGroup(facts.birth_decade, now));
    return groups;
}

/** Names two places share ("Georgia", "Limburg"): a state by one of these says its country too. */
const SHARED_NAMES = (() => {
    const seen = new Set<string>();
    const shared = new Set<string>();
    for (const name of [...Object.values(COUNTRIES), ...Object.values(SUBDIVISIONS).flatMap(s => Object.values(s))]) {
        (seen.has(name) ? shared : seen).add(name);
    }
    return shared;
})();

export function stateName(country: string, state: string): string {
    const name = SUBDIVISIONS[country]?.[state.slice(country.length + 1)] ?? state;
    return SHARED_NAMES.has(name) ? `${name} (${COUNTRIES[country]})` : name;
}

/** "United States", "Alabama", "Born in the 1970s", "Born 2000 or later". */
export function boardGroupLabel(group: BoardGroup): string {
    if (group.kind === 'country') return COUNTRIES[group.country]!;
    if (group.kind === 'state') return stateName(group.country, group.state);
    return group.open ? `Born ${group.decade} or later` : `Born in the ${group.decade}s`;
}
