import { getDatabase } from '../database/database.js';
import { logInfo, logError } from '../utils/logger.js';
import { gameRunWindowSql } from '../utils/gameRunWindow.js';

export type RankMethod = 'max_10' | 'average_rank' | 'best_game_papa' | 'best_game_linear';

export interface RankingGroup {
    id: string;
    name: string;
    description: string;
    rank_method: RankMethod;
    best_n: number;
    min_games: number;
    is_active: boolean;
    created_at: string;
    tournament_ids: string[];
    /** v2.9x (ranking-card backgrounds) — nullable pointer into
     *  style_catalogue, presentation-only (never read by computeRankings). */
    bg_style_id: string | null;
    /** has_background flag of the resolved style, joined in for the FE gate
     *  (a style might exist but only carry a header/logo image). Null when
     *  bg_style_id is unset. */
    bg_has_bg: number | null;
    /** Season format (migration 181) — best_game_linear ("Countdown") only: 1st = points_top,
     *  2nd = points_top-1 ... floored at 0. Existing groups default to 100. */
    points_top: number;
    /** true = ARCHIVED games count too (season groups). Default off. */
    include_archived: boolean;
    /** The season tournament that manages this group (its best_n follows the
     *  season's table count), or null for an ordinary group. */
    managed_by_season: { id: string; name: string } | null;
}

export interface OverallRanking {
    rank: number;
    iscored_username: string;
    /** User-chosen global display name; null when unset (FE falls back to iscored_username). */
    display_name?: string | null;
    discord_user_id: string;
    total_points: number;
    games_played: number;
    avatar_hash?: string | null;
    /**
     * v2.74.0 (S24.1) — full avatar URL for Google-linked users. `PlayerAvatar`
     * prefers it over `avatar_hash`.
     */
    avatar_url?: string | null;
    /** Per-game breakdown: game name -> { rank, points } */
    breakdown: Array<{ game_name: string; game_rank: number; points: number }>;
}

/** Points table for Max 10 method */
const MAX_10_POINTS = [100, 80, 65, 50, 40, 30, 20, 15, 10, 5];

export const RANK_METHOD_INFO: Record<RankMethod, { label: string; description: string }> = {
    max_10: {
        label: 'Max 10',
        description: 'Awards points to the top 10 players on each game (1st: 100, 2nd: 80, 3rd: 65, 4th: 50, 5th: 40, 6th: 30, 7th: 20, 8th: 15, 9th: 10, 10th: 5). Best N games count toward total.',
    },
    average_rank: {
        label: 'Average Rank',
        description: 'Ranks players by their average position across all game leaderboards. Lower is better. Players must meet the minimum games threshold to qualify.',
    },
    best_game_papa: {
        label: 'Best Game (PAPA)',
        description: 'Awards points based on rank (1st: 100, 2nd: 90, 3rd: 85, then each subsequent place is 1 point less). Best N games count toward total. Also called Herb format; the same points as iScored.',
    },
    best_game_linear: {
        label: 'Countdown',
        description: "1st = the group's top value, 2nd one less, 3rd two less … floored at 0. Tied scores share the place. Best N games count toward total.",
    },
};

/**
 * B30 (v2.254.0) — overall places are COMPETITION ranks: equal totals share
 * the place and the next distinct total skips past them (1, 2, 3, 3, 5), the
 * rule the per-game placement has followed since migration 181. Takes rows
 * already sorted best-first (either direction: only equality matters) and
 * rewrites `rank` in place; the row order is kept. Returns the same array.
 */
export function assignCompetitionRanks<T extends { rank: number; total_points: number }>(rows: T[]): T[] {
    rows.forEach((row, i) => {
        const prev = rows[i - 1];
        row.rank = prev && Number(prev.total_points) === Number(row.total_points) ? prev.rank : i + 1;
    });
    return rows;
}

export class RankingService {
    /**
     * In-flight ranking computations, keyed by group id — v2.74.0 (S24.3).
     *
     * A recompute is 50-200ms of window-function work. Every viewer who lands
     * on the room page in that window used to start their own; a room with 4
     * ranking groups and a burst of traffic after a maintenance rotation
     * (which flips the watermark for every group at once) multiplied that by
     * the number of concurrent readers. Sharing the promise makes all but the
     * first free. Precedent: `RAImportService.inFlight`.
     */
    private static inFlightCompute = new Map<string, Promise<OverallRanking[]>>();

