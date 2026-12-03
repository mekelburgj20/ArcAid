import type { Database } from 'sqlite';
import { inferImportedFrom, type SourceEvidence } from '../../utils/catalogueSource.js';

/**
 * Migration 237 (C23.2, ADR 0053 decision 4): every catalogue row records its
 * source. Fills `imported_from` on each row that has none, through
 * `inferImportedFrom` (the row's own evidence, strongest first). Every status
 * (a pending proposal needs one too). Nothing else on the row changes.
 *
 * Idempotent: a second run finds no row without a source. Returns how many
 * rows got each source, by the evidence that decided it.
 */
export async function backfillCatalogueSources(db: Database): Promise<Record<string, number>> {
    const rows = await db.all<Array<SourceEvidence & { id: string }>>(
        `SELECT id, field_sources, vps_id, opdb_id, atgames_id, igdb_id, ra_id,
                external_url, image_url, table_download_urls
           FROM global_games
          WHERE imported_from IS NULL OR TRIM(imported_from) = ''`,
    );
    const tally: Record<string, number> = {};
    for (const row of rows) {
        const { source, reason } = inferImportedFrom(row);
        await db.run(`UPDATE global_games SET imported_from = ? WHERE id = ?`, source, row.id);
        const key = `${source} (${reason})`;
        tally[key] = (tally[key] ?? 0) + 1;
    }
    return tally;
}
