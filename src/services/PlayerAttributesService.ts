import type { Database } from 'sqlite';
import { getDatabase } from '../database/database.js';
import { boardGroupSlice, boardGroupsOf, isBirthDecade, isCountry, isStateOf, type BoardGroup, type BoardGroupSlice } from '../utils/boardGroups.js';
import { BANNED_IDS_SQL } from '../utils/globalBans.js';
import { IdentityLinkService } from './IdentityLinkService.js';

/**
 * The Standings profile (B32.5, ADR 0044 decision 6): a player's country, state
 * and birth decade, and who may be found by them.
 *
 * Personal data. Nothing here is logged, written to the activity log or put in an
 * error, and nobody but the player is ever sent a field. Everyone else learns only
 * what a board says by having the player on it, and only while the player's own
 * switch for that field is on.
 */

/** A value, once set, is kept at least this long. */
export const CHANGE_LIMIT_DAYS = 30;
const CHANGE_LIMIT_MS = CHANGE_LIMIT_DAYS * 24 * 60 * 60 * 1000;

interface AttributesRow {
    country: string | null;
    /** A whole ISO 3166-2 code, `US-AL`. */
    state: string | null;
    birth_decade: number | null;
    show_country: number;
    show_state: number;
    show_decade: number;
    /** When the stored value was last SET (never cleared): what the limit counts from. */
    country_changed_at: string | null;
    /** Null = no state was set since this country was. */
    state_changed_at: string | null;
    decade_changed_at: string | null;
}

const EMPTY: AttributesRow = {
    country: null, state: null, birth_decade: null, show_country: 0, show_state: 0, show_decade: 0,
    country_changed_at: null, state_changed_at: null, decade_changed_at: null,
};
const COLUMNS = Object.keys(EMPTY) as Array<keyof AttributesRow>;

/** What the player, and only the player, reads back. */
export interface StandingsProfile {
    country: string | null;
    state: string | null;
    birth_decade: number | null;
    show_country: boolean;
    show_state: boolean;
    show_decade: boolean;
    /** When a new value can next be saved; null = now. Clearing and the switches are never held back. */
    country_change_at: string | null;
    state_change_at: string | null;
    decade_change_at: string | null;
    /** The boards these facts belong to, as `?slice=` values. */
    boards: BoardGroupSlice[];
}

export interface StandingsProfilePatch {
    country?: string | null | undefined;
    state?: string | null | undefined;
    birth_decade?: number | null | undefined;
    show_country?: boolean | undefined;
    show_state?: boolean | undefined;
    show_decade?: boolean | undefined;
}

export class StandingsProfileError extends Error {
    /** `changeAt`: when a new value can be saved. The message never holds a value. */
    constructor(readonly code: 'INVALID' | 'CHANGE_TOO_SOON', message: string, readonly changeAt?: string) {
        super(message);
        this.name = 'StandingsProfileError';
    }
}

const freeAt = (now: Date, ...stamps: Array<string | null>): string | null => {
    const last = Math.max(...stamps.map(s => (s ? Date.parse(s) : 0)));
    const at = last + CHANGE_LIMIT_MS;
    return last > 0 && at > now.getTime() ? new Date(at).toISOString() : null;
};

/**
 * When each value can next be set. Country and state are one choice with one
 * clock, except that the first state for a country may be added at any time. The
 * clock outlives a cleared value, so clear-and-set-again is no way round it.
 */
function changeTimes(row: AttributesRow, now: Date): { country: string | null; state: string | null; decade: string | null } {
    const place = freeAt(now, row.country_changed_at, row.state_changed_at);
    return {
        country: place,
        state: row.country && !row.state_changed_at ? null : place,
        decade: freeAt(now, row.decade_changed_at),
    };
}

function view(row: AttributesRow, now: Date): StandingsProfile {
    const times = changeTimes(row, now);
    return {
        country: row.country,
        state: row.state,
        birth_decade: row.birth_decade,
        show_country: row.show_country === 1,
        show_state: row.show_state === 1,
        show_decade: row.show_decade === 1,
        country_change_at: times.country,
        state_change_at: times.state,
        decade_change_at: times.decade,
        boards: boardGroupsOf(row, now).map(boardGroupSlice),
    };
}

