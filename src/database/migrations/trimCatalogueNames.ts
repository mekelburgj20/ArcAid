import type { Database } from 'sqlite';
import { normalizeGameName, trimCatalogueName } from '../../utils/catalogueUtils.js';

/**
 * Migration 242 (C23.7): catalogue names are stored trimmed.
 *
 * VPS spells a few game names with a trailing space ("Big Trouble in Little
 * China ", VPS `njaR7FTf1J`), and the upsert stored them as given, so every
 * exact-name read (`catalogueLinkFor`, `onlyRowOfItsNameSql`, the health
 * report) missed the row. Since v2.304.2 every write trims; this fixes the
 * rows already stored.
 *
 * For each row whose name is not its trimmed form:
 *  1. room games still unlinked (`games.global_game_id IS NULL`) under that
 *     exact spaced name, when only this approved row holds it, are linked to
 *     it first: the link keeps them attached once the name changes. Their own
 *     names (and `score_history.game_name` etc.) are left alone; renaming room
 *     rows is Game Names' job. Every link is decided before any rename, so a
 *     rename cannot make a shared spaced name look like it has one holder.
 *  2. the name is trimmed and `normalized_name` recomputed.
 *
 * A trimmed name that would collide with another row on the identity index
 * (`idx_global_games_identity`) is left as it is and named in the log: under
 * ADR 0053 two rows with different source ids are different games, so this
 * never merges. Idempotent: a second run finds only those rows.
 */
export interface TrimCatalogueNamesResult {
    trimmed: number;
    linked: number;
    left: string[];
}

const NO_GAME_YET = '[Pending Pick]';

export async function trimCatalogueNames(db: Database): Promise<TrimCatalogueNamesResult> {
    const all = await db.all<Array<{ id: string; name: string; status: string | null }>>(
        `SELECT id, name, status FROM global_games WHERE name IS NOT NULL`,
    );
    const spaced = all.filter(r => typeof r.name === 'string' && r.name !== trimCatalogueName(r.name));
    const result: TrimCatalogueNamesResult = { trimmed: 0, linked: 0, left: [] };
    if (spaced.length === 0) return result;

    // 1. Links first, each decided against the names as stored now.
    for (const row of spaced) {
        if (row.status !== 'approved') continue;
        const holders = await db.get<{ n: number }>(
            `SELECT COUNT(*) AS n FROM global_games WHERE LOWER(name) = LOWER(?) AND status = 'approved'`,
            row.name,
        );
        if ((holders?.n ?? 0) !== 1) continue;
        const r = await db.run(
            `UPDATE games SET global_game_id = ?
              WHERE global_game_id IS NULL AND name <> ? AND LOWER(name) = LOWER(?)`,
            row.id, NO_GAME_YET, row.name,
        );
        result.linked += r.changes ?? 0;
    }

    // 2. Then the names.
    for (const row of spaced) {
        const name = trimCatalogueName(row.name);
        if (!name) { result.left.push(`${JSON.stringify(row.name)} (${row.id}, blank)`); continue; }
        try {
            await db.run(
                `UPDATE global_games SET name = ?, normalized_name = ? WHERE id = ?`,
                name, normalizeGameName(name), row.id,
            );
            result.trimmed++;
        } catch (err) {
            if ((err as { code?: string })?.code !== 'SQLITE_CONSTRAINT') throw err;
            result.left.push(`"${name}" (${row.id})`);
        }
    }
    return result;
}

/** The one log line migration 242 writes. */
export function describeTrimResult(r: TrimCatalogueNamesResult): string {
    return `[migration] 242: catalogue names trimmed: ${r.trimmed} trimmed, ${r.linked} room games linked, ` +
        `${r.left.length} left${r.left.length ? ` (collision: ${r.left.join(', ')})` : ''}.`;
}
