import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getDatabase } from '../database/database.js';
import { GlobalLeaderboardService } from './GlobalLeaderboardService.js';
import { normalizeSubmitterUserId } from './SubmissionContextService.js';
import { BanService } from './BanService.js';
import { ActivityLogService, fmtScore } from './ActivityLogService.js';
import { logInfo, logError, logWarn } from '../utils/logger.js';
import { UNKNOWN } from '../utils/scoreProvenance.js';
import { isAutoScoreSource } from './AutoScoreSuppressionService.js';

export interface GlobalScoreInput {
    globalGameId: string;
    playerId: string;             // discord_user_id
    iscoredUsername: string;
    score: number;
    photoBuffer?: Buffer;
    photoMimeType?: string;
    originType?: 'game_room' | 'global';
    originGameRoomId?: string | null;
    originGameId?: string | null;
    excludeFromGlobal?: boolean;
    submittedFromRoomId?: string | null;
    submittedDuringTournamentId?: string | null;
    submittedByUserId?: string | null;
    submittedByAnonymousName?: string | null;
    /**
     * v2.5.0: per-score platform stratification. NULL is allowed for legacy
     * sync rows / pre-v2.5.0 callers; new submissions enforce non-null at the
     * API boundary via Zod.
     */
    platform?: string | null;
    /**
     * v2.53.0 (ADR 0016): split provenance. Both default to `'unknown'` — a
     * first-class value, never NULL — so legacy/sync callers still write a
     * coherent row.
     */
    engine?: string | null;
    device?: string | null;
    /**
     * How the score REACHED us (v2.155.0) — mirrors `score_history.source`.
     * The Global Scoreboard is the one place a stranger sees the score, and
     * therefore the one place that has to be able to say "a cabinet reported
     * this" rather than leaving it indistinguishable from a typed entry.
     */
    source?: string | null;
}

export interface GlobalScore {
    id: string;
    global_game_id: string;
    player_id: string;
    iscored_username: string | null;
    score: number;
    photo_url: string | null;
    photo_hash: string | null;
    origin_type: string;
    origin_game_room_id: string | null;
    origin_game_id: string | null;
    exclude_from_global: number;
    deleted_at: string | null;
    deleted_by: string | null;
    submitted_at: string;
}

/**
 * Persists `buffer` to data/score-photos/global/<uuid>.<ext> and returns
 * the public URL. Mirrors the room submission pattern.
 */
function savePhoto(buffer: Buffer, mimeType: string): { url: string; absolutePath: string } {
    const ext =
        mimeType === 'image/png' || mimeType === 'image/apng' ? 'png' :
        mimeType === 'image/webp' ? 'webp' :
        'jpg';
    const filename = `${Date.now()}_${Math.random().toString(36).slice(2)}.${ext}`;
    const dir = path.join(process.cwd(), 'data', 'score-photos', 'global');
    fs.mkdirSync(dir, { recursive: true });
    const absolutePath = path.join(dir, filename);
    fs.writeFileSync(absolutePath, buffer);
    return { url: `/api/score-photos/global/${filename}`, absolutePath };
}