    /**
     * Get all ranking groups with their tournament IDs.
     */
    static async getAll(gameRoomId?: string): Promise<RankingGroup[]> {
        const db = await getDatabase();
        // LEFT JOIN style_catalogue for bg_has_bg — same shape as
        // LeaderboardService's sc_bg join for games.bg_style_id.
        const groups = gameRoomId
            ? await db.all(
                `SELECT rg.*, sc.has_background as bg_has_bg
                 FROM ranking_groups rg
                 LEFT JOIN style_catalogue sc ON rg.bg_style_id = sc.id
                 WHERE rg.game_room_id = ? ORDER BY rg.name`,
                gameRoomId
            )
            : await db.all(
                `SELECT rg.*, sc.has_background as bg_has_bg
                 FROM ranking_groups rg
                 LEFT JOIN style_catalogue sc ON rg.bg_style_id = sc.id
                 ORDER BY rg.name`
            );
        const result: RankingGroup[] = [];
        for (const g of groups) {
            const tournamentRows = await db.all(
                'SELECT tournament_id FROM ranking_group_tournaments WHERE ranking_group_id = ?',
                g.id
            );
            const season = await db.get(
                'SELECT id, name FROM tournaments WHERE season_ranking_group_id = ? AND season_table_count IS NOT NULL LIMIT 1',
                g.id
            );
            result.push({
                id: g.id,
                name: g.name,
                description: g.description || '',
                rank_method: g.rank_method as RankMethod,
                best_n: g.best_n,
                min_games: g.min_games,
                is_active: !!g.is_active,
                created_at: g.created_at,
                tournament_ids: tournamentRows.map((r: any) => r.tournament_id),
                bg_style_id: g.bg_style_id || null,
                bg_has_bg: g.bg_has_bg ?? null,
                points_top: g.points_top ?? 100,
                include_archived: !!g.include_archived,
                managed_by_season: season ? { id: season.id, name: season.name } : null,
            });
        }
        return result;
    }

    /**
     * Get a single ranking group by ID.
     */
    static async getById(id: string): Promise<RankingGroup | null> {
        const db = await getDatabase();
        const g = await db.get(
            `SELECT rg.*, sc.has_background as bg_has_bg
             FROM ranking_groups rg
             LEFT JOIN style_catalogue sc ON rg.bg_style_id = sc.id
             WHERE rg.id = ?`,
            id
        );
        if (!g) return null;
        const tournamentRows = await db.all(
            'SELECT tournament_id FROM ranking_group_tournaments WHERE ranking_group_id = ?',
            g.id
        );
        const season = await db.get(
            'SELECT id, name FROM tournaments WHERE season_ranking_group_id = ? AND season_table_count IS NOT NULL LIMIT 1',
            g.id
        );
        return {
            id: g.id,
            name: g.name,
            description: g.description || '',
            rank_method: g.rank_method as RankMethod,
            best_n: g.best_n,
            min_games: g.min_games,
            is_active: !!g.is_active,
            created_at: g.created_at,
            tournament_ids: tournamentRows.map((r: any) => r.tournament_id),
            bg_style_id: g.bg_style_id || null,
            bg_has_bg: g.bg_has_bg ?? null,
            points_top: g.points_top ?? 100,
            include_archived: !!g.include_archived,
            managed_by_season: season ? { id: season.id, name: season.name } : null,
        };
    }