/** The row after `patch`, or a `StandingsProfileError`. */
function applied(row: AttributesRow, patch: StandingsProfilePatch, now: Date): AttributesRow {
    const next = { ...row };
    const times = changeTimes(row, now);
    const stamp = now.toISOString();
    const tooSoon = (what: string, at: string) =>
        new StandingsProfileError('CHANGE_TOO_SOON', `${what} can change once every ${CHANGE_LIMIT_DAYS} days.`, at);

    if (patch.country !== undefined && patch.country !== row.country) {
        if (patch.country !== null) {
            if (!isCountry(patch.country)) throw new StandingsProfileError('INVALID', 'That is not a country on the list.');
            if (times.country) throw tooSoon('Your country and state', times.country);
            next.country_changed_at = stamp;
            next.state_changed_at = null; // the new country's first state is free
        }
        next.country = patch.country;
        next.state = null; // the old one belongs to the old country
    }
    if (patch.state !== undefined && patch.state !== next.state) {
        if (patch.state !== null) {
            if (!isStateOf(next.country, patch.state)) throw new StandingsProfileError('INVALID', 'That is not a state or province of your country on the list.');
            const at = next.country_changed_at === stamp ? null : times.state;
            if (at) throw tooSoon('Your country and state', at);
            next.state_changed_at = stamp;
        }
        next.state = patch.state;
    }
    if (patch.birth_decade !== undefined && patch.birth_decade !== row.birth_decade) {
        if (patch.birth_decade !== null) {
            if (!isBirthDecade(patch.birth_decade, now)) throw new StandingsProfileError('INVALID', 'Send a birth decade, never a year.');
            if (times.decade) throw tooSoon('Your birth decade', times.decade);
            next.decade_changed_at = stamp;
        }
        next.birth_decade = patch.birth_decade;
    }

    // A field with nothing in it shows nowhere, and setting one again later starts unshown.
    const shown = (asked: boolean | undefined, was: number, value: unknown) => (value !== null && (asked ?? was === 1) ? 1 : 0);
    next.show_country = shown(patch.show_country, row.show_country, next.country);
    next.show_state = shown(patch.show_state, row.show_state, next.state);
    next.show_decade = shown(patch.show_decade, row.show_decade, next.birth_decade);
    return next;
}

export class PlayerAttributesService {
    static async get(userId: string, now: Date = new Date()): Promise<StandingsProfile> {
        const db = await getDatabase();
        return view(await PlayerAttributesService.row(db, await IdentityLinkService.resolveCanonical(userId)) ?? EMPTY, now);
    }

    /**
     * Change what `patch` names and nothing else. Writes only the columns that
     * moved, and only over the row it read: a save racing a switch being turned
     * off must not write the switch back on.
     */
    static async update(userId: string, patch: StandingsProfilePatch, now: Date = new Date()): Promise<StandingsProfile> {
        const db = await getDatabase();
        const id = await IdentityLinkService.resolveCanonical(userId);
        for (let attempt = 0; attempt < 5; attempt++) {
            const stored = await PlayerAttributesService.row(db, id);
            const row = stored ?? EMPTY;
            const next = applied(row, patch, now);
            const moved = COLUMNS.filter(c => next[c] !== row[c]);
            if (moved.length === 0) return view(row, now);
            if (!stored) await db.run('INSERT OR IGNORE INTO player_attributes (user_id) VALUES (?)', id);
            const result = await db.run(
                `UPDATE player_attributes SET ${moved.map(c => `${c} = ?`).join(', ')}
                  WHERE user_id = ? AND ${COLUMNS.map(c => `${c} IS ?`).join(' AND ')}`,
                ...moved.map(c => next[c]), id, ...COLUMNS.map(c => row[c]),
            );
            if ((result.changes ?? 0) > 0) return view(next, now);
        }
        throw new Error('player_attributes: the row kept changing');
    }

