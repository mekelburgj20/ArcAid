import { createHash } from 'crypto';
import { getDatabase } from '../database/database.js';
import { logError, logInfo } from '../utils/logger.js';
import { deleteScorePhotoFiles } from '../utils/scorePhotoCleanup.js';
import { gameRunWindowSql } from '../utils/gameRunWindow.js';
import { ScoreHistoryService, type DeletableScoreRow } from './ScoreHistoryService.js';

/**
 * B22 - delete every score of one table in one room, as one action: the
 * "Also delete every score" box on Remove game, and "Remove this table" on a
 * Room Scores card whose game is already gone.
 *
 * WHICH SCORES (the rule is also one line in `scores-identity.md`):
 * - Remove game: the rows stamped with this game, plus the unstamped rows
 *   (web scores carry no game id) of this name from ITS tournament and ITS run
 *   of the table (`gameRunWindowSql`), unless they name another catalogue game.
 * - A name-only table (no game in the room has the name): every row of the
 *   name that belongs to no game.
 * Everything else of the name stays and is counted as `kept`: other
 * tournaments, earlier and later runs, pinned and free play.
 *
 * HOW: one `ScoreHistoryService.deleteEvent` per row, never a transaction (the
 * database handle is shared, so a long one would hold up, and roll back, other
 * people's writes). Rows go one at a time and the first failure stops it.
 */

export interface RemovalTarget { gameId?: string; name?: string }

export interface RemovalCounts {
    scores: number;
    players: number;
    photos: number;
    globalCopies: number;
}

export interface RemovalPreview extends RemovalCounts {
    gameName: string;
    /** Scores of this name in the room that stay. */
    kept: number;
    /** Older typed entries with no score row, which only the Stats page still counts. */
    statsOnly: number;
    /** Name-only tables: the tournaments these scores were played in (null = one that was deleted). */
    tournaments: Array<string | null>;
    /** More than one catalogue game goes by this name here: what each is called. */
    sharedBy: string[];
    /** Sent back with the delete, which refuses when anything that would go has changed since. */
    check: string;
}

/** Nothing was deleted: the table is not there (404), or what would go is not what was shown (409). */
export class RemovalRefusedError extends Error {
    constructor(public readonly status: 404 | 409, message: string) { super(message); }
}

/** It stopped part way: `deleted` of `total` scores are gone, the rest are untouched. */
export class RemovalStoppedError extends Error {
    constructor(public readonly deleted: number, public readonly total: number) {
        super(deleted < total
            ? `Something went wrong and it stopped: ${deleted.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} scores were deleted, `
                + 'the rest are still there. Open this again to delete the rest.'
            : 'The scores were deleted, but something went wrong tidying up after them: old Stats entries or Lobby lines may still be there.');
    }
}

type Row = DeletableScoreRow & { global_game_id: string | null; mine: number; tournament_name: string | null };

interface Plan {
    preview: RemovalPreview;
    game: { id: string; iscored_id: string | null } | null;
    roomId: string;
    rows: Row[];
    /** Rows whose Global copy or photo is also a kept score's. */
    keepGlobal: Set<number>;
    keptPhotos: Set<string>;
    submissions: Array<{ id: string; photo_url: string | null }>;
    communityIds: number[];
    feedIds: number[];
    /** Nothing of the name is left in the room afterwards. */
    clearsName: boolean;
}

/** Lobby lines that announce one score (`LobbyFeedGenerator`). */
const SCORE_LINES = new Set(['score_posted', 'new_high_score', 'rank_change', 'friend_score']);

const running = new Set<string>();

const lower = (s: string | null | undefined) => (s ?? '').toLowerCase();
const playerOf = (r: Pick<DeletableScoreRow, 'submitted_by_user_id' | 'iscored_username'>) =>
    r.submitted_by_user_id || `iscored:${lower(r.iscored_username)}`;

/** "12 scores by 4 players, 2 photos, 3 Global Scoreboard copies" for the activity row. */
export function removalCountsText(c: RemovalCounts): string {
    const n = (v: number, one: string, many: string) => `${v.toLocaleString('en-US')} ${v === 1 ? one : many}`;
    return [
        `${n(c.scores, 'score', 'scores')} by ${n(c.players, 'player', 'players')}`,
        ...(c.photos ? [n(c.photos, 'photo', 'photos')] : []),
        ...(c.globalCopies ? [n(c.globalCopies, 'Global Scoreboard copy', 'Global Scoreboard copies')] : []),
    ].join(', ');
}

