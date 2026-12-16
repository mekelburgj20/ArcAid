import { getDatabase } from '../database/database.js';
import { playerKeySql } from '../utils/playerKeySql.js';
import { queueOrderSql } from '../utils/queueOrder.js';
import { gameRunWindowSql } from '../utils/gameRunWindow.js';
import {
    DEFAULT_SITE_MEAN, LOW_RATING_MAX, UNLABELLED_CONTRIBUTOR, formatQueueCredit,
    type AutoPickContributor, type AutoPickPlayerQueue, type AutoPickRating, type AutoPickRound,
    type AutoPickSignals, type AutoPickResult,
} from '../utils/autoPickRanking.js';
import { resolveUserLabels } from './PlayerProfileResolver.js';
import { catalogueLinkFor } from './CatalogueEntryResolver.js';
import { escapeMd } from '../utils/runRecapText.js';

/**
 * Loads the signals `rankAutoPick` (src/utils/autoPickRanking.ts) ranks on, in
 * a handful of batched queries, and applies a Tier 1 pick's queue consumption
 * (v2.219.0, ADR 0036). Both auto-pick sites call `load` then the ranker.
 */
export class AutoPickSignalService {
    static async load(opts: {
        tournamentId: string;
        gameRoomId: string | null | undefined;
        /** The site's eligible names (any case); bounds the per-name queries. */
        names: string[];
    }): Promise<AutoPickSignals> {
        const db = await getDatabase();
        const { tournamentId } = opts;
        const roomId = opts.gameRoomId ?? null;
        const namesJson = JSON.stringify([...new Set(opts.names.map(n => n.toLowerCase()))]);

        // Queues: every player's QUEUED rows in THIS tournament, in the ONE
        // queue order (grouped by player first; within a player the order is
        // exactly `queueOrderSql`). Placeholders and ownerless rows are no vote.
        const queueRows = await db.all(
            `SELECT id, name, picker_discord_id, rowid AS rid FROM games
              WHERE tournament_id = ? AND status = 'QUEUED'
                AND picker_discord_id IS NOT NULL AND name != '[Pending Pick]'
              ORDER BY picker_discord_id, ${queueOrderSql()}`,
            tournamentId,
        ) as Array<{ id: string; name: string; picker_discord_id: string; rid: number }>;
        const queueMap = new Map<string, AutoPickPlayerQueue>();
        for (const r of queueRows) {
            const q = queueMap.get(r.picker_discord_id) ?? { userId: r.picker_discord_id, rows: [] };
            q.rows.push({ gameId: r.id, name: r.name, rowid: r.rid });
            queueMap.set(r.picker_discord_id, q);
        }

        // Ratings: those of the catalogue game a pick of the name would be
        // linked to (C23), so a name two games share counts as unrated rather
        // than as both added up. Only names with a rated game are looked up.
        const rated = await db.all(
            `SELECT LOWER(gg.name) AS lname FROM global_games gg
              WHERE gg.id IN (SELECT global_game_id FROM global_game_ratings)
                AND LOWER(gg.name) IN (SELECT value FROM json_each(?))
             UNION
             SELECT LOWER(grl.game_name) FROM game_room_game_library grl
              WHERE grl.game_room_id = ? AND grl.global_game_id IN (SELECT global_game_id FROM global_game_ratings)
                AND LOWER(grl.game_name) IN (SELECT value FROM json_each(?))`,
            namesJson, roomId, namesJson,
        ) as Array<{ lname: string }>;
        const ratings = new Map<string, AutoPickRating>();
        for (const { lname } of rated) {
            const link = await catalogueLinkFor({ name: lname, tournamentId, roomId }, db);
            if (!link || link === 'tie') continue;
            // One vote per user: ADR 0035 stores a row per platform, so a
            // user's rows on one table average into one opinion.
            const votes = await db.all(
                `SELECT AVG(r.rating) AS avg_rating,
                        EXISTS (SELECT 1 FROM room_members rm
                                 WHERE rm.room_id = ? AND rm.user_id = r.discord_user_id) AS is_member
                   FROM global_game_ratings r WHERE r.global_game_id = ? GROUP BY r.discord_user_id`,
                roomId, link.id,
            ) as Array<{ avg_rating: number; is_member: number }>;
            if (!votes.length) continue;
            ratings.set(lname, {
                sum: votes.reduce((s, v) => s + v.avg_rating, 0),
                count: votes.length,
                memberLow: !!roomId && votes.some(v => v.is_member && v.avg_rating <= LOW_RATING_MAX),
            });
        }
        const meanRow = await db.get('SELECT AVG(rating) AS m FROM global_game_ratings') as { m: number | null } | undefined;
        const siteMean = typeof meanRow?.m === 'number' ? meanRow.m : DEFAULT_SITE_MEAN;

        // Room reach: distinct players who ever posted on the table in this
        // room (NULL-room Throwdown rows are excluded by the room filter).
        const roomPlayers = new Map<string, number>();
        if (roomId) {
            const rows = await db.all(
                `SELECT LOWER(game_name) AS lname,
                        COUNT(DISTINCT COALESCE(NULLIF(discord_user_id, 'SYSTEM'), LOWER(iscored_username))) AS n
                   FROM score_history
                  WHERE game_room_id = ? AND LOWER(game_name) IN (SELECT value FROM json_each(?))
                  GROUP BY LOWER(game_name)`,
                roomId, namesJson,
            ) as Array<{ lname: string; n: number }>;
            for (const r of rows) roomPlayers.set(r.lname, r.n);
        }

        // Rounds: participation per run, counted the way the tournament
        // boards do (RankingService): tournament attribution + name + the
        // run window — never `score_history.game_id` (sparse on prod).
        const roundRows = await db.all(
            `SELECT g.name, g.start_date,
                    (SELECT COUNT(DISTINCT ${playerKeySql('sh')})
                       FROM score_history sh
                      WHERE sh.submitted_during_tournament_id = g.tournament_id
                        AND LOWER(sh.game_name) = LOWER(g.name)
                        AND ${gameRunWindowSql('sh', 'g')}
                        AND sh.orphaned_at IS NULL) AS participants
               FROM games g
              WHERE g.tournament_id = ? AND g.status IN ('COMPLETED', 'ARCHIVED') AND g.start_date IS NOT NULL`,
            tournamentId,
        ) as Array<{ name: string; start_date: string; participants: number }>;
        const rounds: AutoPickRound[] = roundRows.map(r => ({
            name: r.name, startDate: r.start_date, participants: r.participants ?? 0,
        }));

        const activeRows = await db.all(
            `SELECT name FROM games WHERE tournament_id = ? AND status = 'ACTIVE'`, tournamentId,
        ) as Array<{ name: string }>;

        return {
            queues: [...queueMap.values()],
            ratings,
            siteMean,
            roomPlayers,
            rounds,
            activeNames: new Set(activeRows.map(r => r.name.toLowerCase())),
        };
    }

