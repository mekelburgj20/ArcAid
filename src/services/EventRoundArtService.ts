import { getDatabase } from '../database/database.js';
import { logError } from '../utils/logger.js';
import { normalizeImageUrl } from './LeaderboardService.js';
import { onlyRowOfItsNameSql } from '../utils/catalogueNameSql.js';

/** A round's card look, in the score card's own field names (`GameLeaderboard`). */
export interface EventRoundArt {
    displayName: string | null;
    imageUrl: string | null;
    catalogueStyleId: string | null;
    logoStyleId: string | null;
    bgStyleId: string | null;
    styleHeaderDisabled: boolean;
    bgZoom: number | null;
    bgPosX: number | null;
    bgPosY: number | null;
    bgHasBg: number | null;
    logoHasHeader: number | null;
    catHasBg: number | null;
    catHasHeader: number | null;
}

interface RoundArtRow {
    id: string;
    name: string;
    display_name: string | null;
    linked_id: string | null;
    image_url: string | null;
    catalogue_style_id: string | null;
    logo_style_id: string | null;
    bg_style_id: string | null;
    style_header_disabled: number | null;
    bg_zoom: number | null;
    bg_pos_x: number | null;
    bg_pos_y: number | null;
    bg_has_bg: number | null;
    logo_has_header: number | null;
    cat_has_bg: number | null;
    cat_has_header: number | null;
}

/**
 * The look of every round's score card (B36), for the event page's big cards.
 *
 * It mirrors `LeaderboardService.loadBoardCards`, which holds only the cards on
 * the board now; an event page also shows rounds that have not started and
 * rounds that are over. Keep the two in step: style ids and framing from the
 * `games` row (framing falls back to the room library per field), picture from
 * the game's own catalogue row, else its name, else `GameArtService`'s fallback.
 *
 * A SCHEDULED round has no style on its row yet (`applyLibraryDefaults` copies
 * it at round start), so it reads the room library: the look it will start with.
 *
 * Decoration only: a failure is logged and the page draws its cards without art.
 */
export class EventRoundArtService {
    /** Keyed by `games.id`. */
    static async forEvent(tournamentId: string): Promise<Map<string, EventRoundArt>> {
        const out = new Map<string, EventRoundArt>();
        try {
            const db = await getDatabase();
            const rows = await db.all<RoundArtRow[]>(
                `WITH r AS (
                    SELECT g.id, g.name, g.display_name, g.global_game_id,
                           CASE WHEN g.status = 'SCHEDULED' THEN COALESCE(g.catalogue_style_id, rl.catalogue_style_id) ELSE g.catalogue_style_id END AS catalogue_style_id,
                           CASE WHEN g.status = 'SCHEDULED' THEN COALESCE(g.logo_style_id, rl.logo_style_id) ELSE g.logo_style_id END AS logo_style_id,
                           CASE WHEN g.status = 'SCHEDULED' THEN COALESCE(g.bg_style_id, rl.bg_style_id) ELSE g.bg_style_id END AS bg_style_id,
                           CASE WHEN g.status = 'SCHEDULED' THEN COALESCE(rl.style_header_disabled, g.style_header_disabled) ELSE g.style_header_disabled END AS style_header_disabled,
                           COALESCE(g.bg_zoom, rl.bg_zoom) AS bg_zoom,
                           COALESCE(g.bg_pos_x, rl.bg_pos_x) AS bg_pos_x,
                           COALESCE(g.bg_pos_y, rl.bg_pos_y) AS bg_pos_y
                      FROM games g
                      LEFT JOIN game_room_game_library rl
                             ON rl.game_room_id = g.game_room_id AND LOWER(rl.game_name) = LOWER(g.name)
                     WHERE g.tournament_id = ? AND g.round_no IS NOT NULL
                 )
                 SELECT r.*, gl.id AS linked_id,
                        COALESCE(gl.local_image_path, gl.wheel_image_path, gl.image_url,
                                 gg.local_image_path, gg.wheel_image_path, gg.image_url) AS image_url,
                        sc_bg.has_background AS bg_has_bg, sc_logo.has_header AS logo_has_header,
                        sc_cat.has_background AS cat_has_bg, sc_cat.has_header AS cat_has_header
                   FROM r
                   LEFT JOIN global_games gl ON gl.id = r.global_game_id AND gl.status = 'approved'
                   LEFT JOIN global_games gg ON gl.id IS NULL AND LOWER(gg.name) = LOWER(TRIM(r.name)) AND gg.status = 'approved' AND ${onlyRowOfItsNameSql('gg')}
                   LEFT JOIN style_catalogue sc_bg ON sc_bg.id = r.bg_style_id
                   LEFT JOIN style_catalogue sc_logo ON sc_logo.id = r.logo_style_id
                   LEFT JOIN style_catalogue sc_cat ON sc_cat.id = r.catalogue_style_id
                  GROUP BY r.id`,
                tournamentId,
            );

            const artless = rows.filter(r => !r.linked_id && !r.image_url).map(r => r.name);
            const { GameArtService } = await import('./GameArtService.js');
            const fallback = artless.length > 0 ? await GameArtService.artForNames(artless) : null;

            for (const r of rows) {
                out.set(r.id, {
                    displayName: r.display_name || null,
                    imageUrl: normalizeImageUrl(r.image_url)
                        ?? (r.linked_id ? null : fallback?.get(GameArtService.key(r.name)) ?? null),
                    catalogueStyleId: r.catalogue_style_id || null,
                    logoStyleId: r.logo_style_id || null,
                    bgStyleId: r.bg_style_id || null,
                    styleHeaderDisabled: r.style_header_disabled === 1,
                    bgZoom: r.bg_zoom ?? null,
                    bgPosX: r.bg_pos_x ?? null,
                    bgPosY: r.bg_pos_y ?? null,
                    bgHasBg: r.bg_has_bg ?? null,
                    logoHasHeader: r.logo_has_header ?? null,
                    catHasBg: r.cat_has_bg ?? null,
                    catHasHeader: r.cat_has_header ?? null,
                });
            }
        } catch (error) {
            logError('EventRoundArtService.forEvent failed (cards drawn without art):', error);
        }
        return out;
    }
}
