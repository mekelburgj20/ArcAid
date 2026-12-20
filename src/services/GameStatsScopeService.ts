import { getDatabase } from '../database/database.js';
import { UNKNOWN, engineCardCategory } from '../utils/scoreProvenance.js';
import { EventResultService } from './EventResultService.js';
import { GlobalLeaderboardService, biggestBoardFirst } from './GlobalLeaderboardService.js';
import { resolveProfiles } from './PlayerProfileResolver.js';
import { RoomMembershipService } from './RoomMembershipService.js';
import { VIEWER_TREND_LIMIT, scoreLadder, type ScoreLadderRung, type ViewerGameStats } from './StatsService.js';
import { firstOfPlaySql } from '../utils/samePlay.js';

/**
 * The room game page's Stats tab beyond the room itself (B40.2 Global, B40.3 My
 * rooms). "This room" stays `StatsService`.
 *
 * Both answers are a list of boards, one per kind of table (the fidelity
 * category, ADR 0016), so scores that do not compare are never ranked together.
 * Nothing here is cached: a My rooms answer belongs to one viewer, and what it
 * may count is read from their membership on every request.
 */

/** Top Players rows sent per board; the page says so when there are more. */
export const SCOPE_TOP_LIMIT = 100;

export interface ScopePlayer {
    rank: number;
    /** What to print, already resolved. Never an id. */
    name: string;
    best: number;
    /** The signed-in viewer's own row. */
    mine: boolean;
    /** My rooms only: the room this best was made in. */
    room?: string;
}

export interface ScopeBoard {
    category: string;
    score_count: number;
    players: number;
    top: ScopePlayer[];
    ladder: ScoreLadderRung[];
    /** Null when the viewer has no score on this board, or nobody is signed in. */
    me: ViewerGameStats | null;
}

export class GameStatsScopeService {
    /**
     * The catalogue game a room's game is LINKED to, or null. Links only, never
     * a catalogue name search: the room's game row (the live one first, then the
     * latest run), the room's game list, and last what the room's own scores of
     * that name were filed under, when they all agree.
     * `dbIn` lets a migration run it (`getDatabase` waits for the migrations).
     */
    static async linkedCatalogueGame(
        gameRoomId: string, gameName: string,
        dbIn?: Pick<Awaited<ReturnType<typeof getDatabase>>, 'get' | 'all'>,
    ): Promise<string | null> {
        const db = dbIn ?? await getDatabase();
        const game = await db.get<{ id: string }>(
            `SELECT gg.id FROM games g
               LEFT JOIN tournaments t ON t.id = g.tournament_id
               JOIN global_games gg ON gg.id = g.global_game_id AND gg.status = 'approved'
              WHERE COALESCE(g.game_room_id, t.game_room_id) = ? AND LOWER(g.name) = LOWER(?)
              ORDER BY g.status = 'ACTIVE' DESC, COALESCE(g.start_date, g.scheduled_start_at) DESC
              LIMIT 1`,
            gameRoomId, gameName,
        );
        if (game) return game.id;

        const listed = await db.get<{ id: string }>(
            `SELECT gg.id FROM game_room_game_library grl
               JOIN global_games gg ON gg.id = grl.global_game_id AND gg.status = 'approved'
              WHERE grl.game_room_id = ? AND LOWER(grl.game_name) = LOWER(?)
              LIMIT 1`,
            gameRoomId, gameName,
        );
        if (listed) return listed.id;

        const filed = await db.all<Array<{ id: string }>>(
            `SELECT DISTINCT gg.id FROM score_history sh
               JOIN global_games gg ON gg.id = sh.global_game_id AND gg.status = 'approved'
              WHERE sh.game_room_id = ? AND LOWER(sh.game_name) = LOWER(?)
              LIMIT 2`,
            gameRoomId, gameName,
        );
        return filed.length === 1 ? filed[0]!.id : null;
    }

    /** The Global board of one table: its own rows, places and player rule (`GlobalLeaderboardService`). */
    static async globalBoards(globalGameId: string, viewerId: string | null): Promise<ScopeBoard[]> {
        const [categories, engineBests, mine] = await Promise.all([
            GlobalLeaderboardService.getCardCategories(globalGameId),
            GlobalLeaderboardService.getEngineBests(globalGameId),
            viewerId ? GlobalLeaderboardService.getPlayerScoresForGame(globalGameId, viewerId) : null,
        ]);
        return Promise.all(categories.map(async ({ category, score_count }) => {
            const rows = await GlobalLeaderboardService.getForCard(globalGameId, category);
            const myRow = viewerId ? rows.find(r => r.player_key === viewerId) : undefined;
            // Newest first, like `viewerStats` wants them.
            const myScores = (mine?.scores ?? [])
                .filter(s => engineCardCategory(s.engine) === category)
                .map(s => ({ score: s.score, at: s.submitted_at }));
            return {
                category,
                score_count,
                players: rows.length,
                top: rows.slice(0, SCOPE_TOP_LIMIT).map(r => ({
                    rank: r.rank,
                    name: r.display_name || r.iscored_username,
                    best: r.score,
                    mine: r === myRow,
                })),
                ladder: scoreLadder(engineBests.filter(b => engineCardCategory(b.engine) === category)),
                me: myRow ? viewerStats(myRow.rank, rows.length, myRow.score, myScores) : null,
            };
        }));
    }

