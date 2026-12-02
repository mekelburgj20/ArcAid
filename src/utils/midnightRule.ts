import { normalizeGameName } from './catalogueUtils.js';

/**
 * W123 (castcade `docs/arcaid-side-changes.md` §25) — Midnight Madness.
 *
 * Some 1995 to 1997 Williams / Bally machines start a one-minute multiball when
 * the machine's clock passes midnight during a game. PinMAME takes that clock
 * from the device, so it happens at each device's own local midnight, and a
 * player can bring it on by setting the clock.
 *
 * `evaluateMidnight` is the ONE rule, for desktop and cabinet scores alike.
 * Everything in this file is pure. `MidnightService` feeds it the game a score
 * resolved to; nothing else decides.
 *
 * ALWAYS the DEVICE'S OWN start and end times, as the device sent them: never
 * moved by `clock_offset` (which only decides whose play it is on a shared
 * device), never replaced by the server's clock. A clock the player changed is
 * exactly what this must catch.
 *
 * It says what happened, not that anybody did anything wrong, and it is not
 * the Sanctioned verdict: `evaluateSanctioned` never reads any of this.
 */

/** The six titles (a players' list; no official one was found). */
export type MidnightTitle =
    | 'congo' | 'dirty_harry' | 'johnny_mnemonic' | 'junk_yard' | 'nba_fastbreak' | 'who_dunnit';

/** Title by catalogue name: `normalizeGameName`, then letters and digits only ("WHO dunnit" = "Who Dunnit (Bally 1995)"). */
const TITLE_BY_NAME: Readonly<Record<string, MidnightTitle>> = {
    congo: 'congo',
    dirtyharry: 'dirty_harry',
    johnnymnemonic: 'johnny_mnemonic',
    junkyard: 'junk_yard',
    nbafastbreak: 'nba_fastbreak',
    whodunnit: 'who_dunnit',
};

/** The ROM families, for a score whose catalogue game does not name a title: a cabinet's `rom` can be free text. */
const TITLE_BY_ROM_FAMILY: Readonly<Record<string, MidnightTitle>> = {
    congo: 'congo',
    dh: 'dirty_harry',
    jm: 'johnny_mnemonic',
    jy: 'junk_yard',
    nbaf: 'nba_fastbreak',
    wd: 'who_dunnit',
};

/**
 * The Midnight Madness title a score is of, or null (the rule does not apply).
 * `names` are the names of the catalogue game it resolved to; the ROM family
 * is tried only when none of them is one of the six.
 */
export function midnightTitleOf(names: Iterable<string | null | undefined>, rom: string | null | undefined): MidnightTitle | null {
    for (const name of names) {
        const key = normalizeGameName(name ?? '').replace(/[^a-z0-9]+/g, '');
        if (Object.hasOwn(TITLE_BY_NAME, key)) return TITLE_BY_NAME[key]!;
    }
    // A whole PinMAME id (`congo_21`), never a word that happens to start the same way.
    const family = /^([a-z]+)_[a-z0-9_]+$/.exec((rom ?? '').trim().toLowerCase())?.[1];
    return family && Object.hasOwn(TITLE_BY_ROM_FAMILY, family) ? TITLE_BY_ROM_FAMILY[family]! : null;
}

// ---------------------------------------------------------------------------
// What the device sends
// ---------------------------------------------------------------------------

/** `midnight`: what the device knows about the mode on its table. A part it does not know is ABSENT, never false. */
export type MidnightEvidence = {
    /** The operator adjustment that enables the mode. Stored and shown only: `off` does not permit a game (owner, later work). */
    setting?: 'on' | 'off';
    /** Which adjustment that is (`A.2 14 Special Mode`). */
    adjustment?: string;
    /** The machine's own counter of the mode went up during this game (true) or did not (false). Absent = not monitored. */
    ran?: boolean;
    /** The counter went up somewhere in a stretch that holds this game and possibly others. Decides nothing. */
    ran_span?: boolean;
};

/** Offsets in use on Earth run from UTC-12:00 to UTC+14:00. */
const MIN_UTC_OFFSET = -12 * 60;
const MAX_UTC_OFFSET = 14 * 60;

/** `utc_offset`: whole minutes EAST of UTC (Los Angeles in winter = -480). 0 is an offset. Malformed or impossible = null. */
export function parseUtcOffset(raw: unknown): number | null {
    const n = typeof raw === 'number' ? raw
        : typeof raw === 'string' && /^\s*[+-]?\d{1,4}\s*$/.test(raw) ? Number(raw)
        : NaN;
    if (!Number.isInteger(n) || n < MIN_UTC_OFFSET || n > MAX_UTC_OFFSET) return null;
    return n + 0; // "-0" reads as 0
}

