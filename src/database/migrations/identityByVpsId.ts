import type { Database } from 'sqlite';

/**
 * Migration 243 (C23.8, ADR 0053 decision 1): two VPS games are two games,
 * even when name, type, maker and year agree.
 *
 * VPS lists 8 such pairs (Evel Knievel, Bally 1977; Titan, Gottlieb 1982;
 * Predator, Original 2026; ...). The identity index
 * (`idx_global_games_identity`, ADR 0004) refused the second row, and the
 * dedup walk's name step folded the second VPS game onto the first, so every
 * sync then swapped that row's `vps_id` between the two and the crosswalk
 * filed both VPS records on it.
 *
 *  1. The index gains `COALESCE(vps_id, '')`: rows with different VPS ids may
 *     share the rest. Looser than before, so it cannot fail on existing rows.
 *  2. A `vps` record filed on a game whose `vps_id` is a different, non-empty
 *     id is removed: it is a second VPS game folded onto this row. Without it,
 *     the next VPS sync finds no record, no row with its id and (since the
 *     same change) no name match across VPS ids, and makes that game its own
 *     row. A record whose row has no `vps_id` is left (not this case).
 *
 * The folded row keeps its room games, scores and ratings: nothing says which
 * of the two each one meant. Logged by name so the owner can look. Idempotent.
 */
export interface IdentityByVpsIdResult {
    removed: Array<{ key: string; gameId: string; gameName: string; recordName: string | null }>;
}

export async function identityByVpsId(db: Database): Promise<IdentityByVpsIdResult> {
    await db.exec(`DROP INDEX IF EXISTS idx_global_games_identity`);
    await db.exec(
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_global_games_identity
         ON global_games(
             LOWER(name),
             type,
             LOWER(COALESCE(manufacturer, '')),
             COALESCE(year, 0),
             COALESCE(vps_id, '')
         )`,
    );

    const stray = await db.all<Array<{ source_key: string; global_game_id: string; game_name: string; record_name: string | null }>>(
        `SELECT r.source_key, r.global_game_id, g.name AS game_name, r.name AS record_name
           FROM catalogue_records r
           JOIN global_games g ON g.id = r.global_game_id
          WHERE r.source = 'vps'
            AND g.vps_id IS NOT NULL AND TRIM(g.vps_id) <> ''
            AND g.vps_id <> r.source_key
          ORDER BY g.name, r.source_key`,
    );
    for (const s of stray) {
        await db.run(`DELETE FROM catalogue_records WHERE source = 'vps' AND source_key = ?`, s.source_key);
    }
    return {
        removed: stray.map(s => ({ key: s.source_key, gameId: s.global_game_id, gameName: s.game_name, recordName: s.record_name })),
    };
}

export function describeIdentityByVpsId(r: IdentityByVpsIdResult): string {
    const list = r.removed.map(x => `"${x.recordName ?? x.gameName}" (VPS ${x.key}, was on ${x.gameId})`).join('; ');
    return `[migration] 243: identity index now carries the VPS id; ${r.removed.length} VPS record(s) ` +
        `folded onto another VPS game's row released (the next VPS sync gives each its own row)` +
        (list ? `: ${list}` : '.');
}
