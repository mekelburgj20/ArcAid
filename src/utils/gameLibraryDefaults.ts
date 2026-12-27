import { logWarn } from './logger.js';

type Db = {
    get<T>(sql: string, ...params: unknown[]): Promise<T | undefined>;
    run(sql: string, ...params: unknown[]): Promise<unknown>;
};

interface StyleOverlayRow {
    catalogue_style_id: string | null;
    logo_style_id: string | null;
    bg_style_id: string | null;
    style_header_disabled: number | null;
    bg_zoom: number | null;
    bg_pos_x: number | null;
    bg_pos_y: number | null;
}

interface CatalogueDefaultsRow {
    display_name: string | null;
    external_url: string | null;
}

/**
 * The room's saved look for a game. C23.5.1: a row linked to this catalogue
 * game wins whatever name it was saved under (the catalogue may have renamed
 * the game since), and a row linked to ANOTHER game of the name is not this
 * game's. A row with no link goes by name.
 */
export async function libraryStyleFor(
    db: Pick<Db, 'get'>, gameRoomId: string, gameName: string, globalGameId: string | null,
): Promise<StyleOverlayRow | undefined> {
    return db.get<StyleOverlayRow>(
        `SELECT catalogue_style_id, logo_style_id, bg_style_id, style_header_disabled,
                bg_zoom, bg_pos_x, bg_pos_y
         FROM game_room_game_library
         WHERE game_room_id = ? AND (catalogue_style_id IS NOT NULL OR logo_style_id IS NOT NULL OR bg_style_id IS NOT NULL)
           AND (global_game_id = ? OR (LOWER(game_name) = LOWER(?) AND (global_game_id IS NULL OR ? IS NULL)))
         ORDER BY (global_game_id IS NOT NULL) DESC, game_name = ? DESC LIMIT 1`,
        gameRoomId, globalGameId, gameName, globalGameId, gameName,
    );
}

/**
 * Apply the room's saved presentation defaults to a freshly-created `games` row.
 *
 * Two independent overlays, both best-effort:
 *   1. `game_room_game_library` — the per-room, per-game STYLE overlay
 *      (catalogue/logo/bg style ids, header suppression, background framing).
 *      v2.115.0: the framing travels with the style so a saved default keeps
 *      its composition across rotations.
 *   2. `global_games` — the catalogue's `display_name` / `external_url`.
 *
 * Extracted from `TournamentEngine.activateGame` in v2.135.0 so the Live Event
 * scheduler creates rounds that look identical to rotation games. **Both
 * creators must call this** — a round that skips it renders with the raw game
 * name and no artwork while the same game in a rotation tournament looks right.
 *
 * Never throws: presentation defaults are cosmetic, and failing a round start
 * over a missing style row would be strictly worse than an unstyled card.
 */
export async function applyLibraryDefaults(
    db: Db,
    gameRoomId: string | null | undefined,
    gameId: string,
    gameName: string,
): Promise<void> {
    if (!gameRoomId) return;
    try {
        // C23.4: the game's own catalogue row (its link, else the one chain),
        // never the first of several rows sharing the name.
        const own = await db.get<{ global_game_id: string | null; tournament_id: string | null }>(
            'SELECT global_game_id, tournament_id FROM games WHERE id = ?', gameId,
        );
        let catalogueId = own?.global_game_id ?? null;
        if (!catalogueId) {
            const { catalogueLinkFor } = await import('../services/CatalogueEntryResolver.js');
            const link = await catalogueLinkFor({ name: gameName, tournamentId: own?.tournament_id ?? null, roomId: gameRoomId });
            catalogueId = link && link !== 'tie' ? link.id : null;
        }

        const libraryEntry = await libraryStyleFor(db, gameRoomId, gameName, catalogueId);
        if (libraryEntry) {
            await db.run(
                `UPDATE games SET catalogue_style_id = ?, logo_style_id = ?, bg_style_id = ?, style_header_disabled = ?,
                    bg_zoom = ?, bg_pos_x = ?, bg_pos_y = ? WHERE id = ?`,
                libraryEntry.catalogue_style_id, libraryEntry.logo_style_id, libraryEntry.bg_style_id, libraryEntry.style_header_disabled,
                libraryEntry.bg_zoom ?? null, libraryEntry.bg_pos_x ?? null, libraryEntry.bg_pos_y ?? null,
                gameId,
            );
        }

        const libGame = catalogueId
            ? await db.get<CatalogueDefaultsRow>(
                `SELECT display_name, external_url FROM global_games WHERE id = ? AND status = 'approved'`,
                catalogueId,
            )
            : undefined;
        if (libGame?.display_name || libGame?.external_url) {
            await db.run(
                'UPDATE games SET display_name = COALESCE(?, display_name), external_url = COALESCE(?, external_url) WHERE id = ?',
                libGame.display_name || null, libGame.external_url || null, gameId,
            );
        }
    } catch (error) {
        logWarn(`applyLibraryDefaults failed for game '${gameName}' (${gameId}) — card will render unstyled:`, error);
    }
}