/** `midnight` (already JSON-parsed): its known parts, each dropped on its own when malformed; null when none is left. */
export function parseMidnightEvidence(value: unknown): MidnightEvidence | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const o = value as Record<string, unknown>;
    const out: MidnightEvidence = {};
    if (o.setting === 'on' || o.setting === 'off') out.setting = o.setting;
    if (typeof o.adjustment === 'string' && o.adjustment.trim()) out.adjustment = o.adjustment.trim().slice(0, 80);
    if (typeof o.ran === 'boolean') out.ran = o.ran;
    if (typeof o.ran_span === 'boolean') out.ran_span = o.ran_span;
    return Object.keys(out).length > 0 ? out : null;
}

// ---------------------------------------------------------------------------
// The rule
// ---------------------------------------------------------------------------

/**
 * - `counted`: a midnight game. The machine counted the mode in it.
 * - `clock`: a midnight game. It was in play at the device's midnight.
 * - `cleared`: in play at the device's midnight, but the machine's counter did not move.
 * - `not_counted`: the machine's counter did not move (and the clock did not catch it, or could not be read).
 * - `outside`: the device's midnight was not inside the game.
 * - `not_checked`: cannot be checked. Never flagged, never refused.
 */
export type MidnightResult = 'counted' | 'clock' | 'cleared' | 'not_counted' | 'outside' | 'not_checked';

const RESULTS: readonly MidnightResult[] = ['counted', 'clock', 'cleared', 'not_counted', 'outside', 'not_checked'];

/** The stored column → a result; anything else (a score from before W123, another title) is null. */
export function normalizeMidnightResult(value: unknown): MidnightResult | null {
    return RESULTS.includes(value as MidnightResult) ? value as MidnightResult : null;
}

export type MidnightGameResult = 'counted' | 'clock';

/** Is this result a midnight game? */
export function isMidnightGame(result: MidnightResult | null | undefined): result is MidnightGameResult {
    return result === 'counted' || result === 'clock';
}

/**
 * W123.2 (ADR 0050) — why a tournament that keeps midnight games off its board
 * refused one, as the player and the runner read it. Facts only.
 */
export const MIDNIGHT_REFUSAL_TEXT: Readonly<Record<MidnightGameResult, string>> = {
    counted: "this tournament does not count midnight games, and the machine's own counter of Midnight Madness went up during this one",
    clock: "this tournament does not count midnight games, and this one was in play at the device's midnight",
};

const DAY = 86_400;
/** No device reported a game before 2020: an earlier time is a clock that was never set. */
const MIN_TS = Date.UTC(2020, 0, 1) / 1000;
/** From 2100 on it is not seconds (milliseconds, say). */
const MAX_TS = Date.UTC(2100, 0, 1) / 1000;

/** A reported time as whole epoch seconds, or null when it is missing or cannot be one. */
function usableTs(value: number | null | undefined): number | null {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    const ts = Math.floor(value);
    return ts >= MIN_TS && ts < MAX_TS ? ts : null;
}

/** Does a local 00:00:00 lie in [started, ended], both ends included? Null when it cannot be worked out. */
function clockCatches(started: number | null | undefined, ended: number | null | undefined, utcOffset: number | null | undefined): boolean | null {
    const from = usableTs(started);
    const to = usableTs(ended);
    if (from == null || to == null || to < from || utcOffset == null) return null;
    const shift = utcOffset * 60;
    const firstMidnight = Math.ceil((from + shift) / DAY) * DAY;
    return firstMidnight <= to + shift;
}

/**
 * W123's rule for one game (owner rulings 2026-11-22, -24 and -25). Null when
 * the game is not one of the six titles: the rule does not apply to it.
 *
 * 1. `ran` true is a midnight game, whatever the clock says.
 * 2. Otherwise the clock decides, and `ran` false clears a game it caught.
 *    Except on Junk Yard, where `ran` false clears nothing.
 * 3. `ran_span` and `setting` decide nothing.
 */
export function evaluateMidnight(game: {
    title: MidnightTitle | null;
    /** Epoch seconds on the DEVICE'S own clock, exactly as it sent them. */
    startedTs: number | null | undefined;
    endedTs: number | null | undefined;
    utcOffset: number | null | undefined;
    midnight: MidnightEvidence | null | undefined;
}): MidnightResult | null {
    if (!game.title) return null;
    const ran = game.midnight?.ran;
    if (ran === true) return 'counted';
    const caught = clockCatches(game.startedTs, game.endedTs, game.utcOffset);
    if (ran === false && game.title !== 'junk_yard') return caught === true ? 'cleared' : 'not_counted';
    if (caught == null) return 'not_checked';
    return caught ? 'clock' : 'outside';
}