export class TableScoreRemovalService {
    /** What would go, exactly. Null when the room has no such table. */
    static async preview(roomId: string, target: RemovalTarget): Promise<RemovalPreview | null> {
        return (await this.plan(roomId, target))?.preview ?? null;
    }

    private static async plan(roomId: string, target: RemovalTarget): Promise<Plan | null> {
        const db = await getDatabase();
        const game = target.gameId
            ? await db.get<{ id: string; name: string; iscored_id: string | null }>(
                `SELECT g.id, g.name, g.iscored_id FROM games g JOIN tournaments t ON t.id = g.tournament_id
                 WHERE g.id = ? AND t.game_room_id = ?`, target.gameId, roomId)
            : null;
        if (target.gameId && !game) return null;
        const name = game?.name ?? target.name ?? '';
        const gamesOfName = (await db.get<{ n: number }>(
            `SELECT COUNT(*) AS n FROM games g LEFT JOIN tournaments t ON t.id = g.tournament_id
             WHERE COALESCE(g.game_room_id, t.game_room_id) = ? AND LOWER(g.name) = LOWER(?)`, roomId, name))!.n;
        // A name some game of the room still has is never a name-only table.
        if (!game && gamesOfName > 0) return null;

        const columns = `sh.id, sh.game_room_id, sh.game_id, sh.game_name, sh.iscored_username, sh.score, sh.source,
            sh.submitted_by_user_id, sh.photo_url, sh.submitted_during_tournament_id, sh.created_at,
            sh.discord_user_id, sh.global_game_id, st.name AS tournament_name`;
        const all = game
            ? await db.all<Row[]>(
                `SELECT ${columns}, CASE WHEN sh.game_id = g.id OR (
                        sh.game_id IS NULL
                        AND sh.submitted_during_tournament_id = g.tournament_id
                        AND (sh.global_game_id IS NULL OR g.global_game_id IS NULL OR sh.global_game_id = g.global_game_id)
                        AND ${gameRunWindowSql('sh', 'g')}
                        -- A run with no start date cannot be told from another run.
                        AND (g.start_date IS NOT NULL OR NOT EXISTS (
                            SELECT 1 FROM games other WHERE other.tournament_id = g.tournament_id
                              AND LOWER(other.name) = LOWER(g.name) AND other.id <> g.id))
                    ) THEN 1 ELSE 0 END AS mine
                 FROM games g
                 JOIN score_history sh ON sh.game_room_id = ? AND sh.orphaned_at IS NULL
                    AND (sh.game_id = g.id OR LOWER(sh.game_name) = LOWER(g.name))
                 LEFT JOIN tournaments st ON st.id = sh.submitted_during_tournament_id
                 WHERE g.id = ? ORDER BY sh.id`, roomId, game.id)
            : await db.all<Row[]>(
                `SELECT ${columns}, CASE WHEN sh.game_id IS NULL THEN 1 ELSE 0 END AS mine
                 FROM score_history sh LEFT JOIN tournaments st ON st.id = sh.submitted_during_tournament_id
                 WHERE sh.game_room_id = ? AND sh.orphaned_at IS NULL AND LOWER(sh.game_name) = LOWER(?)
                 ORDER BY sh.id`, roomId, name);
        // `deleteEvent` finds the game of an unstamped row by name; say which one it is.
        const rows = all.filter(r => r.mine).map(r => ({ ...r, game_id: game?.id ?? null }));
        const kept = all.filter(r => !r.mine);
        if (!game && rows.length === 0) return null;

        // One play can stand on two tournaments' boards with one Global copy
        // (and one photo) between them. What a kept score still uses, stays.
        const playKey = (r: Row) => `${r.submitted_by_user_id}|${lower(r.iscored_username)}|${r.score}`;
        const keptPlays = new Map<string, Array<string | null>>();
        for (const r of kept) keptPlays.set(playKey(r), [...(keptPlays.get(playKey(r)) ?? []), r.global_game_id]);
        const keptPhotos = new Set(kept.map(r => r.photo_url).filter((p): p is string => !!p));

        const gameLink = game
            ? (await db.get<{ global_game_id: string | null }>('SELECT global_game_id FROM games WHERE id = ?', game.id))?.global_game_id ?? null
            : null;
        const keepGlobal = new Set<number>();
        const globalIds = new Set<string>();
        for (const r of rows) {
            const link = r.global_game_id ?? gameLink;
            // With no catalogue game known, a match could be another table's copy.
            if (!link || keptPlays.get(playKey(r))?.some(k => k === null || k === link)) { keepGlobal.add(r.id); continue; }
            const id = await ScoreHistoryService.findFannedOutGlobalScoreId(r);
            if (id) globalIds.add(id);
        }

        // Remove game keeps a player's `submissions` row, unlinked; here they go too.
        // A name-only table's are found through the removals the rotation log holds.
        const submissions = game
            ? await db.all<Array<{ id: string; photo_url: string | null; iscored_username: string; submitted_by_user_id: string | null }>>(
                'SELECT id, photo_url, iscored_username, submitted_by_user_id FROM submissions WHERE game_id = ? AND orphaned_at IS NULL', game.id)
            : await db.all<Array<{ id: string; photo_url: string | null; iscored_username: string; submitted_by_user_id: string | null }>>(
                `SELECT s.id, s.photo_url, s.iscored_username, s.submitted_by_user_id
                 FROM (SELECT DISTINCT game_id FROM rotation_events
                       WHERE game_room_id = ? AND event_type = 'game_deleted' AND LOWER(game_name) = LOWER(?) AND game_id IS NOT NULL) gone
                 JOIN submissions s ON s.id >= gone.game_id || '-' AND s.id < gone.game_id || '.'
                 WHERE s.game_id IS NULL AND s.orphaned_at IS NULL`, roomId, name);
        const names = new Set(rows.map(r => lower(r.iscored_username)));
        const subsOnly = submissions.filter(s => !names.has(lower(s.iscored_username)));

        const clearsName = kept.length === 0 && gamesOfName <= (game ? 1 : 0);
        const communityIds = clearsName
            ? (await db.all<Array<{ id: number }>>(
                `SELECT id FROM community_scores
                 WHERE game_room_id = ? AND LOWER(game_name) = LOWER(?) AND orphaned_at IS NULL ORDER BY id`, roomId, name)).map(r => r.id)
            : [];

        const feed = await db.all<Array<{ id: number; type: string; source: string; player_id: string | null; metadata: string | null }>>(
            `SELECT id, type, source, player_id, metadata FROM lobby_feed_events
             WHERE game_room_id = ? AND LOWER(game_name) = LOWER(?)`, roomId, name);
        const lineKeys = (r: Row) => [r.submitted_by_user_id, r.discord_user_id, `name:${lower(r.iscored_username)}`]
            .filter(Boolean).map(who => `${who}|${r.score}`);
        const goneLines = new Set(rows.flatMap(lineKeys));
        const keptLines = new Set(kept.flatMap(lineKeys));
        const feedIds = feed.filter(line => {
            if (line.source === 'admin') return false;
            if (clearsName) return true;
            if (!SCORE_LINES.has(line.type)) return false;
            let meta: { score?: number; username?: string } = {};
            try { meta = JSON.parse(line.metadata || '{}'); } catch { /* an unreadable line stays */ }
            const key = `${line.player_id ?? `name:${lower(meta.username)}`}|${meta.score}`;
            return goneLines.has(key) && !keptLines.has(key);
        }).map(l => l.id);

        const catalogueIds = [...new Set(rows.map(r => r.global_game_id).filter(Boolean))] as string[];
        const sharedBy = catalogueIds.length > 1
            ? (await db.all<Array<{ name: string; manufacturer: string | null; year: number | null }>>(
                `SELECT name, manufacturer, year FROM global_games WHERE id IN (${catalogueIds.map(() => '?').join(',')}) ORDER BY year, manufacturer`,
                ...catalogueIds)).map(g => [g.name, [g.manufacturer, g.year].filter(Boolean).join(' ')].filter(Boolean).join(', '))
            : [];

        const photos = new Set([...rows, ...submissions].map(r => r.photo_url).filter((p): p is string => !!p && !keptPhotos.has(p)));
        const tournaments = game ? [] : [...new Set(rows.filter(r => r.submitted_during_tournament_id).map(r => r.tournament_name))];
        const check = createHash('sha256').update(JSON.stringify([
            rows.map(r => [r.id, r.score]), subsOnly.map(s => s.id).sort(), [...globalIds].sort(), [...photos].sort(), communityIds, clearsName,
        ])).digest('hex').slice(0, 32);

        return {
            preview: {
                gameName: rows[0]?.game_name ?? name,
                scores: rows.length + subsOnly.length,
                players: new Set([...rows, ...subsOnly].map(playerOf)).size,
                photos: photos.size,
                globalCopies: globalIds.size,
                kept: kept.length,
                statsOnly: Math.max(0, communityIds.length - rows.filter(r => r.source === 'community').length),
                tournaments, sharedBy, check,
            },
            game: game ?? null, roomId, rows, keepGlobal, keptPhotos, submissions, communityIds, feedIds, clearsName,
        };
    }