    /**
     * A51.2 (v2.307.0): the catalogue game a Tier 1 pick's queue rows name,
     * read BEFORE they are consumed. Autopick ranks names; when every linked
     * contributing row names one game it is that game (and the one table they
     * agree on, if any). Rows naming two games of the name: undefined, and the
     * new game links through the usual chain.
     */
    static async contributorsCatalogueGame(
        contributors: AutoPickContributor[] | undefined,
    ): Promise<{ globalGameId: string; vpsTableId: string | null } | undefined> {
        const ids = (contributors ?? []).flatMap(c => c.gameIds);
        if (!ids.length) return undefined;
        const db = await getDatabase();
        const rows = await db.all(
            `SELECT global_game_id, picked_vps_table_id FROM games
              WHERE id IN (${ids.map(() => '?').join(',')}) AND global_game_id IS NOT NULL`,
            ...ids,
        ) as Array<{ global_game_id: string; picked_vps_table_id: string | null }>;
        const games = [...new Set(rows.map(r => r.global_game_id))];
        if (games.length !== 1) return undefined;
        const tables = [...new Set(rows.map(r => r.picked_vps_table_id).filter((t): t is string => !!t))];
        return { globalGameId: games[0]!, vpsTableId: tables.length === 1 ? tables[0]! : null };
    }

    /**
     * Tier 1 consumption: delete every contributing QUEUED row (status
     * guarded, by id). Returns the players whose queues lost a row, so the
     * caller can compact + nudge each the way its own consumption site does.
     * `keepGameId` is the row the site is activating (never deleted).
     */
    static async consumeContributors(
        contributors: AutoPickContributor[] | undefined,
        keepGameId?: string,
    ): Promise<string[]> {
        if (!contributors?.length) return [];
        const db = await getDatabase();
        const affected: string[] = [];
        for (const c of contributors) {
            const ids = c.gameIds.filter(id => id !== keepGameId);
            if (!ids.length) continue;
            const result = await db.run(
                `DELETE FROM games WHERE status = 'QUEUED' AND id IN (${ids.map(() => '?').join(',')})`,
                ...ids,
            );
            if ((result.changes ?? 0) > 0) affected.push(c.userId);
        }
        return affected;
    }

    /** "A, B and C" for a Tier 1 pick, for a Discord embed — resolved labels, "a member" when none. */
    static async queueCredit(contributors: AutoPickContributor[] | undefined): Promise<string> {
        const ids = (contributors ?? []).map(c => c.userId);
        const names = await resolveUserLabels(ids);
        return formatQueueCredit(ids.map(id => escapeMd(names[id] || UNLABELLED_CONTRIBUTOR)));
    }

    /** The `details.autoPick` audit block (raw ids; resolved at read). */
    static auditDetails(ranked: AutoPickResult<{ name: string }>): Record<string, unknown> {
        return {
            tier: ranked.tier,
            points: ranked.points ?? null,
            contributors: (ranked.contributors ?? []).map(c => c.userId),
            tally: ranked.tally,
            weight: Math.round(ranked.weight * 1000) / 1000,
            benchReason: ranked.benchReason ?? null,
            poolSize: ranked.poolSize,
        };
    }
}
