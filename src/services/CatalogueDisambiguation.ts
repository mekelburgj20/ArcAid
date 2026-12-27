import { getDatabase } from '../database/database.js';

/**
 * A51.2 (v2.307.0, ADR 0053): the words that tell two catalogue games of one
 * name apart in a pick list. "Big Trouble in Little China" is three VPS games,
 * so each choice reads "Original 2022, Balutito and team": maker and year,
 * then the first author of the game's first VPS table ("and team" when that
 * table lists more than one).
 *
 * A label, never an identity: the pick carries the catalogue id.
 */
export interface DisambiguationFacts {
    manufacturer?: string | null;
    year?: number | string | null;
    authors?: string[];
}

/** Pure. Empty string when there is nothing to say. */
export function formatDisambiguation(facts: DisambiguationFacts): string {
    const makerYear = [facts.manufacturer?.trim() || null, facts.year != null && facts.year !== '' ? String(facts.year) : null]
        .filter(Boolean).join(' ');
    const authors = (facts.authors ?? []).map(a => String(a).trim()).filter(Boolean);
    const by = authors.length === 0 ? '' : authors.length === 1 ? authors[0]! : `${authors[0]} and team`;
    return [makerYear, by].filter(Boolean).join(', ');
}

function parseAuthors(raw: string | null | undefined): string[] {
    if (!raw) return [];
    try {
        const v = JSON.parse(raw);
        return Array.isArray(v) ? v.filter(a => typeof a === 'string') : [];
    } catch {
        return [];
    }
}

/** One of the catalogue games that share a name, for a person to choose from. */
export interface SharedNameChoice { id: string; label: string }

/**
 * v2.336.0: the games behind each name that MORE than one approved row holds
 * (key: the name trimmed and lowercased), oldest first. A name with one row,
 * or none, is absent.
 */
export async function sharedNameChoices(names: string[]): Promise<Map<string, SharedNameChoice[]>> {
    const out = new Map<string, SharedNameChoice[]>();
    const keys = [...new Set(names.map(n => n.trim().toLowerCase()).filter(Boolean))];
    if (keys.length === 0) return out;
    const db = await getDatabase();
    const rows = await db.all<Array<{ id: string; name: string }>>(
        `SELECT id, name FROM global_games
          WHERE status = 'approved' AND LOWER(name) IN (${keys.map(() => '?').join(',')})
          ORDER BY COALESCE(year, 9999), id`,
        ...keys,
    );
    const labels = await disambiguationsFor(rows);
    for (const row of rows) {
        const label = labels.get(row.id);
        if (!label) continue; // the only row of its name
        const key = row.name.trim().toLowerCase();
        out.set(key, [...(out.get(key) ?? []), { id: row.id, label }]);
    }
    return out;
}

/**
 * Labels for the rows of a pick list whose name another row in the SAME list
 * shares (case-insensitive, trimmed). Rows with a unique name get nothing.
 * One query for the facts of the tied rows only. When two tied rows would
 * read the same, the catalogue id's first characters are added so the
 * choices still differ.
 */
export async function disambiguationsFor(rows: Array<{ id: string; name: string }>): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const byName = new Map<string, string[]>();
    for (const r of rows) {
        const key = r.name.trim().toLowerCase();
        const ids = byName.get(key) ?? [];
        if (!ids.includes(r.id)) ids.push(r.id);
        byName.set(key, ids);
    }
    const tied = [...byName.values()].filter(ids => ids.length > 1).flat();
    if (tied.length === 0) return out;

    const db = await getDatabase();
    const facts = await db.all<Array<{ id: string; manufacturer: string | null; year: number | null; table_authors: string | null; first_table_authors: string | null }>>(
        `SELECT gg.id, gg.manufacturer, gg.year, gg.table_authors,
                (SELECT t.authors FROM global_game_tables t
                  WHERE t.global_game_id = gg.id AND t.authors IS NOT NULL AND t.authors != '[]'
                  ORDER BY t.rowid LIMIT 1) AS first_table_authors
           FROM global_games gg
          WHERE gg.id IN (${tied.map(() => '?').join(',')})`,
        ...tied,
    );
    const byId = new Map(facts.map(f => [f.id, f]));

    for (const ids of byName.values()) {
        if (ids.length < 2) continue;
        const labels = ids.map(id => {
            const f = byId.get(id);
            const tableAuthors = parseAuthors(f?.first_table_authors);
            return formatDisambiguation({
                manufacturer: f?.manufacturer ?? null,
                year: f?.year ?? null,
                authors: tableAuthors.length > 0 ? tableAuthors : parseAuthors(f?.table_authors),
            });
        });
        ids.forEach((id, i) => {
            const label = labels[i]!;
            const clash = !label || labels.filter(l => l === label).length > 1;
            out.set(id, clash ? [label, id.slice(0, 8)].filter(Boolean).join(', ') : label);
        });
    }
    return out;
}
