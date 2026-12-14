import { getDatabase } from '../database/database.js';
import { logInfo, logWarn } from '../utils/logger.js';
import { moveRoomRatings, returnRoomRatings } from '../utils/ratingTarget.js';
import { ActivityLogService } from './ActivityLogService.js';

/**
 * C23.4.3 (ADR 0053 decision 5) - a person says which catalogue game a room's
 * game is, when two or more share its name and the chain (`catalogueLinkFor`)
 * cannot: Global Catalogue -> Catalogue health -> "Live room games whose name
 * more than one row holds". The same call corrects a wrong link: it names the
 * link it replaces (`from`), so it moves only what hangs on that one.
 *
 * What follows the link, all of one room and one name: the games (finished runs
 * too), the catalogue id on their scores (what Stats' My rooms counts by) and
 * the room's ratings.
 *
 * Scores already played on an UNLINKED game are not sent to the Global
 * Scoreboard, as migration 240 and Game Names (`GameNameReconcileService`) do
 * not either; scores from then on go. Correcting a link moves the Global copies
 * made under the wrong one: a score's copy is found again through its game's
 * link (`ScoreHistoryService.findFannedOutGlobalScoreId`), so one left behind
 * could not be deleted or corrected with its score.
 */

export class RoomGameLinkError extends Error {
    constructor(readonly status: 400 | 404 | 409, message: string) {
        super(message);
        this.name = 'RoomGameLinkError';
    }
}

export interface RoomGameRef {
    /** The room; null for a Throwdown, which `tournamentId` names instead. */
    roomId: string | null;
    tournamentId: string | null;
    name: string;
}

export interface RoomGameLinkResult {
    to: { id: string; name: string };
    gameIds: string[];
    scores: number;
    /** Global Scoreboard copies moved from the wrong game (a correction only). */
    globalScores: number;
    ratings: number;
}

export class RoomGameLinkService {
    static async link(game: RoomGameRef, from: string | null, toGlobalGameId: string, actorUserId: string | null): Promise<RoomGameLinkResult> {
        const db = await getDatabase();
        const name = game.name.trim();
        if (!name || (!game.roomId && !game.tournamentId)) throw new RoomGameLinkError(400, 'Say which room game this is');
        if (from === toGlobalGameId) throw new RoomGameLinkError(400, 'It is already linked to that game');
        const to = await db.get<{ id: string; name: string }>(
            `SELECT id, name FROM global_games
              WHERE id = ? AND status = 'approved' AND LOWER(TRIM(name)) = LOWER(?)`,
            toGlobalGameId, name,
        );
        if (!to) throw new RoomGameLinkError(404, `No catalogue game called "${name}" has that id`);

        const games = await db.all<Array<{ id: string }>>(
            `SELECT g.id FROM games g
               LEFT JOIN tournaments t ON t.id = g.tournament_id
               LEFT JOIN global_games gg ON gg.id = g.global_game_id AND gg.status = 'approved'
              WHERE LOWER(TRIM(g.name)) = LOWER(?) AND gg.id IS ?
                AND COALESCE(g.game_room_id, t.game_room_id) IS ? AND (? IS NOT NULL OR g.tournament_id = ?)`,
            name, from, game.roomId, game.roomId, game.tournamentId,
        );
        if (games.length === 0) throw new RoomGameLinkError(409, 'This game has changed since the check. Check the catalogue again.');
        const gameIds = games.map(g => g.id);

        // The scores that hang on those games: by game, or by room and name for
        // a row with no game (a web submission, a removed pin).
        const itsScores = `sh.global_game_id IS ?
              AND (sh.game_id IN (SELECT value FROM json_each(?))
                   OR (sh.game_id IS NULL AND sh.game_room_id = ? AND LOWER(TRIM(sh.game_name)) = LOWER(?)))`;
        const scoreArgs = [from, JSON.stringify(gameIds), game.roomId, name];

        const result: RoomGameLinkResult = { to, gameIds, scores: 0, globalScores: 0, ratings: 0 };
        await db.exec('BEGIN TRANSACTION');
        try {
            // A table picked from the wrong game's list is not one of this game's.
            await db.run(
                `UPDATE games SET global_game_id = ?,
                    picked_vps_table_id = (SELECT vps_table_id FROM global_game_tables
                                            WHERE vps_table_id = games.picked_vps_table_id AND global_game_id = ?)
                  WHERE id IN (SELECT value FROM json_each(?))`,
                to.id, to.id, JSON.stringify(gameIds),
            );
            if (from) {
                result.globalScores = (await db.run(
                    `UPDATE global_scores SET global_game_id = ?
                      WHERE global_game_id = ? AND origin_game_room_id IS ?
                        AND EXISTS (SELECT 1 FROM score_history sh
                                     WHERE ${itsScores}
                                       AND sh.submitted_by_user_id = global_scores.player_id
                                       AND LOWER(sh.iscored_username) = LOWER(global_scores.iscored_username)
                                       AND sh.score = global_scores.score)`,
                    to.id, from, game.roomId, ...scoreArgs,
                )).changes ?? 0;
                // The room's game list, when it names the wrong game: it would link the next one.
                await db.run(
                    `UPDATE game_room_game_library SET global_game_id = ?
                      WHERE game_room_id = ? AND LOWER(TRIM(game_name)) = LOWER(?) AND global_game_id = ?`,
                    to.id, game.roomId, name, from,
                );
            }
            result.scores = (await db.run(
                `UPDATE score_history AS sh SET global_game_id = ? WHERE ${itsScores}`, to.id, ...scoreArgs,
            )).changes ?? 0;
            if (game.roomId) {
                if (from) await returnRoomRatings(db, game.roomId, name, from);
                result.ratings = await moveRoomRatings(db, game.roomId, name, to.id);
            }
            await db.exec('COMMIT');
        } catch (error) {
            await db.exec('ROLLBACK');
            throw error;
        }

        try {
            const { LeaderboardService } = await import('./LeaderboardService.js');
            for (const id of gameIds) await LeaderboardService.invalidate(id);
            if (result.globalScores > 0) {
                const { GlobalLeaderboardService } = await import('./GlobalLeaderboardService.js');
                await GlobalLeaderboardService.invalidate(from!);
                await GlobalLeaderboardService.invalidate(to.id);
            }
        } catch (err) {
            logWarn('Room game link: cache invalidation failed:', err);
        }
        logInfo(`Room game "${name}" (room ${game.roomId ?? 'none'}): ${from ?? 'no link'} -> ${to.id}; ${gameIds.length} game(s), ${result.scores} score(s), ${result.globalScores} Global copies, ${result.ratings} rating(s)`);
        void ActivityLogService.record({
            roomId: game.roomId, category: 'admin', eventType: 'room_game_linked', actorUserId,
            tournamentId: game.roomId ? null : game.tournamentId, gameName: name,
            summary: `${from ? 'Changed' : 'Chose'} which catalogue game "${name}" is`,
            details: { from, to: to.id, games: gameIds.length, scores: result.scores, globalScores: result.globalScores, ratings: result.ratings },
        });
        return result;
    }
}
