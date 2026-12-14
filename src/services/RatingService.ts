import { getDatabase } from '../database/database.js';
import { resolveUserLabels } from './PlayerProfileResolver.js';
import { GlobalRatingService, roundRating, type GlobalGameRatingInfo } from './GlobalRatingService.js';
import { PlatformUnsupportedError, ratingGameFor, settleRoomRatings } from '../utils/ratingTarget.js';

/** C2 - one named rating ("stamp your name on it or don't rate at all"). */
export interface RaterEntry {
    user_id: string;
    display_name: string;
    rating: number;
    updated_at: string;
    /** C2.2 - '' = the table in general, else a canonical engine id. */
    platform: string;
}

/**
 * What a rater is called when the id-label chain resolves nothing: pre-v2.86
 * guest ratings carry a random browser id, and a snowflake with no profile
 * row is still a raw id. Neither may render as-is (CLAUDE.md "Id-keyed
 * surfaces"), so the rater list says this instead.
 */
export const UNRESOLVED_RATER_LABEL = 'Unknown player';

/** Resolve rater rows to named entries through THE id-label chain. */
export async function toRaterEntries(
    rows: Array<{ user_id: string; rating: number; updated_at: string; platform?: string | null }>,
): Promise<RaterEntry[]> {
    const labels = await resolveUserLabels(rows.map(r => r.user_id));
    return rows.map(r => {
        const label = labels[r.user_id];
        return {
            user_id: r.user_id,
            display_name: label && label !== r.user_id ? label : UNRESOLVED_RATER_LABEL,
            rating: r.rating,
            updated_at: r.updated_at,
            platform: r.platform ?? '',
        };
    });
}

export interface GameRatingInfo extends Omit<GlobalGameRatingInfo, 'global_game_id'> {
    game_name: string;
    /** The catalogue row the rating lives on; null = room-only legacy store. */
    global_game_id: string | null;
    /** True when the catalogue store answered. */
    unified: boolean;
}

/**
 * The catalogue game a room's game is rated as (`ratingGameFor`), with any
 * rating the room still holds under that name moved there first: the one way in
 * for every read and write below, so a rating is never left in the other store.
 */
async function settledGame(roomId: string, gameName: string, gameId?: string | null): Promise<string | null> {
    const db = await getDatabase();
    await settleRoomRatings(db, { roomId, gameName });
    return ratingGameFor(db, roomId, gameName, gameId);
}

export class RatingService {
    /**
     * Set or update a user's rating for a room's game.
     *
     * C3, C23.4.2: a game that is a catalogue game (its link, else the one
     * approved row of its name) is rated in the ONE store
     * (`global_game_ratings`, optionally per platform); every other name keeps
     * the v2.86.0 room-scoped `game_ratings` store (UNIQUE `(game_room_id,
     * game_name, user_id)`), which has no platform axis. `gameId` is the room
     * game just played, when the caller knows it.
     */
    static async setRating(roomId: string, gameName: string, userId: string, rating: number, platform = '', gameId?: string | null): Promise<void> {
        const db = await getDatabase();
        const globalGameId = await settledGame(roomId, gameName, gameId);
        if (globalGameId) {
            await GlobalRatingService.setRating(globalGameId, userId, rating, platform);
            return;
        }
        if (platform !== '') throw new PlatformUnsupportedError();
        await db.run(
            `INSERT INTO game_ratings (game_room_id, game_name, user_id, rating, updated_at)
             VALUES (?, ?, ?, ?, datetime('now'))
             ON CONFLICT(game_room_id, game_name, user_id) DO UPDATE SET rating = excluded.rating, updated_at = datetime('now'),
               moved_to = NULL, replaced_rating = NULL, replaced_at = NULL`,
            roomId, gameName, userId, rating
        );
    }