    /**
     * Create a new ranking group.
     */
    static async create(data: {
        id: string;
        name: string;
        description?: string;
        rank_method: RankMethod;
        best_n: number;
        min_games: number;
        tournament_ids: string[];
        game_room_id?: string;
        points_top?: number;
        include_archived?: boolean;
    }): Promise<void> {
        const db = await getDatabase();
        await db.run(
            `INSERT INTO ranking_groups (id, name, description, rank_method, best_n, min_games, game_room_id, points_top, include_archived) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            data.id, data.name, data.description || '', data.rank_method, data.best_n, data.min_games, data.game_room_id || null,
            data.points_top ?? 100, data.include_archived ? 1 : 0
        );
        for (const tid of data.tournament_ids) {
            await db.run(
                'INSERT INTO ranking_group_tournaments (ranking_group_id, tournament_id) VALUES (?, ?)',
                data.id, tid
            );
        }
        logInfo(`Created ranking group: ${data.name} (${data.rank_method}, ${data.tournament_ids.length} tournaments)`);
    }

    /**
     * Update an existing ranking group.
     */
    static async update(id: string, data: {
        name: string;
        description?: string;
        rank_method: RankMethod;
        best_n: number;
        min_games: number;
        tournament_ids: string[];
        /** Omitted = keep the stored value (pre-season callers send neither). */
        points_top?: number;
        include_archived?: boolean;
    }): Promise<void> {
        const db = await getDatabase();
        // A season-managed group keeps best_n locked to the season's table
        // count (plan §8.4) — the season edit is its one writer. The scoring
        // (rank_method, points_top) is the group's own, edited here like any
        // other group (v2.161.1).
        const season = await db.get(
            'SELECT season_table_count FROM tournaments WHERE season_ranking_group_id = ? AND season_table_count IS NOT NULL LIMIT 1',
            id
        );
        if (season) {
            data = { ...data, best_n: season.season_table_count };
        }
        await db.run(
            `UPDATE ranking_groups SET name = ?, description = ?, rank_method = ?, best_n = ?, min_games = ?,
                    points_top = COALESCE(?, points_top), include_archived = COALESCE(?, include_archived)
             WHERE id = ?`,
            data.name, data.description || '', data.rank_method, data.best_n, data.min_games,
            data.points_top ?? null,
            data.include_archived === undefined ? null : (data.include_archived ? 1 : 0),
            id
        );
        // Replace tournament associations
        await db.run('DELETE FROM ranking_group_tournaments WHERE ranking_group_id = ?', id);
        for (const tid of data.tournament_ids) {
            await db.run(
                'INSERT INTO ranking_group_tournaments (ranking_group_id, tournament_id) VALUES (?, ?)',
                id, tid
            );
        }
        // Invalidate cache
        await db.run('DELETE FROM ranking_groups_cache WHERE ranking_group_id = ?', id);
        logInfo(`Updated ranking group: ${data.name}`);
    }

    /**
     * Delete a ranking group.
     */
    static async delete(id: string): Promise<void> {
        const db = await getDatabase();
        await db.run('DELETE FROM ranking_groups WHERE id = ?', id);
        logInfo(`Deleted ranking group: ${id}`);
    }

    /**
     * Toggle active status.
     */
    static async setActive(id: string, active: boolean): Promise<void> {
        const db = await getDatabase();
        await db.run('UPDATE ranking_groups SET is_active = ? WHERE id = ?', active ? 1 : 0, id);
    }

    /**
     * Set (or clear, when styleId is null) the background-image style for a
     * ranking group's card. Presentation-only — deliberately does NOT touch
     * `ranking_groups_cache` or call invalidate()/computeRankings(). Unlike
     * `update()` (which changes rank_method/tournament_ids/best_n/min_games —
     * inputs computeRankings actually consumes, so it must invalidate), a
     * background image never feeds computeDataWatermark or computeRankings;
     * bouncing the cache here would just force a needless recompute on the
     * next read for a change nobody's ranking numbers depend on.
     */
    static async setBgStyle(id: string, styleId: string | null): Promise<{ ok: boolean; error?: string }> {
        const db = await getDatabase();
        if (styleId) {
            const style = await db.get('SELECT id, has_background FROM style_catalogue WHERE id = ?', styleId);
            if (!style) return { ok: false, error: 'Style not found' };
            if (!style.has_background) return { ok: false, error: 'This style does not have a background image' };
        }
        const result = await db.run('UPDATE ranking_groups SET bg_style_id = ? WHERE id = ?', styleId, id);
        if ((result.changes ?? 0) === 0) return { ok: false, error: 'Ranking group not found' };
        logInfo(`Ranking group ${id} background style ${styleId ? `set to ${styleId}` : 'cleared'}`);
        return { ok: true };
    }

    /**
     * Compute overall rankings for a group.
     */
    static async computeRankings(groupId: string, precomputedWatermark?: string): Promise<OverallRanking[]> {
        const group = await this.getById(groupId);
        if (!group || group.tournament_ids.length === 0) return [];

        const db = await getDatabase();
        const placeholders = group.tournament_ids.map(() => '?').join(',');
        const statusList = this.eligibleStatusSql(group);

        // v2.13.12 — source from score_history (the per-event log), not
        // submissions (the best-ever-per-game cache). Filter by
        // submitted_during_tournament_id matching the game's owning tournament,
        // so only scores submitted DURING the active tournament window count.
        //
        // Why: submissions.game_id can be set by community/freeplay submission
        // paths even when the player never entered the tournament flow. Those
        // rows have score_history.submitted_during_tournament_id = NULL and
        // source = 'community'. Pre-v2.13.12, the rankings query treated them
        // as tournament scores because submissions.game_id matched. See the
        // mekelburgj/Black Rose case 2026-05-23. score_history is the
        // authoritative tournament-window record, mirroring the pattern in
        // LeaderboardService.recalculate.
        //
        // Per-row deletes naturally fall out — admin/self delete drops the
        // score_history row, so it no longer contributes here.
        //
        // Multi-alias collapse: PARTITION BY (game_id, COALESCE(submitted_by_user_id,
        // 'iscored:' || LOWER(iscored_username))) — a Discord user with multiple
        // iScored aliases gets one row per game; pure-anon submissions still
        // partition per-name (consistent with LeaderboardService).
        const rows = await db.all(`
            SELECT
                best.game_id,
                best.game_name,
                best.iscored_username,
                best.discord_user_id,
                best.submitted_by_user_id,
                best.score
            FROM (
                SELECT
                    g.id AS game_id,
                    g.name AS game_name,
                    sh.iscored_username,
                    sh.discord_user_id,
                    sh.submitted_by_user_id,
                    sh.score,
                    ROW_NUMBER() OVER (
                        PARTITION BY g.id, COALESCE(sh.submitted_by_user_id, 'iscored:' || LOWER(sh.iscored_username))
                        ORDER BY sh.score DESC, sh.created_at ASC
                    ) AS rn
                FROM games g
                /* v2.104.2 -- name+attribution join, NOT sh.game_id (owner
                   field report: ticker empty despite 18 UAT scores).
                   score_history.game_id is a transient pointer: web
                   submissions write it NULL (CommunityScoreService passes no
                   gameId) and rotations/unpins NULL it later -- the old join
                   silently dropped every web-submitted score, masked for
                   months because iScored-synced rows DO carry game_id. Same
                   doctrine as LeaderboardService/RoomScoresService (v2.75.1):
                   match on tournament attribution + game name. */
                JOIN score_history sh
                  ON sh.submitted_during_tournament_id = g.tournament_id
                 AND LOWER(sh.game_name) = LOWER(g.name)
                 /* v2.172.0 -- and only THIS run of the table: a table the
                    tournament ran twice must not score either run off the
                    other's scores (gameRunWindow.ts). */
                 AND ${gameRunWindowSql('sh', 'g')}
                WHERE g.tournament_id IN (${placeholders})
                  AND g.status IN (${statusList})
                  AND sh.orphaned_at IS NULL
            ) best
            WHERE best.rn = 1
            ORDER BY best.game_id, best.score DESC, best.iscored_username
        `, ...group.tournament_ids);

        if (rows.length === 0) {
            // Still write an empty cache so the watermark can short-circuit
            // subsequent reads until the underlying data changes.
            const watermark = await this.computeDataWatermark(group);
            await db.run(
                `INSERT OR REPLACE INTO ranking_groups_cache (ranking_group_id, rankings, generated_at, data_watermark) VALUES (?, ?, ?, ?)`,
                groupId, '[]', new Date().toISOString(), watermark
            );
            return [];
        }

        // Group rows by game_id and assign per-game ranks. Rows are already
        // ordered by (game_id, score DESC) so rank is just position-within-game.
        const gameRankings = new Map<string, Array<{
            game_name: string;
            iscored_username: string;
            discord_user_id: string;
            submitted_by_user_id: string | null;
            score: number;
            rank: number;
        }>>();

        // Season format (migration 181): per-game placement is COMPETITION
        // rank (SQL RANK() semantics), not row position — tied scores share
        // the place and both receive the higher points (1st, 1st, 3rd).
        // Breaking a pinball tie alphabetically is indefensible. Deliberate,
        // global change (CHANGELOG notes it). The ROW_NUMBER() in the SQL
        // above is the best-per-player dedup and stays as it is.
        for (const row of rows) {
            let list = gameRankings.get(row.game_id);
            if (!list) {
                list = [];
                gameRankings.set(row.game_id, list);
            }
            const prev = list[list.length - 1];
            const rank = prev && Number(prev.score) === Number(row.score) ? prev.rank : list.length + 1;
            list.push({
                game_name: row.game_name,
                iscored_username: row.iscored_username || 'Unknown',
                discord_user_id: row.discord_user_id || '',
                submitted_by_user_id: row.submitted_by_user_id || null,
                score: row.score,
                rank,
            });
        }

        // Aggregate per player. Key matches the SQL PARTITION so each player
        // gets exactly one entry per game (multi-alias collapsed).
        const playerData = new Map<string, {
            iscored_username: string;
            discord_user_id: string;
            games: Array<{ game_name: string; game_rank: number; points: number }>;
        }>();

        for (const [, rankings] of gameRankings) {
            const totalPlayers = rankings.length;
            for (const entry of rankings) {
                const key = entry.submitted_by_user_id ?? `iscored:${entry.iscored_username.toLowerCase()}`;
                if (!playerData.has(key)) {
                    playerData.set(key, {
                        iscored_username: entry.iscored_username,
                        discord_user_id: entry.discord_user_id,
                        games: [],
                    });
                }
                const player = playerData.get(key)!;
                // Prefer real discord ID over synthetic ones (SYSTEM/COMMUNITY/ANON).
                const isSynthetic = (id: string) => !id || id === 'SYSTEM' || id === 'COMMUNITY' || id === 'ANON';
                if (isSynthetic(player.discord_user_id) && !isSynthetic(entry.discord_user_id)) {
                    player.discord_user_id = entry.discord_user_id;
                }

                const points = this.calculatePoints(group.rank_method, entry.rank, totalPlayers, group.points_top);
                player.games.push({
                    game_name: entry.game_name,
                    game_rank: entry.rank,
                    points,
                });
            }
        }

        // Batch-load avatar hashes for all known discord user IDs
        const isSyntheticId = (id: string) => !id || id === 'SYSTEM' || id === 'COMMUNITY' || id === 'ANON';
        // v2.0.1: username fallback is only valid for iScored-synced scores
        // (legitimate attribution of a sync score to a known Discord user).
        // COMMUNITY/ANON/SYSTEM must NOT fall back — those are truly anonymous
        // and the fallback leaks the real user's avatar when the typed name
        // happens to match a user_mapping. See v2.0.0 F.20 regression.
        const canUseUsernameFallback = (id: string) => !!id && id.startsWith('iscored:');
        const discordIds = [...new Set(
            [...playerData.values()]
                .map(p => p.discord_user_id)
                .filter(id => !isSyntheticId(id))
        )];
        // Pull avatar + display_name from user_profiles (keyed by discord_user_id).
        // v2.74.0 (S24.1): `avatar_url` joins the projection so Google-linked
        // users' avatars render on ranking cards too (they previously fell back
        // to initials because only the Discord hash was ever selected).
        const avatarMap = new Map<string, string>(); // keyed by discord_user_id
        const avatarUrlMap = new Map<string, string>(); // keyed by discord_user_id
        const displayNameMap = new Map<string, string>(); // keyed by discord_user_id
        if (discordIds.length > 0) {
            const ph = discordIds.map(() => '?').join(',');
            const profileRows = await db.all(
                `SELECT discord_user_id, display_name, avatar_hash, avatar_url FROM user_profiles WHERE discord_user_id IN (${ph})`,
                ...discordIds
            );
            for (const row of profileRows) {
                if (row.avatar_hash) avatarMap.set(row.discord_user_id, row.avatar_hash);
                if (row.avatar_url) avatarUrlMap.set(row.discord_user_id, row.avatar_url);
                if (row.display_name) displayNameMap.set(row.discord_user_id, row.display_name);
            }
        }
        // iScored-synced fallback: resolve iscored_username → discord_user_id via
        // user_mappings, then JOIN to user_profiles for the avatar + display_name.
        const usernamesFallback = [...playerData.values()]
            .filter(p => canUseUsernameFallback(p.discord_user_id))
            .map(p => p.iscored_username.toLowerCase());
        const userAvatarMap = new Map<string, { discord_user_id: string; avatar_hash: string; avatar_url: string | null; display_name: string | null }>();
        if (usernamesFallback.length > 0) {
            const ph2 = usernamesFallback.map(() => '?').join(',');
            const rows2 = await db.all(
                `SELECT um.iscored_username, um.discord_user_id, up.avatar_hash, up.avatar_url, up.display_name
                 FROM user_mappings um
                 LEFT JOIN user_profiles up ON up.discord_user_id = um.discord_user_id
                 WHERE LOWER(um.iscored_username) IN (${ph2})`,
                ...usernamesFallback
            );
            for (const row of rows2) {
                userAvatarMap.set(row.iscored_username.toLowerCase(), {
                    discord_user_id: row.discord_user_id,
                    avatar_hash: row.avatar_hash || '',
                    avatar_url: row.avatar_url || null,
                    display_name: row.display_name || null,
                });
            }
        }

        // Now compute total scores
        const results: OverallRanking[] = [];
        for (const [, player] of playerData) {
            const gamesPlayed = player.games.length;
            // Resolve avatar + display_name: try discord_user_id first, then username fallback
            let resolvedDiscordId = player.discord_user_id;
            let resolvedAvatar: string | null = avatarMap.get(player.discord_user_id) || null;
            let resolvedAvatarUrl: string | null = avatarUrlMap.get(player.discord_user_id) || null;
            let resolvedDisplayName: string | null = displayNameMap.get(player.discord_user_id) || null;
            if (!resolvedAvatar || !resolvedAvatarUrl || !resolvedDisplayName) {
                const fb = userAvatarMap.get(player.iscored_username.toLowerCase());
                if (fb) {
                    if (!resolvedAvatar && fb.avatar_hash) resolvedAvatar = fb.avatar_hash;
                    if (!resolvedAvatarUrl && fb.avatar_url) resolvedAvatarUrl = fb.avatar_url;
                    if (!resolvedDisplayName && fb.display_name) resolvedDisplayName = fb.display_name;
                    if (isSyntheticId(resolvedDiscordId)) resolvedDiscordId = fb.discord_user_id;
                }
            }

            if (group.rank_method === 'average_rank') {
                // Average rank: need min_games to qualify
                if (gamesPlayed < group.min_games) continue;
                // Take best N ranks (lowest ranks = best)
                const sorted = [...player.games].sort((a, b) => a.game_rank - b.game_rank);
                const bestGames = sorted.slice(0, group.best_n);
                const avgRank = bestGames.reduce((sum, g) => sum + g.game_rank, 0) / bestGames.length;
                results.push({
                    rank: 0, // assigned after sorting
                    iscored_username: player.iscored_username,
                    display_name: resolvedDisplayName,
                    discord_user_id: resolvedDiscordId,
                    total_points: Math.round(avgRank * 100) / 100, // 2 decimal places
                    games_played: gamesPlayed,
                    avatar_hash: resolvedAvatar,
                    avatar_url: resolvedAvatarUrl,
                    breakdown: bestGames,
                });
            } else {
                // Points-based: take best N point totals
                const sorted = [...player.games].sort((a, b) => b.points - a.points);
                const bestGames = sorted.slice(0, group.best_n);
                const totalPoints = bestGames.reduce((sum, g) => sum + g.points, 0);
                results.push({
                    rank: 0,
                    iscored_username: player.iscored_username,
                    display_name: resolvedDisplayName,
                    discord_user_id: resolvedDiscordId,
                    total_points: totalPoints,
                    games_played: gamesPlayed,
                    avatar_hash: resolvedAvatar,
                    avatar_url: resolvedAvatarUrl,
                    breakdown: bestGames,
                });
            }
        }

        // Sort: for average_rank, lower is better; for points methods, higher is better
        if (group.rank_method === 'average_rank') {
            results.sort((a, b) => a.total_points - b.total_points);
        } else {
            results.sort((a, b) => b.total_points - a.total_points);
        }

        assignCompetitionRanks(results);

        // Cache results with a snapshot of the data watermark. Subsequent
        // reads compare the live watermark to this snapshot and invalidate
        // automatically if anything changed — score insert/delete, game
        // status flip, eligible-game set change, etc.
        // Reuse the watermark getRankings already computed on a cache miss (S1)
        // — otherwise this is the second computeDataWatermark round-trip per miss.
        const watermark = precomputedWatermark ?? await this.computeDataWatermark(group);
        await db.run(
            `INSERT OR REPLACE INTO ranking_groups_cache (ranking_group_id, rankings, generated_at, data_watermark) VALUES (?, ?, ?, ?)`,
            groupId, JSON.stringify(results), new Date().toISOString(), watermark
        );

        logInfo(`Computed rankings for group "${group.name}": ${results.length} players`);
        return results;
    }

    /**
     * Get cached rankings, validating freshness against the current data
     * watermark. If the underlying data (score counts, game eligibility, etc.)
     * has changed since the cache was last written, the cache is silently
     * recomputed. Score-mutation code paths therefore don't need to remember
     * to call invalidate() — the data tells us when the cache is stale.
     *
     * The watermark query is sub-10ms over indexed columns; the recompute is
     * 50-200ms. Net savings: ~95% when nothing has changed (the common case).
     */
    static async getRankings(groupId: string): Promise<OverallRanking[]> {
        const db = await getDatabase();
        const cached = await db.get(
            'SELECT rankings, data_watermark FROM ranking_groups_cache WHERE ranking_group_id = ?',
            groupId,
        );
        let freshWatermark: string | undefined;
        if (cached && cached.data_watermark) {
            const group = await this.getById(groupId);
            if (group) {
                const currentWatermark = await this.computeDataWatermark(group);
                if (currentWatermark === cached.data_watermark) {
                    // B30 — re-ranked on read: a cache written before 2.254.0
                    // holds row-position ranks, and a finished season's data
                    // never changes, so its cache would never be rewritten.
                    return assignCompetitionRanks(JSON.parse(cached.rankings));
                }
                // Watermark mismatch — reuse the just-computed watermark so the
                // recompute below doesn't compute it a second time (S1).
                freshWatermark = currentWatermark;
            }
        }
        // S24.3 — dedup concurrent cold reads of the same group. Note the
        // watermark check above stays OUTSIDE the dedup: it is the sub-10ms
        // fast path and must run per caller, or a reader arriving just after a
        // recompute finished would join a stale in-flight promise.
        const existing = this.inFlightCompute.get(groupId);
        if (existing) return existing;
        const run = this.computeRankings(groupId, freshWatermark)
            .finally(() => { this.inFlightCompute.delete(groupId); });
        this.inFlightCompute.set(groupId, run);
        return run;
    }

    /**
     * Cheap fingerprint of the data state that ranking computation depends on.
     * Any change to (eligible games, score rows, score values, game status
     * transitions, game start/end timestamps) flips the watermark and forces
     * the next read to recompute.
     *
     * Composition:
     *   - eligible_games: COUNT of games in this group's tournaments where
     *     status IN ('ACTIVE', 'COMPLETED'). Drops when maintenance hides a
     *     game; rises when a new game activates.
     *   - score_count: COUNT of non-orphaned score_history rows tied to this
     *     group's tournament windows (submitted_during_tournament_id IN ...).
     *     Changes on insert / delete / orphan. v2.13.12 — was sourced from
     *     submissions; switched to score_history to match the rankings query
     *     itself, so per-row score_history deletes correctly invalidate.
     *   - score_sum: SUM of those scores. Changes on insert (sum rises),
     *     delete (sum drops). The only mutation it can't detect is an upsert
     *     that lands the same value as before — which is a no-op anyway.
     *   - max_game_end: latest end_date across this group's games. Captures
     *     status flips to COMPLETED.
     *   - max_game_start: latest start_date. Captures status flips to ACTIVE
     *     (auto-pick, manual activate, queue rotation).
     *
     * What's deliberately NOT in the watermark: user_profiles changes
     * (display_name / avatar_hash). Display name lag in cached rankings is
     * acceptable; including it would require a JOIN per read for negligible
     * UX benefit. RankingGroup config changes ARE handled — `update()` calls
     * `invalidate()` directly, since config edits aren't reflected in the
     * data layer.
     *
     * Backward-compat note: v2.13.12 changes the watermark source table from
     * submissions to score_history. Old cached watermarks will mismatch the
     * new formula on the first read after deploy, triggering an automatic
     * recompute. No manual invalidation needed.
     */
    private static async computeDataWatermark(group: RankingGroup): Promise<string> {
        if (group.tournament_ids.length === 0) {
            return '0:0:0::';
        }
        const db = await getDatabase();
        const placeholders = group.tournament_ids.map(() => '?').join(',');
        const statusList = this.eligibleStatusSql(group);
        // One round-trip. Backed by idx_games_tournament_id and the covering
        // idx_score_history_tournament (submitted_during_tournament_id,
        // orphaned_at, score) added in migration 103 — the COUNT/SUM are
        // index-only, keeping this in the single-millisecond range.
        const row = await db.get(`
            SELECT
                (SELECT COUNT(*) FROM games
                 WHERE tournament_id IN (${placeholders})
                   AND status IN (${statusList})) AS eligible_games,
                (SELECT COUNT(*) FROM score_history
                 WHERE orphaned_at IS NULL
                   AND submitted_during_tournament_id IN (${placeholders})) AS score_count,
                (SELECT COALESCE(SUM(score), 0) FROM score_history
                 WHERE orphaned_at IS NULL
                   AND submitted_during_tournament_id IN (${placeholders})) AS score_sum,
                (SELECT COALESCE(MAX(end_date), '') FROM games
                 WHERE tournament_id IN (${placeholders})) AS max_game_end,
                (SELECT COALESCE(MAX(start_date), '') FROM games
                 WHERE tournament_id IN (${placeholders})) AS max_game_start
        `, ...group.tournament_ids, ...group.tournament_ids, ...group.tournament_ids,
           ...group.tournament_ids, ...group.tournament_ids);

        // 'nk1' formula-version prefix (v2.104.2): the name-keyed join fix
        // shipped AFTER broken-empty results were cached WITH watermarks that
        // match current data — a value-only watermark would short-circuit to
        // the cached emptiness forever. Version-tagging the formula mismatches
        // every pre-fix watermark exactly once, forcing one recompute per
        // group (the v2.13.12 precedent, see the doc comment above).
        return ['nk1',
            row?.eligible_games ?? 0,
            row?.score_count ?? 0,
            row?.score_sum ?? 0,
            row?.max_game_end ?? '',
            row?.max_game_start ?? '',
        ].join(':');
    }

    /**
     * Invalidate cache for a specific group (call after score changes).
     */
    static async invalidate(groupId: string): Promise<void> {
        const db = await getDatabase();
        await db.run('DELETE FROM ranking_groups_cache WHERE ranking_group_id = ?', groupId);
    }

    /**
     * Invalidate all ranking group caches.
     */
    static async invalidateAll(): Promise<void> {
        const db = await getDatabase();
        await db.run('DELETE FROM ranking_groups_cache');
    }

    /**
     * Get all active ranking groups with their computed rankings (for public display).
     *
     * v2.31.0 — each `group` also carries `tournaments` (id/name/type) for the
     * underlying tournaments so the FE can render colored tournament-name chips
     * on the ranking card. Additive only: sourced from `ranking_group_tournaments`
     * + `tournaments`, one query per group alongside the existing tournament_ids
     * lookup in getAll() (small N either way).
     */
    static async getActiveWithRankings(gameRoomId?: string): Promise<Array<{
        group: RankingGroup & { tournaments: { id: string; name: string; type: string }[] };
        rankings: OverallRanking[];
    }>> {
        const groups = await this.getAll(gameRoomId);
        const active = groups.filter(g => g.is_active);
        const db = await getDatabase();
        const results = [];
        for (const group of active) {
            const rankings = await this.getRankings(group.id);
            let tournaments: { id: string; name: string; type: string }[] = [];
            if (group.tournament_ids.length > 0) {
                const placeholders = group.tournament_ids.map(() => '?').join(',');
                tournaments = await db.all(
                    `SELECT id, name, type FROM tournaments WHERE id IN (${placeholders})`,
                    ...group.tournament_ids
                );
            }
            results.push({ group: { ...group, tournaments }, rankings });
        }
        return results;
    }

    /**
     * Game statuses that count toward a group. `include_archived` (season
     * groups) adds ARCHIVED, because cleanup archives completed tables and a
     * season's early weeks must not silently vanish from the standings.
     * A fixed literal list — never user input.
     */
    private static eligibleStatusSql(group: Pick<RankingGroup, 'include_archived'>): string {
        return group.include_archived ? `'ACTIVE','COMPLETED','ARCHIVED'` : `'ACTIVE','COMPLETED'`;
    }

    /**
     * Calculate points for a given rank using the specified method.
     * `pointsTop` is only read by best_game_linear (default 100).
     */
    static calculatePoints(method: RankMethod, rank: number, _totalPlayers: number, pointsTop = 100): number {
        switch (method) {
            case 'max_10':
                // Only top 10 get points
                if (rank > 10) return 0;
                return MAX_10_POINTS[rank - 1] ?? 0;

            case 'best_game_papa':
                // 1st: 100, 2nd: 90, 3rd: 85, then -1 per place
                if (rank === 1) return 100;
                if (rank === 2) return 90;
                if (rank === 3) return 85;
                // 4th: 84, 5th: 83, etc.
                const papaPoints = 85 - (rank - 3);
                return Math.max(papaPoints, 0);

            case 'best_game_linear':
                // 1st: points_top, 2nd: points_top-1 ... floored at 0
                // (points_top defaults to 100 — existing groups unchanged).
                const linearPoints = pointsTop + 1 - rank;
                return Math.max(linearPoints, 0);

            case 'average_rank':
                // For average rank, we use the rank itself (not points)
                return rank;

            default:
                return 0;
        }
    }
}
