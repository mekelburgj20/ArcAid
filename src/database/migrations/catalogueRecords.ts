import type { Database } from 'sqlite';
import { CatalogueRecordService, RECORD_ID_COLUMNS } from '../../services/CatalogueRecordService.js';
import { isReadmeEraWizardRow, wizardFolderSlugs } from '../../utils/wizardLegacy.js';

/**
 * Migration 238 (C23.3.2, ADR 0053 decision 2): fills the crosswalk from what
 * the catalogue already knows.
 *
 * 1. Every id a row holds (`vps_id`, `opdb_id`, `igdb_id`, `atgames_id`,
 *    `ra_id`) is a record of that row. Approved rows first, so if two rows
 *    ever held one id the approved one keeps it (the health report found
 *    none on 2026-12-02).
 * 2. The Wizard's install folders (`wizard_table_slugs`), on the one approved
 *    row holding each folder's VPS game.
 * 3. A README-era row's own folder (its link or picture), on that row: it is
 *    the Wizard's record of a game, stored as a game. A folder step 2 already
 *    placed stays there (the manifest says which game it is; Old Wizard Rows
 *    merges the old row into it), so only a folder the manifest no longer
 *    lists lands on the old row.
 *
 * Labels: a row's own source labels its own key (a VPS row names its VPS
 * record); other ids get none until their source next writes them.
 * Idempotent (INSERT OR IGNORE). Returns records added per source.
 */
export async function backfillCatalogueRecords(db: Database): Promise<Record<string, number>> {
    const tally: Record<string, number> = {};
    const add = (source: string) => { tally[source] = (tally[source] ?? 0) + 1; };

    const rows = await db.all<Array<{
        id: string; name: string; manufacturer: string | null; year: number | null; imported_from: string | null;
        vps_id: string | null; opdb_id: string | null; igdb_id: number | null; atgames_id: number | null; ra_id: number | null;
        external_url: string | null; image_url: string | null; table_download_urls: string | null;
    }>>(
        `SELECT id, name, manufacturer, year, imported_from, vps_id, opdb_id, igdb_id, atgames_id, ra_id,
                external_url, image_url, table_download_urls
           FROM global_games
          ORDER BY CASE status WHEN 'approved' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, created_at, id`,
    );

    for (const row of rows) {
        for (const [col, source] of RECORD_ID_COLUMNS) {
            const v = row[col];
            if (v === null || v === undefined || String(v).trim() === '') continue;
            const own = (row.imported_from ?? '').trim().toLowerCase() === source;
            const out = await CatalogueRecordService.place(db, { source, key: String(v) }, row.id, 'backfill', { labels: row, owner: own });
            if (out === 'new') add(source);
        }
    }

    const folders = await CatalogueRecordService.placeWizardFolders(db);
    if (folders.placed > 0) tally['wizard'] = (tally['wizard'] ?? 0) + folders.placed;

    for (const row of rows) {
        if (!isReadmeEraWizardRow(row)) continue;
        for (const slug of wizardFolderSlugs(row)) {
            const out = await CatalogueRecordService.place(db, { source: 'wizard', key: slug }, row.id, 'backfill', { labels: row, quiet: true });
            if (out === 'new') add('wizard (old row)');
        }
    }
    return tally;
}
