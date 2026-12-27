import type { getDatabase } from '../database/database.js';
import { trimCatalogueName, normalizeGameName } from '../utils/catalogueUtils.js';
import { withFormerName } from '../utils/catalogueNameSql.js';
import { SUPER_ADMIN_EDIT } from '../utils/catalogueEdits.js';
import { logInfo, logWarn } from '../utils/logger.js';

/**
 * C23.5.1 (ADR 0053 decision 6, owner 2026-12-27) - VPS names win.
 *
 * The catalogue called VPS's "Big Trouble in Little China" of 2020 "Big Trouble
 * in Little China (Original, 2020)", so nothing that asked "which game is this"
 * by name ever offered it. A game VPS anchors carries VPS's name; its maker,
 * year and author are shown beside it where games share a name.
 *
 * What a rename keeps: every link is an id, so games, scores and ratings stay
 * attached. Room games, scores and style rows keep the name they were saved
 * under. The old name goes into `dedup_aliases`, which every read of a room's
 * name falls back to (`formerlyNamedSql`).
 *
 *  - `kept`: a person named it (an edit on the catalogue page, or an older
 *    rename that is more than VPS's name with a "(Maker, Year)" behind it).
 *  - `waiting`: another game holds the old name too and a room has a game of
 *    that name nobody has identified. Renaming would leave ONE holder, and the
 *    unidentified game would silently become that one. The next sync tries again.
 */
export type VpsNameOutcome = 'same' | 'renamed' | 'kept' | 'waiting';

type Db = Awaited<ReturnType<typeof getDatabase>>;

function nameStamp(fieldSources: string | null): string | null {
    try {
        const v = JSON.parse(fieldSources || '{}')?.name;
        return typeof v === 'string' ? v : null;
    } catch {
        return null;
    }
}

export class CatalogueNameService {
    static async applyVpsName(db: Db, globalGameId: string, vpsId: string, vpsName: string): Promise<VpsNameOutcome> {
        const name = trimCatalogueName(vpsName ?? '');
        const row = await db.get<{ name: string; vps_id: string | null; status: string; field_sources: string | null; dedup_aliases: string | null; display_name: string | null }>(
            'SELECT name, vps_id, status, field_sources, dedup_aliases, display_name FROM global_games WHERE id = ?', globalGameId,
        );
        if (!row || !name || row.vps_id !== vpsId || row.name === name) return 'same';

        const stamp = nameStamp(row.field_sources);
        const onlySuffixed = row.name.toLowerCase().startsWith(`${name.toLowerCase()} (`);
        if (stamp === SUPER_ADMIN_EDIT || (stamp === 'manual' && !onlySuffixed)) return 'kept';

        if (row.name.toLowerCase() !== name.toLowerCase() && row.status === 'approved') {
            const other = await db.get(
                `SELECT 1 FROM global_games WHERE status = 'approved' AND id <> ? AND LOWER(name) = LOWER(?) LIMIT 1`,
                globalGameId, row.name,
            );
            if (other) {
                const unidentified = await db.get(
                    'SELECT 1 FROM games WHERE global_game_id IS NULL AND LOWER(TRIM(name)) = LOWER(?) LIMIT 1', row.name,
                );
                if (unidentified) return 'waiting';
            } else {
                // The only game of its name: what the rooms saved under it is this game.
                await db.run(
                    'UPDATE games SET global_game_id = ? WHERE global_game_id IS NULL AND LOWER(TRIM(name)) = LOWER(?)',
                    globalGameId, row.name,
                );
                await db.run(
                    'UPDATE game_room_game_library SET global_game_id = ? WHERE global_game_id IS NULL AND LOWER(TRIM(game_name)) = LOWER(?)',
                    globalGameId, row.name,
                );
            }
        }

        try {
            await db.run(
                `UPDATE global_games SET name = ?, normalized_name = ?, dedup_aliases = ?,
                        display_name = CASE WHEN display_name = ? THEN NULL ELSE display_name END,
                        field_sources = json_set(CASE WHEN json_valid(field_sources) THEN field_sources ELSE '{}' END, '$.name', 'vps')
                  WHERE id = ?`,
                name, normalizeGameName(name), withFormerName(row.dedup_aliases, row.name, name), row.name, globalGameId,
            );
        } catch (err) {
            if ((err as { code?: string })?.code !== 'SQLITE_CONSTRAINT') throw err;
            logWarn(`VPS name "${name}" not given to "${row.name}" (${globalGameId}): another row has the same name, maker, year and VPS id.`);
            return 'kept';
        }
        logInfo(`Catalogue: "${row.name}" is now "${name}", its name on VPS (${globalGameId}).`);
        return 'renamed';
    }
}