export class GlobalScoreService {
    /**
     * Submit a new global score. Writes the photo to disk, inserts the row,
     * and invalidates the cached leaderboard.
     *
     * Does NOT emit the WebSocket event — callers do that after this returns
     * so they can enrich the payload with game name / room name.
     */
    static async submit(input: GlobalScoreInput): Promise<GlobalScore> {
        const db = await getDatabase();

        // Ban check — ignored for room fan-out (origin_type === 'game_room'),
        // since banned users still need their room submissions recorded.
        // v2.47.0 (S22 follow-ups Workstream 1, decision 1) — delegates to
        // BanService.isIdentityBanned, the ONE link-graph-aware ban predicate;
        // this method's own raw `isBanned` query (no link resolution) is retired.
        if (input.originType !== 'game_room') {
            const banCheck = await BanService.isIdentityBanned(input.playerId);
            if (banCheck.banned) {
                throw new Error('BANNED');
            }
        }

        let photoUrl: string | null = null;
        if (input.photoBuffer && input.photoMimeType) {
            const saved = savePhoto(input.photoBuffer, input.photoMimeType);
            photoUrl = saved.url;
        }

        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const excludeFlag = input.excludeFromGlobal ? 1 : 0;

        const submittedByUserId =
            input.submittedByUserId !== undefined
                ? input.submittedByUserId
                : normalizeSubmitterUserId(input.playerId);
        const submittedByAnonymousName =
            input.submittedByAnonymousName ?? (submittedByUserId ? null : input.iscoredUsername);
        const submittedFromRoomId = input.submittedFromRoomId ?? input.originGameRoomId ?? null;

        await db.run(
            `INSERT INTO global_scores (
                id, global_game_id, player_id, iscored_username, score,
                photo_url, origin_type, origin_game_room_id, origin_game_id,
                exclude_from_global, submitted_at,
                submitted_from_room_id, submitted_during_tournament_id, submitted_by_user_id,
                submitted_by_anonymous_name, merged_from_anonymous_identity_id, platform,
                engine, device, source
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
            id,
            input.globalGameId,
            input.playerId,
            input.iscoredUsername,
            input.score,
            photoUrl,
            input.originType || 'global',
            input.originGameRoomId || null,
            input.originGameId || null,
            excludeFlag,
            now,
            submittedFromRoomId,
            input.submittedDuringTournamentId ?? null,
            submittedByUserId,
            submittedByAnonymousName,
            input.platform ?? null,
            input.engine || UNKNOWN,
            input.device || UNKNOWN,
            input.source ?? null,
        );

        // Invalidate cached leaderboards for this game (global + all room scopes).
        await GlobalLeaderboardService.invalidate(input.globalGameId);

        const inserted = await db.get('SELECT * FROM global_scores WHERE id = ?', id);
        logInfo(`Global score recorded: ${input.iscoredUsername} = ${input.score} on ${input.globalGameId} (${input.originType || 'global'})`);
        return inserted as GlobalScore;
    }

    /**
     * Soft-delete a score. Cascades to cache invalidation. Photo file is kept
     * on disk until a hard-delete so admins can restore.
     */
    static async softDelete(
        scoreId: string,
        deletedBy: string,
        opts: { suppressReplay?: boolean } = {},
    ): Promise<boolean> {
        const db = await getDatabase();
        const score = await db.get('SELECT global_game_id FROM global_scores WHERE id = ?', scoreId);
        if (!score) return false;
        const result = await db.run(
            `UPDATE global_scores SET deleted_at = datetime('now'), deleted_by = ? WHERE id = ? AND deleted_at IS NULL`,
            deletedBy, scoreId
        );
        if ((result.changes ?? 0) > 0) {
            if (opts.suppressReplay !== false) {
                await GlobalScoreService.recordAutoSuppression(scoreId, deletedBy);
            }
            await GlobalLeaderboardService.invalidate(score.global_game_id);
            return true;
        }
        return false;
    }

    /**
     * Restore a soft-deleted score.
     *
     * v2.156.0 (ADR 0024) — also lifts the time-unknown tombstone the delete
     * wrote for an auto-posted row, so the cabinet's next replay of that play
     * is accepted again (the restored row itself then dedups it).
     */
    static async restore(scoreId: string): Promise<boolean> {
        const db = await getDatabase();
        const score = await db.get('SELECT global_game_id FROM global_scores WHERE id = ?', scoreId);
        if (!score) return false;
        const result = await db.run(
            `UPDATE global_scores SET deleted_at = NULL, deleted_by = NULL WHERE id = ?`,
            scoreId
        );
        if ((result.changes ?? 0) > 0) {
            const key = await GlobalScoreService.autoSuppressionKey(scoreId);
            if (key) {
                const { AutoScoreSuppressionService } = await import('./AutoScoreSuppressionService.js');
                await AutoScoreSuppressionService.clear({ ...key, playedAt: null });
            }
            await GlobalLeaderboardService.invalidate(score.global_game_id);
            return true;
        }
        return false;
    }

    /**
     * The tombstone key for an AUTO-POSTED global row (`source` 'vpx' or
     * 'atgames'), or null for every other row.
     *
     * `played_at` is always NULL for a global row: `submitted_at` is the INGEST
     * time (`submit` stamps `new Date()`), not when the game was played, so it
     * cannot identify the play. The tombstone therefore matches on player +
     * game + score alone — broader than a room tombstone, and the price of a
     * row that never knew its own play time.
     */
    private static async autoSuppressionKey(scoreId: string): Promise<{
        source: 'vpx' | 'atgames'; ownerKey: string; gameName: string; score: number;
    } | null> {
        const db = await getDatabase();
        const row = await db.get<{ source: string | null; player_id: string; score: number; game_name: string | null }>(
            `SELECT s.source, s.player_id, s.score, gg.name AS game_name
               FROM global_scores s
               LEFT JOIN global_games gg ON gg.id = s.global_game_id
              WHERE s.id = ?`,
            scoreId,
        );
        if (!row || (row.source !== 'vpx' && row.source !== 'atgames')) return null;
        if (!row.player_id || !row.game_name) return null;
        return { source: row.source, ownerKey: row.player_id, gameName: row.game_name, score: row.score };
    }

    /** Write the play-scoped tombstone for an auto-posted global row (no-op otherwise). */
    private static async recordAutoSuppression(scoreId: string, deletedBy: string | null): Promise<void> {
        const key = await GlobalScoreService.autoSuppressionKey(scoreId);
        if (!key) return;
        const { AutoScoreSuppressionService } = await import('./AutoScoreSuppressionService.js');
        await AutoScoreSuppressionService.record({ ...key, playedAt: null, deletedBy });
    }

    /**
     * Hard delete — removes the row and unlinks the photo file.
     *
     * v2.156.0 (ADR 0024) — an auto-posted row is tombstoned first (it is a
     * no-op when an earlier soft delete already wrote the same tombstone), so
     * the cabinet cannot re-post the play it described.
     */
    static async hardDelete(scoreId: string, deletedBy: string | null = null): Promise<boolean> {
        const db = await getDatabase();
        const score = await db.get(
            'SELECT global_game_id, photo_url FROM global_scores WHERE id = ?',
            scoreId
        );
        if (!score) return false;
        await GlobalScoreService.recordAutoSuppression(scoreId, deletedBy);

        // Delete photo file if present
        if (score.photo_url && typeof score.photo_url === 'string' && score.photo_url.startsWith('/api/score-photos/')) {
            const relativePath = score.photo_url.replace('/api/score-photos/', '');
            const absolutePath = path.join(process.cwd(), 'data', 'score-photos', relativePath);
            try {
                if (fs.existsSync(absolutePath)) fs.unlinkSync(absolutePath);
            } catch (err) {
                logError(`Failed to remove photo file for score ${scoreId}:`, err);
            }
        }

        const result = await db.run('DELETE FROM global_scores WHERE id = ?', scoreId);
        if ((result.changes ?? 0) > 0) {
            await GlobalLeaderboardService.invalidate(score.global_game_id);
            return true;
        }
        return false;
    }

    /**
     * Return a score row by id (including soft-deleted, for admin views).
     */
    static async getById(scoreId: string): Promise<GlobalScore | undefined> {
        const db = await getDatabase();
        return db.get('SELECT * FROM global_scores WHERE id = ?', scoreId);
    }

    /**
     * List scores for a game room player. Used by the personal profile page.
     */
    static async listForPlayer(discordUserId: string, limit = 50, offset = 0): Promise<GlobalScore[]> {
        const db = await getDatabase();
        return db.all(
            `SELECT * FROM global_scores
             WHERE player_id = ? AND deleted_at IS NULL
             ORDER BY submitted_at DESC
             LIMIT ? OFFSET ?`,
            discordUserId, limit, offset
        );
    }

    /**
     * List scores for a specific global game. Admin view (includes soft-deleted).
     */
    static async listForGame(
        globalGameId: string,
        options: { includeDeleted?: boolean; limit?: number; offset?: number } = {}
    ): Promise<GlobalScore[]> {
        const db = await getDatabase();
        const limit = options.limit || 50;
        const offset = options.offset || 0;
        const deletedFilter = options.includeDeleted ? '' : 'AND deleted_at IS NULL';
        return db.all(
            `SELECT * FROM global_scores
             WHERE global_game_id = ? ${deletedFilter}
             ORDER BY score DESC
             LIMIT ? OFFSET ?`,
            globalGameId, limit, offset
        );
    }

    /**
     * Fan-out helper: given a room-originated score, mirror it into global_scores.
     *
     * Resolution order for global_game_id:
     *   1. Explicit `gameId` argument → games.global_game_id
     *   2. game_room_game_library row matching (roomId, gameName)
     *   3. the ONE approved global_games row of that name (B37, ADR 0053):
     *      when two or more rows hold the name, nothing is guessed
     *
     * Silently skips (returns null) if:
     *   - The room has GLOBAL_SCOREBOARD_ENABLED = 'false'
     *   - No global_game_id can be resolved
     *   - The user set excludeFromGlobal (but we still record with the flag set)
     *
     * v2.41.0: the room-level approval-policy gate (JOIN_POLICY==='approval'
     * skip) and its per-room opt-in escape hatch (both v2.39.0/v2.40.0) were
     * removed. Whether a room-originated score reaches the Global Scoreboard
     * is now governed ONLY by the per-submission `excludeFromGlobal` flag
     * (player-controlled, default off) — identically for open and
     * approval-policy rooms. Approval-room view gating (who can see the room
     * at all) is unaffected; this only concerns individual score fan-out.
     *
     * v2.153.0 (ADR 0023): EVERY score a player earns reaches the Global
     * Scoreboard unless they opted out — tournament, event, Throwdown, AtGames
     * cabinet and VPXS cabinet alike. Where you played is not supposed to
     * decide whether the world sees it. The ONE exception is below, and it is
     * about missing provenance rather than about format.
     *
     * v2.60.0 (ADR 0016 P2 §3c): `source` is REQUIRED and `'sync'` is rejected
     * outright. iScored-synced scores never reach the Global Scoreboard — they
     * carry no provenance of their own (always `unknown`/`unknown`, see §3b), so
     * nothing about one can qualify it for a cross-room board where scores are
     * ranked against strangers. The check lives HERE, not only at the (now
     * removed) `ScoreSyncPoller` call site, so a future caller cannot reinstate
     * the fan-out by accident.
     *
     * Does not throw — fan-out is best-effort and should never break the
     * room-scoped submission flow.
     */
    static async fanOutFromRoomSubmission(opts: {
        /**
         * NULL for a room-less Throwdown (v2.153.0). Every room-scoped lookup
         * below simply finds nothing for a null room, and the dedup uses `IS`
         * so it stays NULL-safe.
         */
        gameRoomId: string | null;
        gameName: string;
        gameId?: string;              // tournament game id if available
        playerId: string;              // discord_user_id (or synthetic 'COMMUNITY'/'ANON')
        iscoredUsername: string;
        score: number;
        photoUrl?: string | null;
        excludeFromGlobal?: boolean;
        tournamentId?: string | null;
        submittedByAnonymousName?: string | null;
        /** v2.5.0: per-score platform; NULL when source has no platform (sync). */
        platform?: string | null;
        /** v2.53.0 (ADR 0016): split provenance; 'unknown' when the source has none. */
        engine?: string | null;
        device?: string | null;
        /**
         * v2.60.0 (ADR 0016 P2 §3c): where the score came from. Mirrors
         * `score_history.source`. `'sync'` is rejected — see the doc comment.
         * Required so a new caller has to state its provenance rather than
         * defaulting into the allowed set.
         */
        source: 'tournament' | 'community' | 'sync' | 'atgames' | 'vpx';
        /**
         * The tournament whose game this is, used ONLY to choose between
         * same-named catalogue rows. Separate from `tournamentId` / `gameId`,
         * which are stamped onto the Global row.
         */
        catalogueTournamentId?: string | null;
    }): Promise<{ globalScoreId: string; globalGameId: string; gameName: string } | null> {
        try {
            // ADR 0016 P2 §3c: iScored-synced scores are excluded from the
            // Global Scoreboard, unconditionally and with no edge cases (§3b
            // guarantees a synced score has no provenance to qualify on). This
            // is the load-bearing enforcement point — the `ScoreSyncPoller`
            // call site was removed too, but only this check survives a future
            // caller re-adding one.
            if (opts.source === 'sync') {
                logWarn(
                    `Global fan-out refused for a sync-origin score (game "${opts.gameName}", player "${opts.iscoredUsername}") — ` +
                    'iScored-synced scores never reach the Global Scoreboard (ADR 0016).',
                );
                return null;
            }

            // v2.2.0: guest submissions never reach global. The Global Leaderboard's
            // identity guarantee depends on every row having an immutable Discord ID
            // behind it — a typed nickname can collide across people and devices, so
            // it can't be promoted out of its room of origin. ANON/COMMUNITY/SYSTEM
            // sentinels normalize to null; real Discord IDs (incl. iScored synthetic
            // `iscored:*` IDs from sync) pass through.
            if (normalizeSubmitterUserId(opts.playerId) === null) return null;

            const db = await getDatabase();

            // Check the room's global opt-in setting (default ON)
            if (await GlobalScoreService.roomKeepsOffGlobal(opts.gameRoomId)) return null;

            // Resolve global_game_id
            let globalGameId: string | null = null;
            let globalGameName: string | null = null;

            if (opts.gameId) {
                const row = await db.get(
                    `SELECT g.global_game_id, gg.name
                     FROM games g
                     LEFT JOIN global_games gg ON gg.id = g.global_game_id
                     WHERE g.id = ?`,
                    opts.gameId
                );
                if (row?.global_game_id) {
                    globalGameId = row.global_game_id;
                    globalGameName = row.name;
                }
            }

            // No link on that game row: the ONE chain (C23.4, ADR 0053 decision 5):
            // the tournament's rules among same-named rows, the room's game list,
            // the one approved row of that name. Several rows and none of those is
            // a tie: the score stays off Global (B37), never on the first row.
            if (!globalGameId) {
                const { catalogueLinkFor } = await import('./CatalogueEntryResolver.js');
                const link = await catalogueLinkFor({
                    name: opts.gameName,
                    tournamentId: opts.catalogueTournamentId ?? opts.tournamentId ?? null,
                    roomId: opts.gameRoomId,
                }, db);
                if (link === 'tie') {
                    logWarn(
                        `Global fan-out skipped: "${opts.gameName}" (room ${opts.gameRoomId}) names more than one catalogue row ` +
                        'and the game is not linked to one, so its Global board cannot be known (B37, ADR 0053).',
                    );
                } else if (link) {
                    globalGameId = link.id;
                    globalGameName = link.name;
                }
            }

            if (!globalGameId) return null;

            // Dedup: if a row already exists for this player+game+score+room origin,
            // don't create a second one. A DELETED row only counts for an auto-posted
            // score, which is sent again by itself; a player who types a deleted
            // score again means it (B49).
            const existing = await db.get(
                `SELECT id FROM global_scores
                 WHERE global_game_id = ?
                   AND origin_game_room_id IS ?
                   AND LOWER(iscored_username) = LOWER(?)
                   AND score = ?
                   ${isAutoScoreSource(opts.source) ? '' : 'AND deleted_at IS NULL'}`,
                globalGameId, opts.gameRoomId, opts.iscoredUsername, opts.score
            );
            if (existing) return null;

            const saved = await this.submit({
                globalGameId,
                playerId: opts.playerId,
                iscoredUsername: opts.iscoredUsername,
                score: opts.score,
                // Photo isn't copied — the room already persisted it at photoUrl.
                // We reference the same URL without re-writing the file.
                // A room-less Throwdown score is a GLOBAL-origin row: there is
                // no room chip for the board to render against it.
                originType: opts.gameRoomId ? 'game_room' : 'global',
                originGameRoomId: opts.gameRoomId,
                originGameId: opts.gameId || null,
                excludeFromGlobal: opts.excludeFromGlobal,
                submittedFromRoomId: opts.gameRoomId,
                submittedDuringTournamentId: opts.tournamentId ?? null,
                submittedByAnonymousName: opts.submittedByAnonymousName ?? undefined,
                platform: opts.platform ?? null,
                engine: opts.engine ?? UNKNOWN,
                device: opts.device ?? UNKNOWN,
                // Carried through so the Global Scoreboard can say a cabinet
                // reported this rather than a person typing it (v2.155.0).
                source: opts.source,
            });

            // Patch in the photo_url from the room's storage (submit() only handles buffer uploads)
            if (opts.photoUrl) {
                await db.run(
                    `UPDATE global_scores SET photo_url = ? WHERE id = ?`,
                    opts.photoUrl, saved.id
                );
            }

            return {
                globalScoreId: saved.id,
                globalGameId,
                gameName: globalGameName || opts.gameName,
            };
        } catch (err) {
            logError('Global fan-out failed (non-fatal):', err);
            return null;
        }
    }

    /**
     * Fan-out for the paths where NOBODY PRESSED SUBMIT (v2.153.0, ADR 0023):
     * AtGames cabinet sync, VPXS cabinet scores read by the Witness, and
     * Throwdown rounds.
     *
     * These exist as one helper rather than three copies because they share the
     * two things a submit form supplies and they cannot:
     *
     * 1. **There is no per-submission checkbox**, so the player's ACCOUNT
     *    preference is the only thing that can speak for them. It is consulted
     *    here, once, exactly as `resolveExcludeFromGlobal` does for the paths
     *    that do have a box.
     * 2. **The identity must be a real account.** An unlinked cabinet score
     *    (`atgames:<id>`) has nobody to credit, and crediting the wrong person
     *    on a public board is the one failure worth refusing outright. The
     *    guest gate inside `fanOutFromRoomSubmission` catches synthetic ids
     *    too; this is the earlier, cheaper check.
     *
     * Best-effort by construction: a failure here must never cost the score
     * itself, which is already recorded by the time this runs.
     */
    static async fanOutAutomatedScore(opts: {
        gameRoomId: string | null;
        gameName: string;
        gameId?: string | null;
        /** The canonical account this score belongs to, or null when unlinked. */
        canonicalUserId: string | null;
        username: string;
        score: number;
        tournamentId?: string | null;
        platform?: string | null;
        engine?: string | null;
        device?: string | null;
        source: 'tournament' | 'atgames' | 'vpx';
    }): Promise<{ globalScoreId: string; globalGameId: string; gameName: string } | null> {
        if (!opts.canonicalUserId) return null;
        try {
            const { PreferencesService } = await import('./PreferencesService.js');
            if (await PreferencesService.resolveExcludeFromGlobal(opts.canonicalUserId, undefined)) {
                return null;
            }

            const fanOut = await GlobalScoreService.fanOutFromRoomSubmission({
                gameRoomId: opts.gameRoomId,
                gameName: opts.gameName,
                gameId: opts.gameId ?? undefined,
                playerId: opts.canonicalUserId,
                iscoredUsername: opts.username,
                score: opts.score,
                tournamentId: opts.tournamentId ?? null,
                platform: opts.platform ?? null,
                engine: opts.engine ?? null,
                device: opts.device ?? null,
                source: opts.source,
            });

            // B51: a banned player's score is stored, on no board and announced to nobody.
            if (fanOut && !(await BanService.isIdentityBanned(opts.canonicalUserId)).banned) {
                const { emitScoreNewGlobal } = await import('../api/websocket.js');
                emitScoreNewGlobal({
                    globalGameId: fanOut.globalGameId,
                    gameName: fanOut.gameName,
                    playerName: opts.username,
                    score: opts.score,
                    engine: opts.engine ?? null,
                });
            }
            return fanOut;
        } catch (err) {
            logError('Automated global fan-out failed (non-fatal):', err);
            return null;
        }
    }

    /** The room owner's switch: `GLOBAL_SCOREBOARD_ENABLED = 'false'` (unset = on). */
    private static async roomKeepsOffGlobal(roomId: string | null): Promise<boolean> {
        const db = await getDatabase();
        const row = await db.get<{ value: string }>(
            `SELECT value FROM game_room_settings WHERE game_room_id = ? AND key = 'GLOBAL_SCOREBOARD_ENABLED'`,
            roomId,
        );
        return row?.value === 'false';
    }

    /**
     * W135.3 — a play that fell through to Global (a room-less row) has now
     * landed on a room's board: give that row the origin a fan-out from the
     * room writes, so Global filtered to the room lists it and a delete of the
     * board score takes it along. Never a second row, and never
     * `exclude_from_global`, which is the player's. Leaves alone a deleted row,
     * one that already has a room, and a room that keeps its scores off Global.
     * Never throws: the score is already on the board.
     */
    static async adoptIntoRoom(opts: {
        scoreId: string; gameRoomId: string; gameId: string; tournamentId: string | null; username: string;
    }): Promise<boolean> {
        try {
            if (await GlobalScoreService.roomKeepsOffGlobal(opts.gameRoomId)) return false;
            const db = await getDatabase();
            const res = await db.run(
                `UPDATE global_scores
                    SET origin_type = 'game_room', origin_game_room_id = ?, origin_game_id = ?,
                        submitted_from_room_id = ?, submitted_during_tournament_id = ?, iscored_username = ?
                  WHERE id = ? AND origin_type = 'global' AND origin_game_room_id IS NULL AND deleted_at IS NULL`,
                opts.gameRoomId, opts.gameId, opts.gameRoomId, opts.tournamentId, opts.username, opts.scoreId,
            );
            if (res.changes !== 1) return false;
            const row = await db.get<{ global_game_id: string }>('SELECT global_game_id FROM global_scores WHERE id = ?', opts.scoreId);
            await GlobalLeaderboardService.invalidate(row!.global_game_id);
            return true;
        } catch (err) {
            logError(`Global score ${opts.scoreId} was not given its room (non-fatal):`, err);
            return false;
        }
    }

    /**
     * The viewer's own scores they kept off the Global Scoreboard
     * (`exclude_from_global = 1`), newest first. No player names: it is the
     * viewer's own list.
     */
    static async listPrivateForPlayer(playerId: string, limit = 100): Promise<PrivateGlobalScoreRow[]> {
        const db = await getDatabase();
        return db.all(
            `SELECT gs.id, gs.global_game_id,
                    COALESCE(NULLIF(gg.display_name, ''), gg.name) AS game_name,
                    gs.score, gs.submitted_at, gs.platform, gs.engine, gs.device, gs.source,
                    gs.origin_type,
                    gr.name AS origin_room_name, gr.slug AS origin_room_slug
             FROM global_scores gs
             JOIN global_games gg ON gg.id = gs.global_game_id
             LEFT JOIN game_rooms gr ON gr.id = gs.origin_game_room_id
             WHERE gs.player_id = ? AND gs.exclude_from_global = 1
               AND gs.deleted_at IS NULL AND gs.orphaned_at IS NULL
             ORDER BY gs.submitted_at DESC
             LIMIT ?`,
            playerId, limit
        );
    }

    /**
     * A player posts one of their kept-private scores to the Global Scoreboard
     * afterwards (or takes it off again). Ownership is the raw `player_id`, the
     * same rule the per-score delete uses. Making a score public is a
     * publication, so it must pass the gates a fan-out passes today (ban, the
     * origin room's GLOBAL_SCOREBOARD_ENABLED); hiding is never refused.
     * Idempotent: a row already in the requested state changes nothing.
     */
    static async setShareToGlobal(opts: { scoreId: string; viewerId: string; share: boolean }): Promise<SetShareToGlobalResult> {
        const { scoreId, viewerId, share } = opts;
        const db = await getDatabase();
        const row = await db.get(
            `SELECT gs.*, COALESCE(NULLIF(gg.display_name, ''), gg.name) AS game_name,
                    gr.name AS origin_room_name, gr.slug AS origin_room_slug
             FROM global_scores gs
             LEFT JOIN global_games gg ON gg.id = gs.global_game_id
             LEFT JOIN game_rooms gr ON gr.id = gs.origin_game_room_id
             WHERE gs.id = ?`,
            scoreId
        );
        if (!row || row.deleted_at) return { ok: false, code: 'NOT_FOUND' };
        if (row.player_id !== viewerId) return { ok: false, code: 'NOT_OWNER' };

        if (share) {
            const ban = await BanService.isIdentityBanned(viewerId);
            if (ban.banned) return { ok: false, code: 'BANNED' };
            if (row.origin_game_room_id && await GlobalScoreService.roomKeepsOffGlobal(row.origin_game_room_id)) {
                return { ok: false, code: 'ROOM_GLOBAL_OFF' };
            }
        }

        // `on_global_since` (B32.4) is the FIRST time the score was on the board: a
        // private score arrives when it is posted, and taking a score off and
        // putting it back is no new arrival.
        const newValue = share ? 0 : 1;
        const result = await db.run(
            `UPDATE global_scores SET exclude_from_global = ?, on_global_since = COALESCE(on_global_since, ?, submitted_at)
             WHERE id = ? AND deleted_at IS NULL AND exclude_from_global = ?`,
            newValue, share ? new Date().toISOString() : null, scoreId, share ? 1 : 0
        );
        const changed = result.changes === 1;
        const gameName: string = row.game_name ?? '';

        if (changed) {
            await GlobalLeaderboardService.invalidate(row.global_game_id);
            void ActivityLogService.record({
                roomId: row.origin_game_room_id ?? null,
                category: 'score',
                eventType: 'score_global_sharing',
                userId: viewerId,
                playerAlias: row.iscored_username,
                gameName,
                source: row.source ?? null,
                score: row.score,
                summary: share
                    ? `Score ${fmtScore(row.score)} on ${gameName} posted to the Global Scoreboard by its player`
                    : `Score ${fmtScore(row.score)} on ${gameName} taken off the Global Scoreboard by its player`,
                details: { globalScoreId: row.id, shareToGlobal: share },
            });
            logInfo(`Global score ${row.id} ${share ? 'posted to' : 'taken off'} the Global Scoreboard by its player ${viewerId}`);
        }

        return {
            ok: true,
            changed,
            shareToGlobal: share,
            score: {
                globalGameId: row.global_game_id,
                gameName,
                iscoredUsername: row.iscored_username,
                score: row.score,
                engine: row.engine ?? null,
                originRoomSlug: row.origin_room_slug ?? null,
                originRoomName: row.origin_room_name ?? null,
            },
        };
    }
}

export interface PrivateGlobalScoreRow {
    id: string;
    global_game_id: string;
    game_name: string;
    score: number;
    submitted_at: string;
    platform: string | null;
    engine: string | null;
    device: string | null;
    source: string | null;
    origin_type: string;
    origin_room_name: string | null;
    origin_room_slug: string | null;
}

export type SetShareToGlobalResult =
    | { ok: false; code: 'NOT_FOUND' | 'NOT_OWNER' | 'BANNED' | 'ROOM_GLOBAL_OFF' }
    | {
        ok: true;
        changed: boolean;
        shareToGlobal: boolean;
        score: {
            globalGameId: string;
            gameName: string;
            iscoredUsername: string | null;
            score: number;
            engine: string | null;
            originRoomSlug: string | null;
            originRoomName: string | null;
        };
    };
