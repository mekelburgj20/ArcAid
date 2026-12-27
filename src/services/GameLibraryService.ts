import { getDatabase } from '../database/database.js';
import { sharedNameChoices, type SharedNameChoice } from './CatalogueDisambiguation.js';
import { nameRankSqlCase, nameRankSqlParams } from '../utils/searchRank.js';
import { clampOrNull, type BgFraming } from '../utils/bgFraming.js';

/**
 * The name of the room's `game_room_game_library` row for a game, making the
 * row when it has none (C20.1). Nothing else made one, so the room's default
 * art could not be saved for a game that never had any. Returns null for a name
 * that is neither on the room's boards nor in the approved catalogue.
 *
 * - An existing row is found in any letter case: boards join it on
 *   `LOWER(game_name)`, so a second spelling would draw a card twice.
 * - A new row has no `global_game_id`. The row is about looks; that column is a
 *   step of `catalogueLinkFor`, and a guess there could move the game's scores.
 */
export async function ensureLibraryRow(gameRoomId: string, gameName: string): Promise<string | null> {
    const db = await getDatabase();
    const existing = await findLibraryRow(gameRoomId, gameName);
    if (existing) return existing;
    const known = await db.get<{ name: string }>(
        `SELECT g.name FROM games g LEFT JOIN tournaments t ON t.id = g.tournament_id
          WHERE COALESCE(g.game_room_id, t.game_room_id) = ? AND LOWER(g.name) = LOWER(?) LIMIT 1`,
        gameRoomId, gameName,
    ) ?? await db.get<{ name: string }>(
        `SELECT name FROM global_games WHERE status = 'approved' AND LOWER(name) = LOWER(TRIM(?)) LIMIT 1`,
        gameName,
    );
    if (!known) return null;
    await db.run('INSERT OR IGNORE INTO game_room_game_library (game_room_id, game_name) VALUES (?, ?)', gameRoomId, known.name);
    return known.name;
}

/** The stored name of the room's row for a game, in any letter case; null when it has none. */
export async function findLibraryRow(gameRoomId: string, gameName: string): Promise<string | null> {
    const db = await getDatabase();
    const row = await db.get<{ game_name: string }>(
        `SELECT game_name FROM game_room_game_library
          WHERE game_room_id = ? AND LOWER(game_name) = LOWER(?)
          ORDER BY game_name = ? DESC LIMIT 1`,
        gameRoomId, gameName, gameName,
    );
    return row?.game_name ?? null;
}

export class GameLibraryService {
    /**
     * Searches the catalogue by name (partial, case-insensitive). Powers the
     * Add Game autocomplete on the per-room library page. Ranked
     * nearest-exact-match first (search-relevance work package, 2026-08-13).
     */
    static async search(query: string, limit: number = 10): Promise<Array<{ name: string; mode: string; platforms: string; choices?: SharedNameChoice[] }>> {
        const db = await getDatabase();
        // Empty query → existing default order, untouched (search-relevance
        // work package, 2026-08-13).
        const trimmed = (query || '').trim();
        const orderBy = trimmed ? `${nameRankSqlCase('name')}, name COLLATE NOCASE` : 'name';
        const orderParams = trimmed ? nameRankSqlParams(trimmed) : [];
        const rows = await db.all<Array<{ name: string; mode: string; platforms: string }>>(
            `SELECT name, type AS mode, platforms FROM global_games
             WHERE status = 'approved' AND name LIKE ? COLLATE NOCASE
             GROUP BY LOWER(name)
             ORDER BY ${orderBy}
             LIMIT ?`,
            `%${query}%`, ...orderParams, limit,
        );
        // v2.339.0: one line per name, so a name several games share carries them.
        const shared = await sharedNameChoices(rows.map(r => r.name));
        return rows.map(r => {
            const choices = shared.get(r.name.trim().toLowerCase());
            return choices ? { ...r, choices } : r;
        });
    }

    /**
     * Set or clear the per-room default catalogue style for a game. Writes the
     * `game_room_game_library` overlay row; the table itself is on the way out
     * (step 2e), at which point this method's storage moves elsewhere.
     * False = no such game in the room or the catalogue. Clearing the art of a
     * game that has no row makes none.
     */
    static async setRoomGameStyle(gameRoomId: string, gameName: string, catalogueStyleId: string | null, headerDisabled: boolean = false, framing?: BgFraming): Promise<boolean> {
        const db = await getDatabase();
        const row = catalogueStyleId
            ? await ensureLibraryRow(gameRoomId, gameName)
            : await findLibraryRow(gameRoomId, gameName);
        if (!row) return false;
        // v2.119.0 (C2) — floor 100 -> 50; v2.122.1 -> 10. In step with
        // `normalizeFraming`; the two must never drift.
        const zoom = clampOrNull(framing?.bgZoom, 10, 300);
        const posX = clampOrNull(framing?.bgPosX, 0, 100);
        const posY = clampOrNull(framing?.bgPosY, 0, 100);
        const result = await db.run(
            `UPDATE game_room_game_library SET catalogue_style_id = ?, style_header_disabled = ?,
                bg_zoom = ?, bg_pos_x = ?, bg_pos_y = ?
             WHERE game_room_id = ? AND game_name = ?`,
            catalogueStyleId, headerDisabled ? 1 : 0, zoom, posX, posY, gameRoomId, row
        );
        return (result.changes || 0) > 0;
    }

    /**
     * Get the per-room default catalogue style for a game.
     */
    static async getRoomGameStyle(gameRoomId: string, gameName: string): Promise<{ catalogue_style_id: string | null; logo_style_id: string | null; bg_style_id: string | null; style_header_disabled: number; bg_zoom: number | null; bg_pos_x: number | null; bg_pos_y: number | null } | undefined> {
        const db = await getDatabase();
        return db.get(
            `SELECT catalogue_style_id, logo_style_id, bg_style_id, style_header_disabled,
                    bg_zoom, bg_pos_x, bg_pos_y
             FROM game_room_game_library
             WHERE game_room_id = ? AND game_name = ?`,
            gameRoomId, await findLibraryRow(gameRoomId, gameName)
        );
    }
}
