/**
 * Matching a title a person types against a list of game titles (C20.2.1, the
 * Add a game search). Spelling that says nothing about WHICH game it is does
 * not count: case, accents, punctuation, spaces, a leading "The", "&" for
 * "and", and a sequel's Roman numeral ("Street Fighter 2" finds "Street
 * Fighter II"). Looser than `normalizeGameName`, which decides whether two
 * catalogue rows are one game; this one only decides what a search shows.
 */

const ROMAN: Record<string, string> = { ii: '2', iii: '3', iv: '4', vi: '6', vii: '7', viii: '8', ix: '9' };
const TO_ROMAN: Record<string, string> = Object.fromEntries(Object.entries(ROMAN).map(([r, n]) => [n, r]));
const ARTICLE = new Set(['the', 'a', 'an']);

export function titleTokens(title: string): string[] {
    const tokens = (title ?? '')
        .normalize('NFKD').replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/&/g, ' and ')
        .replace(/['’]/g, '')
        .split(/[^\p{L}\p{N}]+/u)
        .filter(Boolean)
        .map((t, i) => (i > 0 && ROMAN[t]) || t);
    return tokens.length > 1 && ARTICLE.has(tokens[0]!) ? tokens.slice(1) : tokens;
}

/** The title as one run of letters and digits: "Pac-Man", "Pac Man" and "Pacman" agree. */
export function titleKey(title: string): string {
    return titleTokens(title).join('');
}

export const NO_TITLE_MATCH = 4;

/**
 * 0 the same title, 1 starts with the query, 2 holds every word of it,
 * 3 contains it inside a word, 4 no match. The tiers of `searchRank.ts`, over
 * the looser spelling above.
 */
export function rankTitle(title: string[], query: string[]): number {
    if (query.length === 0 || title.length === 0) return NO_TITLE_MATCH;
    const t = title.join('');
    const q = query.join('');
    if (t === q) return 0;
    if (t.startsWith(q)) {
        let length = 0;
        for (const token of title) {
            length += token.length;
            if (length === q.length) return 1;
            if (length > q.length) break;
        }
    }
    if (query.every(w => title.some(x => x === w))) return 2;
    if (q.length >= 3 && t.includes(q)) return 3;
    if (query.every(w => w.length >= 2 && title.some(x => x.startsWith(w)))) return 3;
    return NO_TITLE_MATCH;
}

/**
 * SQL condition: `column` contains the query, spaces and punctuation aside, as
 * typed or with a sequel's number the other way round ("2" / "II"). A wide net
 * for `rankTitle` to sort out. Binds the three values of `titleLikes`.
 */
export function titleContainsSql(column: string): string {
    const squashed = ["'-'", "' '", "'.'", "''''", "':'", "','", "'!'"]
        .reduce((sql, ch) => `REPLACE(${sql}, ${ch}, '')`, `LOWER(${column})`);
    const like = `${squashed} LIKE ? ESCAPE '\\'`;
    return `(${like} OR ${like} OR ${like})`;
}

export function titleLikes(query: string): [string, string, string] {
    const like = (s: string) => `%${s.replace(/[\\%_]/g, c => `\\${c}`)}%`;
    const tokens = titleTokens(query);
    const roman = tokens.map((t, i) => (i > 0 && TO_ROMAN[t]) || t);
    return [like(query.toLowerCase().replace(/[-\s.':,!]/g, '')), like(tokens.join('')), like(roman.join(''))];
}