    /**
     * Delete what the preview named. Refuses (nothing deleted) when that is no
     * longer what would go; throws `RemovalStoppedError` when it stops part way.
     * The caller writes the one audit row and the one activity row, and for
     * Remove game takes the games row away afterwards.
     */
    static async remove(roomId: string, target: RemovalTarget, check: string, actorId: string): Promise<RemovalPreview> {
        const lock = `${roomId}|${target.gameId ?? lower(target.name)}`;
        if (running.has(lock)) throw new RemovalRefusedError(409, 'These scores are already being deleted. Give it a minute, then look again.');
        running.add(lock);
        try {
            const plan = await this.plan(roomId, target);
            if (!plan) throw new RemovalRefusedError(404, 'There is nothing to remove under that name any more.');
            if (plan.preview.check !== check) {
                throw new RemovalRefusedError(409, 'The scores changed since you opened this, so nothing was deleted. Check the new numbers and try again.');
            }
            await this.run(plan, actorId);
            return plan.preview;
        } finally {
            running.delete(lock);
        }
    }

    private static async run(plan: Plan, actorId: string): Promise<void> {
        const db = await getDatabase();
        const { rows, game, roomId, preview } = plan;
        let done = 0;
        try {
            for (const row of rows) {
                const photo_url = row.photo_url && plan.keptPhotos.has(row.photo_url) ? null : row.photo_url;
                await ScoreHistoryService.deleteEvent({ ...row, photo_url }, actorId, {
                    bulk: true, keepGlobalCopy: plan.keepGlobal.has(row.id),
                });
                done++;
            }
            const removeIds = async (table: string, ids: Array<string | number>) => {
                for (let i = 0; i < ids.length; i += 500) {
                    const part = ids.slice(i, i + 500);
                    await db.run(`DELETE FROM ${table} WHERE id IN (${part.map(() => '?').join(',')})`, ...part);
                }
            };
            await removeIds('submissions', plan.submissions.map(s => s.id));
            deleteScorePhotoFiles(plan.submissions.map(s => s.photo_url).filter(p => !p || !plan.keptPhotos.has(p)));
            await removeIds('community_scores', plan.communityIds);
            await removeIds('lobby_feed_events', plan.feedIds);
            if (game?.iscored_id) {
                // Another run on the same iScored board takes over its scores once this
                // game is gone (`findLocalGameForIscoredId`), so the tombstones go along.
                await db.run(
                    `INSERT INTO deleted_score_suppressions (game_id, iscored_username_lower, suppressed_score, deleted_at, deleted_by_user_id)
                     SELECT g.id, d.iscored_username_lower, d.suppressed_score, d.deleted_at, d.deleted_by_user_id
                     FROM deleted_score_suppressions d
                     JOIN games g ON g.iscored_id = ? AND g.id <> d.game_id
                     JOIN tournaments t ON t.id = g.tournament_id AND t.game_room_id = ?
                     WHERE d.game_id = ?
                     ON CONFLICT(game_id, iscored_username_lower) DO UPDATE SET
                        suppressed_score = MAX(suppressed_score, excluded.suppressed_score)`,
                    game.iscored_id, roomId, game.id);
            }
        } catch (err) {
            logError(`Table removal stopped in room ${roomId} on "${preview.gameName}": ${done} of ${rows.length} scores deleted`, err);
            throw new RemovalStoppedError(done, rows.length);
        } finally {
            if (game && done > 0) {
                const { emitLeaderboardUpdated } = await import('../api/websocket.js');
                emitLeaderboardUpdated(roomId, { gameId: game.id });
            }
        }
        logInfo(`Table "${preview.gameName}" cleared in room ${roomId} by ${actorId}: ${removalCountsText(preview)}, ${preview.kept} kept`);
    }
}