    /**
     * One table across the rooms the viewer belongs to: the rooms `/api/me/rooms`
     * lists (B38's "Your rooms"), by the same rule, read now, so leaving a room
     * takes its scores out of the next answer.
     *
     * What counts is what counts in each room (B40.1): not an orphaned score, and
     * not one an event round leaves out. A score belongs to the table by its
     * catalogue id. A player with an account is one player in every room; a name
     * with no account is a player of its own room, since two rooms' "JOE" may be
     * two people.
     */
    static async myRoomsBoards(globalGameId: string, viewerId: string): Promise<{ rooms: Array<{ id: string; slug: string; name: string }>; boards: ScopeBoard[] }> {
        const rooms = await RoomMembershipService.roomsOfUser(viewerId);
        if (rooms.length === 0) return { rooms, boards: [] };

        const db = await getDatabase();
        const roomIds = rooms.map(r => r.id);
        const notCounted = await EventResultService.preventedHistoryIdsForCatalogueGame(globalGameId, roomIds);
        const counted = `global_game_id = ?
                  AND game_room_id IN (SELECT value FROM json_each(?))
                  AND orphaned_at IS NULL
                  AND id NOT IN (SELECT value FROM json_each(?))
                  AND ${firstOfPlaySql('score_history')}`;
        // B1 (ADR 0054): one play in several tournaments is one play here.
        const countedParams = [globalGameId, JSON.stringify(roomIds), JSON.stringify(notCounted)];
        const engine = `LOWER(COALESCE(NULLIF(TRIM(engine), ''), '${UNKNOWN}'))`;

        // One row per player per engine: their best there, and how much they played.
        const [rows, myRows] = await Promise.all([
            db.all<PlayerEngineRow[]>(`
                SELECT * FROM (
                    SELECT *,
                           ROW_NUMBER() OVER (PARTITION BY engine, player_key ORDER BY score DESC, created_at ASC, id ASC) AS rn,
                           COUNT(*) OVER (PARTITION BY engine, player_key) AS plays
                      FROM (
                        SELECT id, ${engine} AS engine, score, created_at, game_room_id,
                               submitted_by_user_id, discord_user_id, iscored_username,
                               COALESCE(submitted_by_user_id, 'iscored:' || game_room_id || ':' || LOWER(iscored_username)) AS player_key
                          FROM score_history
                         WHERE ${counted}
                      )
                ) WHERE rn = 1
            `, ...countedParams),
            db.all<Array<{ engine: string; score: number; at: string }>>(`
                SELECT ${engine} AS engine, score, created_at AS at
                  FROM score_history
                 WHERE ${counted} AND submitted_by_user_id = ?
                 ORDER BY created_at DESC, id DESC
            `, ...countedParams, viewerId),
        ]);

        const byCategory = new Map<string, PlayerEngineRow[]>();
        for (const row of rows) {
            const category = engineCardCategory(row.engine);
            const list = byCategory.get(category);
            if (list) list.push(row);
            else byCategory.set(category, [row]);
        }

        const roomName = new Map(rooms.map(r => [r.id, r.name]));
        const boards = await Promise.all([...byCategory].map(async ([category, onBoard]) => {
            const best = new Map<string, PlayerEngineRow>();
            let score_count = 0;
            for (const row of onBoard) {
                score_count += row.plays;
                const held = best.get(row.player_key);
                if (!held || bestFirst(row, held) < 0) best.set(row.player_key, row);
            }
            const ranked = [...best.values()].sort(bestFirst);
            const shown = ranked.slice(0, SCOPE_TOP_LIMIT);
            const profiles = await resolveProfiles(shown);
            const myPlace = ranked.findIndex(r => r.player_key === viewerId);
            const myScores = myRows.filter(r => engineCardCategory(r.engine) === category);
            return {
                category,
                score_count,
                players: ranked.length,
                top: shown.map((r, i) => ({
                    rank: i + 1,
                    name: profiles[i]!.display_name || r.iscored_username,
                    best: r.score,
                    mine: i === myPlace,
                    room: roomName.get(r.game_room_id)!,
                })),
                ladder: scoreLadder(onBoard.map(r => ({ engine: r.engine, best: r.score }))),
                me: myPlace === -1 ? null : viewerStats(myPlace + 1, ranked.length, ranked[myPlace]!.score, myScores),
            };
        }));
        return { rooms, boards: boards.sort(biggestBoardFirst) };
    }
}

interface PlayerEngineRow {
    id: number;
    engine: string;
    score: number;
    created_at: string;
    game_room_id: string;
    submitted_by_user_id: string | null;
    discord_user_id: string | null;
    iscored_username: string;
    player_key: string;
    plays: number;
}

/** The boards' order everywhere: the higher score, then whoever had it first. */
function bestFirst(a: PlayerEngineRow, b: PlayerEngineRow): number {
    return b.score - a.score || a.created_at.localeCompare(b.created_at) || a.id - b.id;
}

/** `scores` is every counted score of the viewer on this board, newest first. */
function viewerStats(
    rank: number, players: number, best: number, scores: Array<{ score: number; at: string }>,
): ViewerGameStats | null {
    const newest = scores[0];
    if (!newest) return null;
    return {
        rank,
        players,
        best,
        plays: scores.length,
        lastPlayed: newest.at,
        trend: scores.slice(0, VIEWER_TREND_LIMIT).reverse().map(({ score, at }) => ({ score, at })),
    };
}
