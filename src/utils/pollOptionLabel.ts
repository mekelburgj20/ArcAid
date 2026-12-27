/**
 * The text a player reads for one pick-poll option (A50, v2.294.0).
 *
 * The catalogue name alone can be ambiguous ("NASCAR" is the Stern 2005 table,
 * but the catalogue also holds three JP's NASCAR tables), so the option shows
 * the catalogue's maker and year after it: "NASCAR (Stern 2005)". A name that
 * already carries a year ("Aerosmith (Pro) (Stern, 2017)") is left alone.
 *
 * Display only: the candidate's `game_name` is still what gets queued.
 *
 * Discord caps an answer at 55 characters, so when the full label is too
 * long the maker is dropped ("Name (2015)"), and when even that is too long
 * the bare name is used (Discord's own cut applies to it as before).
 */
export const POLL_OPTION_MAX = 55;

const HAS_YEAR = /\b(19|20)\d{2}\b/;

export function pollOptionLabel(
    name: string,
    manufacturer: string | null | undefined,
    year: number | string | null | undefined,
    max: number = POLL_OPTION_MAX,
): string {
    const base = name.trim();
    if (HAS_YEAR.test(base)) return base;
    const maker = (manufacturer ?? '').trim();
    const yr = year == null ? '' : String(year).trim();
    const detail = [maker, yr].filter(Boolean).join(' ');
    if (!detail) return base;
    const full = `${base} (${detail})`;
    if (full.length <= max) return full;
    if (yr) {
        const short = `${base} (${yr})`;
        if (short.length <= max) return short;
    }
    return base;
}

/**
 * C23.4.7: the option for a game whose name another option in the same poll
 * shares: "Star Trek (Bally 1979, Bord)". The facts give way first, never the
 * name, unless the name alone fills the limit.
 */
export function sharedPollOptionLabel(name: string, facts: string, max: number = POLL_OPTION_MAX): string {
    const base = name.trim();
    const full = `${base} (${facts})`;
    if (full.length <= max) return full;
    // Two long facts may start alike and differ at the end, so the end is kept.
    const room = max - base.length - 3;
    return room >= 4 ? `${base} (${facts.slice(-room).trim()})` : `${base.slice(0, max - 11)} (${facts.slice(-8).trim()})`;
}