    /**
     * Get a single game's rating info for a specific user, scoped to a room
     * (or, for a catalogue table, from the one store).
     */
    static async getGameRating(roomId: string, gameName: string, userId?: string, gameId?: string | null): Promise<GameRatingInfo> {
        const db = await getDatabase();
        const globalGameId = await settledGame(roomId, gameName, gameId);
        if (globalGameId) {
            const info = await GlobalRatingService.getGameRating(globalGameId, userId);
            return { ...info, game_name: gameName, global_game_id: globalGameId, unified: true };
        }

        const agg = await db.get(
            `SELECT AVG(rating) as avg_rating, COUNT(*) as rating_count FROM game_ratings WHERE game_room_id = ? AND game_name = ? AND moved_to IS NULL`,
            roomId, gameName
        );
        let userRating: number | null = null;
        if (userId) {
            const row = await db.get(
                `SELECT rating FROM game_ratings WHERE game_room_id = ? AND game_name = ? AND user_id = ? AND moved_to IS NULL`,
                roomId, gameName, userId
            );
            if (row) userRating = row.rating;
        }
        const raterRows = await db.all(
            `SELECT user_id, rating, updated_at FROM game_ratings
              WHERE game_room_id = ? AND game_name = ? AND moved_to IS NULL
              ORDER BY updated_at DESC, user_id ASC`,
            roomId, gameName
        );
        return {
            game_name: gameName,
            global_game_id: null,
            unified: false,
            avg_rating: agg?.avg_rating ? Math.round(agg.avg_rating * 10) / 10 : 0,
            rating_count: agg?.rating_count || 0,
            user_rating: userRating,
            user_ratings: userRating !== null ? { '': userRating } : {},
            by_platform: [],
            raters: await toRaterEntries(raterRows),
        };
    }

    /**
     * C2 - every room-only (legacy store) rating a user has given in a room,
     * newest first. Catalogue-table ratings come from
     * GlobalRatingService.getRatingsByUser.
     */
    static async getRatingsByUser(roomId: string, userId: string): Promise<Array<{ game_name: string; platform: string; rating: number; updated_at: string }>> {
        const db = await getDatabase();
        await settleRoomRatings(db, { roomId });
        return db.all(
            `SELECT game_name, '' AS platform, rating, updated_at FROM game_ratings
              WHERE game_room_id = ? AND user_id = ? AND moved_to IS NULL
              ORDER BY updated_at DESC, game_name ASC`,
            roomId, userId
        );
    }

    /**
     * Every rating a room's lists need, in one read (Picks, the Game Library).
     * Catalogue games are keyed by their ID (`games`, `userGames`), so two
     * games of one name each show their own (C23.4.2); `ratings` and
     * `userRatings` hold what only the room's own store has, by name. The
     * viewer's stars are their general ('' platform) ones.
     */
    static async getAllRatings(roomId: string, userId?: string): Promise<{
        games: Record<string, { avg_rating: number; rating_count: number }>;
        userGames: Record<string, number>;
        ratings: Record<string, { avg_rating: number; rating_count: number }>;
        userRatings: Record<string, number>;
    }> {
        const db = await getDatabase();
        await settleRoomRatings(db, { roomId });
        const rows = await db.all<Array<{ game_name: string; avg_rating: number; rating_count: number; mine: number | null }>>(
            `SELECT game_name, AVG(rating) AS avg_rating, COUNT(*) AS rating_count,
                    MAX(CASE WHEN user_id = ? THEN rating END) AS mine
               FROM game_ratings WHERE game_room_id = ? AND moved_to IS NULL GROUP BY game_name`,
            userId ?? null, roomId,
        );
        const ratings: Record<string, { avg_rating: number; rating_count: number }> = {};
        const userRatings: Record<string, number> = {};
        for (const r of rows) {
            ratings[r.game_name] = { avg_rating: roundRating(r.avg_rating), rating_count: r.rating_count };
            if (r.mine !== null) userRatings[r.game_name] = r.mine;
        }
        const catalogue = await GlobalRatingService.getBulkRatings(userId);
        return { games: catalogue.ratings, userGames: catalogue.userRatings, ratings, userRatings };
    }
}