    /**
     * The players of one board, as every id a score row of theirs may carry: those
     * whose switch for THAT field is on. Read on every request and never cached, so
     * a switch turned off takes its player off the next read.
     */
    static async playersIn(group: BoardGroup): Promise<string[]> {
        const db = await getDatabase();
        const [where, value] = group.kind === 'country' ? ['show_country = 1 AND country = ?', group.country]
            : group.kind === 'state' ? ['show_state = 1 AND state = ?', group.state]
            : [`show_decade = 1 AND birth_decade ${group.open ? '>=' : '='} ?`, group.decade];
        const rows = await db.all<Array<{ user_id: string }>>(`SELECT user_id FROM player_attributes WHERE ${where}`, value);
        return IdentityLinkService.expandCandidatesMany(rows.map(r => r.user_id));
    }

    /** Every board with at least one player on it, as `?slice=` values. */
    static async boardsInUse(now: Date = new Date()): Promise<BoardGroupSlice[]> {
        const db = await getDatabase();
        const rows = await db.all<Array<Pick<AttributesRow, 'country' | 'state' | 'birth_decade'>>>(
            `WITH shown AS (SELECT * FROM player_attributes WHERE user_id NOT IN (${BANNED_IDS_SQL}))
             SELECT DISTINCT country, NULL AS state, NULL AS birth_decade FROM shown WHERE show_country = 1 AND country IS NOT NULL
             UNION SELECT DISTINCT country, state, NULL FROM shown WHERE show_state = 1 AND state IS NOT NULL
             UNION SELECT DISTINCT NULL, NULL, birth_decade FROM shown WHERE show_decade = 1 AND birth_decade IS NOT NULL`,
        );
        // A state's row names its country too, whose own board may have nobody on it: take the row's last fact.
        return [...new Set(rows.map(r => boardGroupSlice(boardGroupsOf(r, now).at(-1)!)))];
    }

    /**
     * A Google login became part of `canonicalId` (`IdentityLinkService.createLink`,
     * inside its transaction). Stricter wins (plan 6.1):
     * - a value only one of them set is kept, and when both did, the canonical
     *   account's wins; a state stays only with its own country;
     * - a switch stays on only if BOTH had it on. An account with no profile had
     *   them all off, so a Google-only player's boards start off again under the
     *   name they now have;
     * - the later of the two clocks counts.
     * With no Google row there is nothing to merge, which is also every re-link.
     */
    static async mergeOnLink(db: Database, providerId: string, canonicalId: string): Promise<void> {
        const from = await PlayerAttributesService.row(db, providerId);
        if (!from) return;
        const into = await PlayerAttributesService.row(db, canonicalId) ?? EMPTY;
        const later = (a: string | null, b: string | null) => (a && b ? (a > b ? a : b) : a ?? b);
        const both = (key: 'show_country' | 'show_state' | 'show_decade', value: unknown) =>
            (value !== null && from[key] === 1 && into[key] === 1 ? 1 : 0);

        const country = into.country ?? from.country;
        const state = into.state ?? (from.country === country ? from.state : null);
        const birth_decade = into.birth_decade ?? from.birth_decade;
        const merged: AttributesRow = {
            country, state, birth_decade,
            show_country: both('show_country', country),
            show_state: both('show_state', state),
            show_decade: both('show_decade', birth_decade),
            country_changed_at: later(into.country_changed_at, from.country_changed_at),
            state_changed_at: later(into.state_changed_at, from.state_changed_at),
            decade_changed_at: later(into.decade_changed_at, from.decade_changed_at),
        };
        await db.run('DELETE FROM player_attributes WHERE user_id = ?', providerId);
        await db.run(
            `INSERT OR REPLACE INTO player_attributes (user_id, ${COLUMNS.join(', ')}) VALUES (?, ${COLUMNS.map(() => '?').join(', ')})`,
            canonicalId, ...COLUMNS.map(c => merged[c]),
        );
    }

    private static async row(db: Database, userId: string): Promise<AttributesRow | undefined> {
        return db.get<AttributesRow>(`SELECT ${COLUMNS.join(', ')} FROM player_attributes WHERE user_id = ?`, userId);
    }
}
