import { getDatabase } from '../database/database.js';
import { normalizeSubmitterUserId } from './SubmissionContextService.js';
import { RoomMembershipService } from './RoomMembershipService.js';
import { UNKNOWN } from '../utils/scoreProvenance.js';
import { deleteScorePhotoFiles } from '../utils/scorePhotoCleanup.js';
import { scoreOfGameSql, scoreOnCardSql } from '../utils/gameRunWindow.js';
import { openCardSql } from '../utils/openCard.js';
import { SAME_PLAY_AUTO_LINK_SEC, countPlaysSql, firstOfPlaySql, samePlayKeySql } from '../utils/samePlay.js';
import { logInfo, logDebug, logWarn } from '../utils/logger.js';
import { AutoScoreSuppressionService, isAutoScoreSource } from './AutoScoreSuppressionService.js';
import { isMachineReportedScore, isSelfCorrectionLocked, ScoreNotEditableError } from '../utils/scoreCorrectionPolicy.js';
import { ActivityLogService, fmtScore } from './ActivityLogService.js';

/** How a score source reads in the activity log. */
export const SCORE_SOURCE_LABEL: Record<string, string> = {
    tournament: 'typed',
    community: 'typed, community',
    sync: 'iScored sync',
    atgames: 'AtGames',
    vpx: 'Witness / Castcade',
};

/** A `score_history` row as the per-row delete machinery needs to see it. */
export interface DeletableScoreRow {
    id: number;
    game_room_id: string;
    game_id: string | null;
    game_name: string;
    iscored_username: string;
    score: number;
    source: string;
    submitted_by_user_id: string | null;
    photo_url: string | null;
    /** Set once an admin has verified this exact number (S23.7). */
    verified_at?: string | null;
    /** The tournament window this score was submitted during, if any. */
    submitted_during_tournament_id?: string | null;
    /**
     * v2.156.0 — needed to tombstone an AUTO-POSTED row (ADR 0024): for
     * `'vpx'`/`'atgames'` rows `created_at` holds the play's own timestamp
     * (launcher game end / AtGames submit time), and `discord_user_id` is the
     * owner key when the row has no `submitted_by_user_id` (an unlinked
     * `atgames:<id>`).
     */
    created_at?: string | null;
    discord_user_id?: string | null;
    /** The catalogue game it was played on. Given, it picks which Global copy is this score's. */
    global_game_id?: string | null;
    /** B1 (ADR 0054) - the first row of this score's family (one play in several tournaments); NULL on the first row. */
    same_play_of?: number | null;
}

/** The columns `getDeletableRow` / `familyOf` read. */
const DELETABLE_COLUMNS = `id, game_room_id, game_id, game_name, iscored_username, score,
    source, submitted_by_user_id, photo_url, verified_at,
    submitted_during_tournament_id, created_at, discord_user_id, global_game_id, same_play_of`;

export class ScoreHistoryService {
    /**
     * Would `log` swallow this row as a duplicate?
     *
     * Extracted from `log` in v2.139.0 so the AtGames sync's DRY RUN can report
     * "already had this one" using the EXACT rule the real write uses. Two
     * copies of this predicate would drift, and a dry run that disagrees with
     * the run it is previewing is worse than no dry run at all.
     *
     * v2.135.0 (ADR 0017): when a `gameId` is supplied the dedup is scoped to
     * THAT row. A Live Event can feature the same table in two rounds, and a
     * player who posts an identical score in both is not submitting a
     * duplicate — round 2 would otherwise be silently swallowed and the
     * standings would show them as having missed it. Callers without a gameId
     * (every rotation path) keep the original room-wide behaviour.
     *
     * A44: an AtGames score is also recognised by its account (`ownerKey`, or
     * an `atgames:<id>` since linked to it), so a player who renames on AtGames
     * does not have their scores written again. The name still counts, for a row
     * stored without an account.
     */
    static async isDuplicate(params: {
        gameName: string;
        gameRoomId: string | null;
        gameId?: string;
        username: string;
        score: number;
        /**
         * v2.155.3 — THREE-valued: `undefined` (the parameter simply omitted)
         * means "don't constrain by tournament", preserving every caller's
         * behaviour from before this parameter existed. `null` OR a string
         * means "constrain — the row must carry exactly this
         * `submitted_during_tournament_id`". `null` is a real, meaningful
         * value here (a Global-fallback / no-active-tournament row), so the
         * two "don't care" / "must be null" cases cannot be collapsed into
         * one `? IS NULL OR ...` clause — an explicit flag decides which
         * clause applies.
         *
         * Why this matters: one play may be submitted to EACH tournament
         * currently running the table — Black Rose ACTIVE in both Weekly
         * Grind - VR and Daily Grind is two independent score events, not a
         * duplicate. The SAME score into the SAME tournament is still a
         * re-send and must still be dropped. Dedup that ignored the
         * tournament stamp entirely (pre-v2.155.3) silently swallowed the
         * second tournament's `score_history` row while its `submissions`
         * row (a separate table, deduped differently) still wrote — the
         * game's OWN leaderboard, which reads `score_history` filtered by
         * its own tournament id, never saw the score at all.
         */
        tournamentId?: string | null;
        /**
         * v2.156.0 (ADR 0024) — for an AUTO-POSTED score (`'vpx'` /
         * `'atgames'`) a play somebody DELETED also counts as "already had":
         * the answer comes from `AutoScoreSuppressionService.isSuppressed`,
         * the one predicate every ingest check shares, so the AtGames dry run
         * and the real pull cannot disagree about it. `ownerKey` is whose play
         * it is (`submitted_by_user_id`, else the raw `discord_user_id`) and
         * `createdAt` is the play's own timestamp. A caller that passes no
         * `source` behaves exactly as before this existed.
         */
        source?: string;
        ownerKey?: string | null;
        createdAt?: string | null;
    }): Promise<boolean> {
        if (isAutoScoreSource(params.source) && await AutoScoreSuppressionService.isSuppressed({
            source: params.source,
            ownerKey: params.ownerKey ?? null,
            gameNames: [params.gameName],
            score: params.score,
            playedAt: params.createdAt ?? null,
        })) {
            return true;
        }
        const db = await getDatabase();
        const constrainTournament = params.tournamentId !== undefined;
        const owner = params.source === 'atgames' ? params.ownerKey ?? null : null;
        const existing = await db.get(
            `SELECT id FROM score_history
             WHERE game_room_id = ? AND LOWER(game_name) = LOWER(?) AND score = ?
               AND (LOWER(iscored_username) = LOWER(?)
                    OR (source = 'atgames' AND (
                        submitted_by_user_id = ? OR discord_user_id = ?
                        OR discord_user_id IN (SELECT provider_user_id FROM user_identity_links
                                                WHERE canonical_user_id = ? AND provider_user_id LIKE 'atgames:%'))))
               AND (? IS NULL OR game_id IS ?)
               AND (? = 0 OR submitted_during_tournament_id IS ?)
             LIMIT 1`,
            params.gameRoomId, params.gameName, params.score,
            params.username, owner, owner, owner,
            params.gameId ?? null, params.gameId ?? null,
            constrainTournament ? 1 : 0, params.tournamentId ?? null,
        );
        return !!existing;
    }

    /**
     * Log a score entry to history. Called alongside every score submission.
     */
    static async log(params: {
        gameName: string;
        /**
         * NULL for a Throwdown (v2.136.0, ADR 0018) — a room-less challenge has
         * no game room. Every other caller passes a room, and the column stayed
         * NOT NULL until migration 164 precisely so this could never happen by
         * accident; it is now deliberate and narrow.
         */
        gameRoomId: string | null;
        gameId?: string;
        username: string;
        discordUserId?: string;
        score: number;
        photoUrl?: string;
        /**
         * P7: `'atgames'` is a score Arcaid pulled from an AtGames private
         * tournament. It is deliberately its own value — not `'tournament'`
         * (Arcaid never saw the submit), not `'sync'` (that means iScored, and
         * forces unknown provenance per ADR 0016 P2 while these rows know their
         * cabinet), not `'community'` (these count for standings). Widening the
         * column's CHECK cost a rebuild; see migration 167.
         */
        /**
         * P9: `'vpx'` is a score the Arcaid Witness read out of the VPX
         * launcher's own scoreserver records on a cabinet stick. Nobody
         * submitted it and no third-party board ever held it — AtGames does
         * not know these tables exist — so it is neither `'tournament'` nor
         * `'atgames'`. Widening the column's CHECK cost a second rebuild; see
         * migration 172.
         */
        source: 'tournament' | 'community' | 'sync' | 'atgames' | 'vpx';
        tournamentId?: string | null;
        anonymousName?: string | null;
        /**
         * v2.5.0: per-score platform stratification. Required at the API boundary
         * for new submissions; nullable here because the sync poller may not have
         * a platform unless `tournament.iscored_default_platform` is set, and
         * legacy callers pre-v2.5.0 don't pass it.
         */
        platform?: string | null;
        /**
         * v2.53.0 (ADR 0016): split provenance. `engine` decides comparability,
         * `device` is provenance only. Both default to `'unknown'` — a
         * first-class value, NEVER NULL — so sync/legacy callers that can't
         * supply them still write a coherent row.
         */
        engine?: string | null;
        device?: string | null;
        /**
         * S23.4 — bulk CSV score import. Without this, the auto-resolve below
         * would attach an imported historical score to whatever tournament
         * happens to be ACTIVE for that room+game right now, putting it on a
         * live tournament board it was never played in. Imports pass `true`;
         * every interactive submit path leaves it unset.
         */
        skipTournamentLink?: boolean;
        /**
         * v2.145.0 (P8) — an explicit `created_at` in SQLite UTC shape
         * (`'YYYY-MM-DD HH:MM:SS'`), for a caller that INGESTS a score somebody
         * else timestamped rather than witnessing the submit itself.
         *
         * The AtGames sync is the only such caller today, and it must pass one:
         * AtGames is exit-to-submit, so its timestamp IS the moment the player
         * left the table. Defaulting to `CURRENT_TIMESTAMP` would stamp the
         * row with the HOST'S "Pull scores" click instead, which breaks two
         * things at once — `elapsed_sec` on the round board would measure the
         * host's clicking, not the play, and `WitnessVerifyService`'s
         * `exit_ts ≈ created_at` join would have nothing real to join on.
         *
         * Deliberately NOT part of `isDuplicate`: the dedup key is
         * (room, game, player, score), so a re-pull still recognises rows that
         * were ingested before this parameter existed.
         */
        createdAt?: string;
        /**
         * C23.4.4 (v2.309.2): the catalogue game this score was played on, when
         * the caller already knows it. Left undefined, `log` resolves it through
         * `catalogueLinkFor` (the room game's link, the tournament's rules, the
         * room's game list, the one row of that name), the chain the Global
         * fan-out uses. A tie or an unknown name stores NULL, never a guess.
         */
        globalGameId?: string | null;
        /**
         * B1 (ADR 0054): the family this row joins (the family's first row id),
         * when the caller already knows it ("Also count this score in", a
         * Witness play landing on several Open-play tournaments). `null` means
         * "never link". Left undefined, a TYPED score into a tournament joins the
         * family of the same player's same score on the same table in ANOTHER
         * tournament of the room logged within ten minutes (a hand double-submit,
         * `handDoubleSubmitOf`).
         */
        samePlayOf?: number | null;
    }): Promise<number | null> {
        const db = await getDatabase();

        // v2.1.0: auto-resolve the active tournament for this room+game so
        // every score_history row carries submitted_during_tournament_id.
        // Tournament leaderboards use this as the primary filter (replaces the
        // submissions table as the source of truth for "best-score-during-
        // this-tournament"). Only populated when the game is ACTIVE — once
        // COMPLETED, the tournament window for that game is closed, so new
        // submissions don't count toward it.
        //
        // v2.155.1: this used to run its OWN name lookup with no ORDER BY,
        // which could disagree with the submit routes' `submissions` upsert
        // when a room had two ACTIVE games sharing a name in different
        // tournaments — the row landed on one tournament in `submissions` and
        // a DIFFERENT one here. `resolveSubmissionGame` is now the ONE answer
        // both paths share; see `SubmissionGameResolver.ts`.
        //
        // v2.155.3 — resolved BEFORE the dedup check below (was after), so
        // `isDuplicate` can constrain on the SAME tournament this row is
        // about to be stamped with: one play may be submitted to EACH
        // tournament currently running the table (Black Rose ACTIVE in both
        // Weekly Grind - VR and Daily Grind is two independent score events),
        // and only a re-send into the SAME tournament should be dropped.
        let submittedTournamentId = params.tournamentId ?? null;
        if (!submittedTournamentId && !params.skipTournamentLink && params.gameRoomId && params.gameName) {
            const { resolveSubmissionGame } = await import('./SubmissionGameResolver.js');
            const resolved = await resolveSubmissionGame({
                roomId: params.gameRoomId,
                gameName: params.gameName,
                gameId: params.gameId ?? null,
            });
            submittedTournamentId = resolved && resolved.status === 'ACTIVE' ? resolved.tournament_id : null;
        }

        // v2.125.1: returns the new row's id (null when deduped) so the submit
        // path can exclude it from the "previous best" computation.
        const submittedByUserId = normalizeSubmitterUserId(params.discordUserId);
        // `ownerKey` mirrors the rule the delete paths use to write a tombstone
        // (`submitted_by_user_id`, else the raw `discord_user_id`), so an
        // auto-posted replay is recognised as the play that was deleted.
        if (await ScoreHistoryService.isDuplicate({
            ...params,
            tournamentId: submittedTournamentId,
            ownerKey: submittedByUserId ?? params.discordUserId ?? null,
            createdAt: params.createdAt ?? null,
        })) return null;

        const submittedByAnonymousName =
            params.anonymousName ?? (submittedByUserId ? null : params.username);

        let globalGameId = params.globalGameId ?? null;
        if (params.globalGameId === undefined && params.gameName) {
            try {
                const { catalogueLinkFor } = await import('./CatalogueEntryResolver.js');
                const link = await catalogueLinkFor({
                    name: params.gameName, gameId: params.gameId ?? null,
                    tournamentId: submittedTournamentId, roomId: params.gameRoomId,
                });
                globalGameId = link && link !== 'tie' ? link.id : null;
            } catch (err) {
                // Never lose a score over its catalogue id; the row stays NULL.
                logWarn(`score_history: catalogue game for "${params.gameName}" not resolved: ${err}`);
            }
        }

        // B1 (ADR 0054): the family this row joins, if any.
        let samePlayOf = params.samePlayOf ?? null;
        if (params.samePlayOf === undefined && !params.skipTournamentLink && submittedTournamentId
            && params.gameRoomId && (params.source === 'tournament' || params.source === 'community')) {
            samePlayOf = await ScoreHistoryService.handDoubleSubmitOf({
                gameRoomId: params.gameRoomId, gameName: params.gameName, score: params.score,
                username: params.username, submittedByUserId, tournamentId: submittedTournamentId,
                at: params.createdAt ?? null,
            });
        }

        // `created_at` is named in the column list ONLY when the caller
        // supplied one — otherwise the column is left off entirely so the
        // table's `CURRENT_TIMESTAMP` default applies, exactly as before.
        const withCreatedAt = !!params.createdAt;
        const inserted = await db.run(
            `INSERT INTO score_history (
                game_name, game_room_id, game_id, iscored_username, discord_user_id, score, photo_url, source,
                submitted_from_room_id, submitted_during_tournament_id, submitted_by_user_id,
                submitted_by_anonymous_name, merged_from_anonymous_identity_id, platform,
                engine, device, global_game_id, same_play_of${withCreatedAt ? ', created_at' : ''}
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?${withCreatedAt ? ', ?' : ''})`,
            ...[
                params.gameName, params.gameRoomId, params.gameId || null,
                params.username, params.discordUserId || 'SYSTEM',
                params.score, params.photoUrl || null, params.source,
                params.gameRoomId, submittedTournamentId, submittedByUserId, submittedByAnonymousName,
                params.platform ?? null,
                params.engine || UNKNOWN, params.device || UNKNOWN, globalGameId, samePlayOf,
                ...(withCreatedAt ? [params.createdAt] : []),
            ],
        );

        // Sprint 6.5: any Discord-authenticated score establishes room membership.
        // addMember is sentinel-aware, so SYSTEM/ANON/etc. calls are no-ops.
        // Skipped entirely for a room-less Throwdown — there is no room to join,
        // and passing null here would write a membership row pointing nowhere.
        if (params.gameRoomId) {
            await RoomMembershipService.addMember(submittedByUserId, params.gameRoomId, 'submission');
        }
        const newId = typeof inserted.lastID === 'number' ? inserted.lastID : null;
        // G14 (ADR 0037) - every landed score is an activity row. A witness
        // ('vpx') landing is recorded by the ingest's trail instead, with its
        // device and verdict, so it is not written twice.
        if (params.source !== 'vpx') {
            void ActivityLogService.record({
                roomId: params.gameRoomId,
                category: 'score',
                eventType: 'score_landed',
                userId: submittedByUserId,
                playerAlias: params.username,
                tournamentId: submittedTournamentId,
                gameId: params.gameId ?? null,
                gameName: params.gameName,
                source: params.source,
                score: params.score,
                summary: `Score ${fmtScore(params.score)} landed on ${params.gameName} (${SCORE_SOURCE_LABEL[params.source] ?? params.source})`,
                details: { scoreHistoryId: newId, platform: params.platform ?? null, ...(samePlayOf != null ? { samePlayOf } : {}) },
                dedupeKey: newId != null ? `sh:${newId}` : null,
                createdAt: params.createdAt ?? null,
            });
        }
        return newId;
    }

    /**
     * B1 (ADR 0054) - the hand double-submit: the same player typed the same
     * score on the same table into ANOTHER tournament of the room within ten
     * minutes. That is one play counting in two tournaments, so the new row
     * joins the earlier row's family (still its own board row; the caller sends
     * no second Global copy and no second Lobby post). Only typed rows link this
     * way, and never to a family that already has a row in this tournament.
     * Returns the family's first row id, or null.
     */
    static async handDoubleSubmitOf(p: {
        gameRoomId: string; gameName: string; score: number; username: string;
        submittedByUserId: string | null; tournamentId: string; at: string | null;
    }): Promise<number | null> {
        const db = await getDatabase();
        const at = p.at ?? new Date().toISOString().slice(0, 19).replace('T', ' ');
        const row = await db.get<{ root: number }>(
            `SELECT ${samePlayKeySql('sh')} AS root FROM score_history sh
             WHERE sh.game_room_id = ? AND LOWER(sh.game_name) = LOWER(?) AND sh.score = ?
               AND ${p.submittedByUserId ? 'sh.submitted_by_user_id = ?' : '(sh.submitted_by_user_id IS NULL AND LOWER(sh.iscored_username) = LOWER(?))'}
               AND sh.source IN ('tournament', 'community')
               AND sh.submitted_during_tournament_id IS NOT NULL AND sh.submitted_during_tournament_id <> ?
               AND sh.orphaned_at IS NULL
               AND ABS(julianday(sh.created_at) - julianday(?)) * 86400 <= ?
               AND NOT EXISTS (
                   SELECT 1 FROM score_history o
                   WHERE (o.id = ${samePlayKeySql('sh')} OR o.same_play_of = ${samePlayKeySql('sh')})
                     AND o.submitted_during_tournament_id = ?)
             ORDER BY ABS(julianday(sh.created_at) - julianday(?)) ASC, sh.id ASC
             LIMIT 1`,
            p.gameRoomId, p.gameName, p.score, p.submittedByUserId ?? p.username,
            p.tournamentId, at, SAME_PLAY_AUTO_LINK_SEC, p.tournamentId, at,
        );
        return row?.root ?? null;
    }

    /** B1 - is this row a later row of a family (so its play is already announced and on Global)? */
    static async isLinkedCopy(historyId: number | null | undefined): Promise<boolean> {
        if (historyId == null) return false;
        const db = await getDatabase();
        const row = await db.get<{ same_play_of: number | null }>('SELECT same_play_of FROM score_history WHERE id = ?', historyId);
        return row?.same_play_of != null;
    }

    /**
     * B1 (ADR 0054) - does this play already have its Global copy? True when
     * any OTHER row of the family has a live `global_scores` copy. A linked
     * row skips the Global fan-out only then: when the play's first row made
     * none (its game had no catalogue link yet, B37, or the fan-out was
     * refused), the linked row is the play's chance and fans out as usual.
     */
    static async playHasGlobalCopy(historyId: number | null | undefined): Promise<boolean> {
        if (historyId == null) return false;
        for (const member of await this.familyOf(historyId)) {
            if (member.id === historyId) continue;
            if ((await this.globalCopies(member)).copies.length > 0) return true;
        }
        return false;
    }

    /**
     * B1 (ADR 0054) - every row of this score's family (one play counting in
     * several tournaments), the score itself included, lowest id first. A score
     * in no family is a family of one.
     */
    static async familyOf(historyId: number): Promise<DeletableScoreRow[]> {
        const db = await getDatabase();
        const own = await db.get<{ root: number }>(
            'SELECT COALESCE(same_play_of, id) AS root FROM score_history WHERE id = ?', historyId,
        );
        if (!own) return [];
        return db.all<DeletableScoreRow[]>(
            `SELECT ${DELETABLE_COLUMNS} FROM score_history
             WHERE id = ? OR same_play_of = ?
             ORDER BY id`,
            own.root, own.root,
        );
    }

    /**
     * B1 (ADR 0054) - this score's tournament and the OTHER rows of its play
     * (tournament name + row id), for the delete confirm. Null when not found.
     */
    static async samePlay(historyId: number): Promise<{
        historyId: number; gameRoomId: string | null; tournamentName: string | null;
        others: Array<{ historyId: number; tournamentName: string | null }>;
    } | null> {
        const family = await this.familyOf(historyId);
        const own = family.find(r => r.id === historyId);
        if (!own) return null;
        const db = await getDatabase();
        const name = async (id: string | null | undefined) => id
            ? (await db.get<{ name: string }>('SELECT name FROM tournaments WHERE id = ?', id))?.name ?? null
            : null;
        const others = [];
        for (const r of family) {
            if (r.id !== historyId) others.push({ historyId: r.id, tournamentName: await name(r.submitted_during_tournament_id) });
        }
        return { historyId, gameRoomId: own.game_room_id, tournamentName: await name(own.submitted_during_tournament_id), others };
    }

    /**
     * B1 (ADR 0054) - a delete takes the WHOLE family: every row goes through
     * `deleteEvent`, each with its own tombstone (the sync suppression on its
     * card, or the play-scoped one for an auto-posted row), so neither the
     * poller nor a cabinet replay can bring any of them back. The one Global
     * copy, the community twin, the photo and the Lobby line go with the last
     * row (each is kept while another row of the play still needs it).
     * Returns the ids deleted.
     */
    static async deleteFamily(row: DeletableScoreRow, actorId: string): Promise<number[]> {
        const family = await this.familyOf(row.id);
        const rows = family.length > 0 ? family : [row];
        const ids: number[] = [];
        // Later rows first, so the first row (the one the Global copy and the
        // Lobby line were made for) is the last to go.
        for (const member of [...rows].sort((a, b) => b.id - a.id)) {
            await this.deleteEvent(member, actorId);
            ids.push(member.id);
        }
        return ids;
    }

    /**
     * B1 (ADR 0054) - a correction edits the WHOLE family, each row through
     * `correctScore` (its card's recompute, its downward tombstone). The Global
     * copy and the community twin move once, with the last row corrected.
     * Machine-reported rows stay uneditable (`correctScore` throws for them).
     * Returns the clicked row's result and the ids corrected.
     */
    static async correctFamily(
        row: DeletableScoreRow, newScore: number, actorId: string,
    ): Promise<{ resolvedGameId: string | null; suppressedAt: number | null; ids: number[] }> {
        const family = await this.familyOf(row.id);
        const rows = family.length > 0 ? family : [row];
        if (rows.some(r => isMachineReportedScore(r.source))) throw new ScoreNotEditableError();
        let own: { resolvedGameId: string | null; suppressedAt: number | null } = { resolvedGameId: null, suppressedAt: null };
        const ids: number[] = [];
        for (const member of rows) {
            if (member.score === newScore) continue;
            const result = await this.correctScore(member, newScore, actorId);
            if (member.id === row.id) own = result;
            ids.push(member.id);
        }
        return { ...own, ids };
    }

    /**
     * Fetch the columns the per-row delete machinery needs. Separate from
     * `deleteEvent` so callers can run their own authorization/ownership checks
     * against the row before deleting it.
     */
    static async getDeletableRow(historyId: number): Promise<DeletableScoreRow | undefined> {
        const db = await getDatabase();
        return db.get<DeletableScoreRow>(
            `SELECT ${DELETABLE_COLUMNS} FROM score_history WHERE id = ?`,
            historyId,
        );
    }

    /**
     * v2.9.0 per-row score deletion, extracted from the
     * `DELETE /:roomId/score-history/:historyId` route in S23.6 so the score-report
     * resolution path can reuse it instead of forking the recompute.
     *
     * Does, in order: drop the row → delete its evidence photo from disk →
     * write the `deleted_score_suppressions` tombstone (so `ScoreSyncPoller`
     * can't re-import it on the next cycle) → recompute the corresponding
     * `submissions` row from what's left → invalidate + broadcast.
     *
     * Authorization is the CALLER's job — this method assumes it's already been
     * decided.
     *
     * v2.108.0 widens the accepted sources from `('tournament','sync')` to
     * include `'community'`, and adds the two cascades that gap implied:
     * `deleteCommunityScoreTwin` (the community_scores twin of the deleted
     * score_history row) and `softDeleteFannedOutGlobalScore` (the
     * global_scores fan-out). Both are best-effort, take at most one copy, and
     * never one a kept score needs (`chooseSpareCopy`).
     *
     * B47: the tombstone, the recompute and the board refresh go to the score's
     * OWN card (`ownGameId`) or to none, and its Lobby line goes with it.
     */
    /**
     * v2.156.0 (ADR 0024) — tombstone an AUTO-POSTED row's play so the next
     * cabinet replay / AtGames pull cannot re-create it. A no-op for every
     * other source. `score` overrides the row's value.
     *
     * Every delete path that removes a `'vpx'`/`'atgames'` `score_history` row
     * calls this — `deleteEvent`, the ban content cascade and the admin "wipe
     * player from game" route. (`correctScore` used to as well; since
     * 2026-10-25 it refuses those rows outright.)
     */
    static async recordAutoSuppressionForRow(
        row: Pick<DeletableScoreRow, 'source' | 'submitted_by_user_id' | 'discord_user_id' | 'game_name' | 'score' | 'created_at' | 'game_room_id'>,
        actorId: string | null,
        score: number = row.score,
    ): Promise<void> {
        if (!isAutoScoreSource(row.source)) return;
        const ownerKey = row.submitted_by_user_id || row.discord_user_id;
        if (!ownerKey) return;
        await AutoScoreSuppressionService.record({
            source: row.source,
            ownerKey,
            gameName: row.game_name,
            score,
            playedAt: row.created_at ?? null,
            gameRoomId: row.game_room_id,
            deletedBy: actorId,
        });
    }

    /**
     * `opts` (B22) is for `TableScoreRemovalService`, which deletes many rows as
     * one action: `bulk` leaves the activity row and the board broadcast to it,
     * `keepGlobalCopy` leaves a Global copy that is also a kept score's.
     */
    static async deleteEvent(
        row: DeletableScoreRow, actorId: string, opts: { bulk?: boolean; keepGlobalCopy?: boolean } = {},
    ): Promise<void> {
        const db = await getDatabase();
        const autoPosted = isAutoScoreSource(row.source);
        // v2.156.0 (ADR 0024) — an auto-posted play is tombstoned BEFORE the
        // row goes, so there is no window in which a concurrent replay could
        // slip back in between the delete and the tombstone.
        if (autoPosted) {
            await this.recordAutoSuppressionForRow(row, actorId);
        }
        // Read from the row itself, so before it goes.
        const ownGameId = await this.ownGameId(row);
        await db.run('DELETE FROM score_history WHERE id = ?', row.id);

        // G14 (ADR 0037) - the delete is an activity row, whoever did it.
        if (!opts.bulk) void ActivityLogService.record({
            roomId: row.game_room_id,
            category: 'score',
            eventType: 'score_deleted',
            userId: row.submitted_by_user_id,
            playerAlias: row.iscored_username,
            actorUserId: actorId,
            tournamentId: row.submitted_during_tournament_id ?? null,
            gameId: row.game_id,
            gameName: row.game_name,
            source: row.source,
            score: row.score,
            summary: `Score ${fmtScore(row.score)} on ${row.game_name} deleted`,
            details: { scoreHistoryId: row.id, selfDelete: !!row.submitted_by_user_id && row.submitted_by_user_id === actorId },
        });

        // v2.108.0 (B1) — community cascade. `community_scores` is the ONLY
        // score table `score_history` does not already stand in for: the admin
        // "wipe player from game" path deliberately leaves it alone so
        // `RoomScoresService` can read `score_history` alone without a UNION
        // resurrecting wiped rows. Per-row self-delete is the opposite case —
        // the player asked for THIS score to be gone — so here (and ONLY here)
        // the twin row goes too. The wipe path's semantics are untouched.
        if (row.source === 'community') {
            await this.deleteCommunityScoreTwin(row);
        }

        // v2.108.0 (B2) — global fan-out cleanup, every source. One-way by
        // design: the reverse direction (global self-delete → room tables) is
        // still not wired.
        if (!opts.keepGlobalCopy) await this.softDeleteFannedOutGlobalScore(row, actorId);

        // S12: remove the score's evidence photo from disk (best-effort, never
        // throws), unless a score or Global copy that stays still shows it. A
        // bulk delete has already worked out which photos stay.
        if (row.photo_url && (opts.bulk || !await this.photoStillShown(row.photo_url))) {
            deleteScorePhotoFiles([row.photo_url]);
        }

        // Tombstone for the sync poller (see deleted_score_suppressions doc),
        // suppressing at MAX(existing, deleted_score) so a player who deletes
        // their 5000, then their 4000, doesn't accidentally lower the
        // threshold and let iScored re-import the 5000 on the next poll.
        //
        // Written for EVERY source, not just sync/tournament: web submissions
        // (source='community' since the login-mandate era) are pushed to
        // iScored too (IScoredSubmitSync), so on a mirrored board the poller
        // would re-import a deleted community score just the same. On rooms
        // with iScored off the tombstone is inert — cheap insurance either way.
        //
        // v2.156.0 (ADR 0024) — NOT for auto-posted rows ('vpx'/'atgames'):
        // those are never pushed to iScored, so there is nothing for the
        // poller to re-import, and this table's MAX-score threshold would
        // suppress every unrelated LOWER synced score the player posts on
        // this game later. Their tombstone is the play-scoped one above.
        if (ownGameId && !autoPosted) {
            await db.run(
                `INSERT INTO deleted_score_suppressions
                    (game_id, iscored_username_lower, suppressed_score, deleted_at, deleted_by_user_id)
                 VALUES (?, LOWER(?), ?, datetime('now'), ?)
                 ON CONFLICT(game_id, iscored_username_lower) DO UPDATE SET
                    suppressed_score = MAX(suppressed_score, excluded.suppressed_score),
                    deleted_at = datetime('now'),
                    deleted_by_user_id = excluded.deleted_by_user_id`,
                ownGameId, row.iscored_username, row.score, actorId,
            );
        }

        if (ownGameId) {
            await this.recomputeBest(ownGameId, row);
            const { LeaderboardService } = await import('./LeaderboardService.js');
            await LeaderboardService.invalidate(ownGameId);
            if (!opts.bulk) {
                const { emitLeaderboardUpdated } = await import('../api/websocket.js');
                emitLeaderboardUpdated(row.game_room_id, { gameId: ownGameId });
            }
        } else {
            await this.recomputeClosedCopies(row);
        }

        if (!opts.bulk) await this.deleteLobbyLine(row);

        logInfo(`score_history#${row.id} deleted by ${actorId} (player ${row.iscored_username}, score ${row.score}, game ${row.game_id || row.game_name})`);
    }

    /**
     * v2.108.0 (B1) — delete the `community_scores` row that
     * `CommunityScoreService.submitScore` wrote alongside this `score_history`
     * row.
     *
     * ## The match key, and why it is this one
     *
     * `submitScore` dual-writes both tables from the SAME locals in one call,
     * so the columns that are guaranteed byte-identical across the pair are:
     * `game_room_id`, `game_name`, `iscored_username` (both get
     * `effectiveUsername`, the first-claim-resolved name), `score`, and
     * `submitted_by_user_id` (both get `normalizeSubmitterUserId(discordUserId)`).
     * The key below is exactly that set.
     *
     * Deliberately EXCLUDED: `discord_user_id` — the two writers use different
     * guest sentinels for the same submission (`'SYSTEM'` in score_history,
     * `'ANON'` in community_scores), so matching on it would miss every guest
     * row. Also excluded: `created_at` proximity — the shared columns already
     * identify the pair, and a timestamp window would only add a way to miss.
     *
     * `submitted_by_user_id` is compared with `IS` (NULL-safe in SQLite) so an
     * anonymous row matches its anonymous twin and never a logged-in row that
     * happens to share the name and score.
     *
     * Which copy goes, when there are several or a kept score has the same
     * player, table and number: `chooseSpareCopy`. Zero matches is normal
     * (pre-dual-write legacy rows, freeplay paths that log `source='community'`
     * without a community_scores twin) — logged at DEBUG.
     */
    /**
     * Which card is this score on? Null when none is: free play, or a game that
     * was removed. Then nothing on any card may change.
     *
     * `row.game_id` is a TRANSIENT pointer (v2.75.1 doctrine): web submissions
     * write it as NULL from the start, and rotation NULLs it on synced rows
     * later. Such a row is placed by `scoreOnCardSql` (its tournament and its
     * run), never by name alone, which is how one tournament's delete reached
     * another's live card (B47). Should two games fit, the stricter
     * `scoreOfGameSql` match goes first, then the live one.
     */
    static async ownGameId(row: Pick<DeletableScoreRow, 'id' | 'game_id'>): Promise<string | null> {
        if (row.game_id) return row.game_id;
        const db = await getDatabase();
        const game = await db.get<{ id: string }>(
            `SELECT g.id FROM score_history sh
             JOIN games g ON ${scoreOnCardSql('sh', 'g')} AND g.status NOT IN ('QUEUED', 'SCHEDULED')
             LEFT JOIN tournaments t ON t.id = g.tournament_id
             WHERE sh.id = ? AND COALESCE(g.game_room_id, t.game_room_id) = sh.game_room_id
             ORDER BY ${scoreOfGameSql('sh', 'g')} DESC, CASE g.status WHEN 'ACTIVE' THEN 0 ELSE 1 END, g.start_date DESC
             LIMIT 1`,
            row.id,
        );
        return game?.id ?? null;
    }

    /**
     * Set this player's `submissions` row on one card to the best score they
     * have left there, or remove it. Submissions is best-per-player-per-game
     * and EVERY submit path writes it, so every source counts; it is what the
     * rotation close picks the winner from, so only scores on THIS card do.
     */
    private static async recomputeBest(gameId: string, row: DeletableScoreRow): Promise<void> {
        const db = await getDatabase();
        const submissionId = `${gameId}-${row.iscored_username.toLowerCase()}`;
        const best = await db.get<{ score: number; created_at: string; photo_url: string | null }>(
            `SELECT sh.score, sh.created_at, sh.photo_url
             FROM games g
             JOIN score_history sh ON sh.game_room_id IS ?
                AND LOWER(sh.iscored_username) = LOWER(?)
                AND (sh.id = ? OR ${scoreOnCardSql('sh', 'g')})
             WHERE g.id = ? AND sh.orphaned_at IS NULL
             ORDER BY sh.score DESC, sh.created_at ASC
             LIMIT 1`,
            row.game_room_id, row.iscored_username, row.id, gameId,
        );
        if (best) {
            // The photo goes with its score (B49); one on a best that stays is kept.
            await db.run(
                `UPDATE submissions SET score = ?, timestamp = ?,
                    photo_url = CASE WHEN score = ? AND photo_url IS NOT ? THEN photo_url ELSE ? END
                 WHERE id = ?`,
                best.score, best.created_at, best.score, row.photo_url, best.photo_url, submissionId);
        } else {
            await db.run('DELETE FROM submissions WHERE id = ?', submissionId);
        }
    }

    /**
     * A score typed after a card closed is free play, but until B49 the submit
     * paths also put it in that closed card's `submissions`. So when a score on no card is
     * deleted or corrected, a closed card still holding exactly that number,
     * with no score of its own behind it, is recomputed. Open cards never are.
     */
    private static async recomputeClosedCopies(row: DeletableScoreRow): Promise<void> {
        const db = await getDatabase();
        const cards = await db.all<Array<{ id: string }>>(
            `SELECT g.id FROM games g
             LEFT JOIN tournaments t ON t.id = g.tournament_id
             JOIN submissions s ON s.id = g.id || '-' || ? AND s.score = ?
             WHERE COALESCE(g.game_room_id, t.game_room_id) = ?
               AND LOWER(g.name) = LOWER(?)
               AND NOT ${openCardSql('g', 't')}
               AND NOT EXISTS (
                   SELECT 1 FROM score_history sh
                   WHERE sh.game_room_id = ? AND LOWER(sh.iscored_username) = LOWER(?)
                     AND sh.score = ? AND sh.orphaned_at IS NULL AND ${scoreOnCardSql('sh', 'g')})`,
            row.iscored_username.toLowerCase(), row.score, row.game_room_id, row.game_name,
            row.game_room_id, row.iscored_username, row.score,
        );
        for (const card of cards) await this.recomputeBest(card.id, row);
    }

    /** Does a score, or a Global copy, that is still there show this photo? */
    private static async photoStillShown(photoUrl: string): Promise<boolean> {
        const db = await getDatabase();
        return !!await db.get(
            `SELECT 1 FROM score_history WHERE photo_url = ?
             UNION ALL SELECT 1 FROM global_scores WHERE photo_url = ? AND deleted_at IS NULL LIMIT 1`,
            photoUrl, photoUrl,
        );
    }

    /** Take the deleted score's own line out of the Lobby, unless another of the player's scores still explains it. */
    private static async deleteLobbyLine(row: DeletableScoreRow): Promise<void> {
        if (!row.game_room_id) return;
        try {
            const db = await getDatabase();
            const kept = await db.all<DeletableScoreRow[]>(
                `SELECT submitted_by_user_id, discord_user_id, iscored_username, score FROM score_history
                 WHERE game_room_id = ? AND LOWER(game_name) = LOWER(?) AND score = ? AND orphaned_at IS NULL`,
                row.game_room_id, row.game_name, row.score,
            );
            const { LobbyFeedService } = await import('./LobbyFeedService.js');
            const ids = await LobbyFeedService.linesAnnouncing(row.game_room_id, row.game_name, [row], kept);
            for (const id of ids) await db.run('DELETE FROM lobby_feed_events WHERE id = ?', id);
        } catch (err) {
            logDebug(`Lobby line cleanup failed for score_history#${row.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    /**
     * Admin score CORRECTION — change a score's value in place.
     *
     * ## Why this exists
     *
     * Owner incident, 2026-08-30: a player typed one digit too many
     * (`66,661,589,860` for `6,666,158,980`) on a Daily Grind table that had
     * since rotated to COMPLETED. Arcaid had no edit path at any privilege
     * level, so the only two remedies were both wrong:
     *
     *   - DELETE the row. That writes a `deleted_score_suppressions` tombstone
     *     at the WRONG (inflated) value, drops the player to their previous
     *     best — which in that incident handed the win to a different player —
     *     and there is no way to put the right number back, because every
     *     submit path requires `games.status = 'ACTIVE'`.
     *   - Hand-written SQL against production, across three tables.
     *
     * A typo in an otherwise-valid score is not moderation. It needs an
     * UPDATE, and that is all this is.
     *
     * ## What it deliberately does NOT do
     *
     * No tombstone on the corrected row (a tombstone means "this score should
     * not exist"; this one should, at a different value), no photo cleanup
     * (the evidence still belongs to the score), and none of the submit-time
     * side effects — no lobby-feed event, no score toast, no notifications, no
     * Global fan-out CREATION. A correction is bookkeeping, not a new score,
     * and re-announcing it would tell the room somebody just played.
     *
     * ## The iScored guard
     *
     * `IScoredApiClient` can submit a score but cannot edit or delete one, so
     * on a room mirrored to iScored the old value survives on their board and
     * `ScoreSyncPoller` would re-import it within a cycle — silently undoing
     * the correction. When the value goes DOWN we therefore tombstone at the
     * OLD score, which is exactly what the poller's `score <= suppressed_score`
     * skip needs. The cost is real and bounded: a later genuine score for this
     * player on this game that falls between the new and old values is also
     * suppressed until an admin clears it (Manage Scores → Suppressions).
     * Corrections UPWARD need no guard — the poller only ever raises a score.
     *
     * The guard is skipped entirely when the room resolves to NO iScored
     * credentials, because then the poller never reads that room and the
     * tombstone could only ever cost the admin a future score (owner request,
     * 2026-08-31, after RTX_Pinball dropped iScored). The predicate is
     * `getIScoredCredsForRoom` — the SAME resolution the poller uses to decide
     * whether to poll at all — rather than a bare `ISCORED_ENABLED` read, so
     * "disabled", "partially configured" and "no env fallback" cannot disagree
     * between the two. `deleteEvent`'s tombstone is deliberately left
     * unconditional: there the row is GONE, so a stray suppression is the
     * cheaper mistake.
     *
     * ## Machine-reported scores are not editable (2026-10-25)
     *
     * A `'vpx'` (Arcaid Witness) or `'atgames'` (cabinet pull) row is refused
     * with `ScoreNotEditableError` for EVERY caller, admins included — the
     * number is the evidence (`src/utils/scoreCorrectionPolicy.ts`). Checked
     * here as well as in the route so no future caller can edit one. A wrong
     * machine score is deleted instead; `deleteEvent` tombstones its play.
     *
     * Authorization is the CALLER's job (see the route's tiers).
     */
    static async correctScore(
        row: DeletableScoreRow,
        newScore: number,
        actorId: string,
    ): Promise<{ resolvedGameId: string | null; suppressedAt: number | null }> {
        if (isMachineReportedScore(row.source)) {
            throw new ScoreNotEditableError();
        }
        if (!Number.isInteger(newScore) || newScore < 0) {
            throw new Error('A corrected score must be a non-negative integer');
        }
        const db = await getDatabase();
        const oldScore = row.score;

        // Both twin lookups match on the OLD score, so they run BEFORE the update.
        const communityTwinId = row.source === 'community'
            ? await this.findCommunityScoreTwinId(row)
            : null;
        const globalScoreId = await this.findFannedOutGlobalScoreId(row);

        await db.run('UPDATE score_history SET score = ? WHERE id = ?', newScore, row.id);
        void ActivityLogService.record({
            roomId: row.game_room_id,
            category: 'score',
            eventType: 'score_corrected',
            userId: row.submitted_by_user_id,
            playerAlias: row.iscored_username,
            actorUserId: actorId,
            tournamentId: row.submitted_during_tournament_id ?? null,
            gameId: row.game_id,
            gameName: row.game_name,
            source: row.source,
            score: newScore,
            summary: `Score on ${row.game_name} corrected ${fmtScore(oldScore)} -> ${fmtScore(newScore)}`,
            details: { scoreHistoryId: row.id, oldScore, newScore },
        });

        if (communityTwinId !== null) {
            await db.run('UPDATE community_scores SET score = ? WHERE id = ?', newScore, communityTwinId);
            logInfo(`Community cascade: community_scores#${communityTwinId} corrected with score_history#${row.id}`);
        }
        if (globalScoreId !== null) {
            // Direct UPDATE rather than GlobalScoreService: it has no "correct"
            // verb, and its create path would re-run the submit-time side
            // effects this must not.
            await db.run('UPDATE global_scores SET score = ? WHERE id = ?', newScore, globalScoreId);
            const { GlobalLeaderboardService } = await import('./GlobalLeaderboardService.js');
            await GlobalLeaderboardService.invalidateAll();
            logInfo(`Global fan-out: global_scores#${globalScoreId} corrected with score_history#${row.id}`);
        }

        const resolvedGameId = await this.ownGameId(row);

        let suppressedAt: number | null = null;
        if (resolvedGameId && newScore < oldScore
            && await this.roomSyncsToIScored(row.game_room_id)) {
            await db.run(
                `INSERT INTO deleted_score_suppressions
                    (game_id, iscored_username_lower, suppressed_score, deleted_at, deleted_by_user_id)
                 VALUES (?, LOWER(?), ?, datetime('now'), ?)
                 ON CONFLICT(game_id, iscored_username_lower) DO UPDATE SET
                    suppressed_score = MAX(suppressed_score, excluded.suppressed_score),
                    deleted_at = datetime('now'),
                    deleted_by_user_id = excluded.deleted_by_user_id`,
                resolvedGameId, row.iscored_username, oldScore, actorId,
            );
            suppressedAt = oldScore;
        }

        if (resolvedGameId) {
            await this.recomputeBest(resolvedGameId, row);
            const { LeaderboardService } = await import('./LeaderboardService.js');
            await LeaderboardService.invalidate(resolvedGameId);
            const { emitLeaderboardUpdated } = await import('../api/websocket.js');
            emitLeaderboardUpdated(row.game_room_id, { gameId: resolvedGameId });
        } else {
            await this.recomputeClosedCopies(row);
        }

        logInfo(
            `score_history#${row.id} corrected by ${actorId}: ${oldScore} -> ${newScore} ` +
            `(player ${row.iscored_username}, game ${row.game_name})` +
            (suppressedAt !== null ? ` [iScored re-import suppressed at ${suppressedAt}]` : ''),
        );
        return { resolvedGameId, suppressedAt };
    }

    /**
     * May the person who SUBMITTED this score correct it themselves?
     *
     * Owner ruling 2026-08-31: "I want players to be able to edit their own
     * scores just as easily, unless the card is locked — in which case they
     * will need an admin."
     *
     * **"Locked" means the game is no longer ACTIVE.** That is not a new flag:
     * it is the same line the submission sheet already draws
     * (`isCooldownLocked` = `gameStatus !== 'ACTIVE'`), and both admin lock
     * affordances — "Force Complete" and "Lock on iScored" — move a game out of
     * ACTIVE. So a player may fix their own typo while the round is still
     * running, and once it closes and the result is settled the correction
     * becomes an admin action. Adding a separate `games.locked` column would
     * have created a second, drifting answer to the same question.
     *
     * The card is the score's own (`ownGameId`), so a table rotating back round
     * does not re-open editing on a player's scores from the PREVIOUS run of
     * it, and a second tournament on the same table changes nothing. A score on
     * no card (free play) is open while the room has the table live at all.
     *
     * An admin-VERIFIED row is closed to its owner regardless: an admin
     * asserted that exact number, and letting the owner change it afterwards
     * would leave the verification badge attached to a value nobody checked.
     *
     * A Sanctioned or Limited-attempts tournament closes it too (`'integrity'`,
     * owner ruling 2026-10-25 — `isSelfCorrectionLocked`).
     *
     * Returns the reason on refusal so the route can say which rule applied.
     * Admins bypass this entirely — see the route's tiers.
     */
    static async ownerCorrectionWindow(
        row: DeletableScoreRow,
    ): Promise<{ open: true } | { open: false; reason: 'locked' | 'verified' | 'integrity' }> {
        if (row.verified_at) return { open: false, reason: 'verified' };
        const db = await getDatabase();
        const ownGameId = await this.ownGameId(row);
        if (!ownGameId && row.submitted_during_tournament_id) return { open: false, reason: 'locked' };
        const active = await db.get<{ integrity_mode: string | null; max_attempts: number | null }>(
            `SELECT t.integrity_mode, t.max_attempts FROM games g
             LEFT JOIN tournaments t ON t.id = g.tournament_id
             WHERE ${ownGameId ? 'g.id = ?' : 'COALESCE(g.game_room_id, t.game_room_id) = ? AND LOWER(g.name) = LOWER(?)'}
               AND g.status = 'ACTIVE'
             ORDER BY g.created_at DESC
             LIMIT 1`,
            ...(ownGameId ? [ownGameId] : [row.game_room_id, row.game_name]),
        );
        if (!active) return { open: false, reason: 'locked' };
        // 2026-10-25 — Sanctioned play and Limited attempts close self-correction
        // outright: those tournaments exist to make the board trustworthy, and a
        // player-edited number is exactly what they rule out.
        if (isSelfCorrectionLocked(active)) return { open: false, reason: 'integrity' };
        return { open: true };
    }

    /**
     * Does `ScoreSyncPoller` actually read this room from iScored?
     *
     * Answered by the poller's own credential resolution, so a room that is
     * switched off, half-configured, or relying on an absent env fallback all
     * give the same answer here as they do there. A NULL room (a Throwdown —
     * `score_history.game_room_id` is nullable since migration 164) is never
     * synced: Throwdowns have no iScored integration by construction, and
     * falling through to the env account would be wrong on top of that.
     *
     * Never throws — a settings-read failure degrades to "yes, it might sync",
     * which keeps the protective tombstone rather than dropping it on an error.
     */
    private static async roomSyncsToIScored(gameRoomId: string | null): Promise<boolean> {
        if (!gameRoomId) return false;
        try {
            const { getIScoredCredsForRoom } = await import('../utils/iscoredCreds.js');
            return !!(await getIScoredCredsForRoom(gameRoomId));
        } catch (err) {
            logDebug(`iScored creds check failed for room ${gameRoomId}; assuming it syncs: ${err instanceof Error ? err.message : String(err)}`);
            return true;
        }
    }

    /**
     * Which of several identical copies of a score may go with it (B47)? Each
     * kept score that is the same play (player, number, table) needs one, so
     * one goes only when there are more copies than kept scores: never two,
     * and never the last one a kept score has. Of the spares, the one with the
     * deleted score's photo, else the nearest in time; a copy with a kept
     * score's photo is that score's.
     */
    private static chooseSpareCopy<T extends { photo_url: string | null; at: string | null }>(
        row: DeletableScoreRow, copies: T[], kept: Array<{ photo_url: string | null }>,
    ): T | null {
        if (copies.length <= kept.length) return null;
        const keptPhotos = new Set(kept.map(k => k.photo_url).filter(p => p && p !== row.photo_url));
        const time = (v?: string | null) => (v ? Date.parse(/[TZ]/.test(v) ? v : `${v.replace(' ', 'T')}Z`) : NaN);
        const away = (c: T) => Math.abs(time(c.at) - time(row.created_at)) || 0;
        const own = (c: T) => (row.photo_url && c.photo_url === row.photo_url ? 0 : 1);
        return copies.filter(c => !keptPhotos.has(c.photo_url))
            .sort((a, b) => own(a) - own(b) || away(a) - away(b))[0] ?? null;
    }

    private static async communityCopies(row: DeletableScoreRow) {
        const db = await getDatabase();
        return db.all<Array<{ id: number; photo_url: string | null; at: string | null }>>(
            `SELECT id, photo_url, created_at AS at FROM community_scores
             WHERE game_room_id = ?
               AND LOWER(game_name) = LOWER(?)
               AND LOWER(iscored_username) = LOWER(?)
               AND score = ?
               AND submitted_by_user_id IS ?
               AND orphaned_at IS NULL
             ORDER BY id`,
            row.game_room_id, row.game_name, row.iscored_username, row.score,
            row.submitted_by_user_id,
        );
    }

    /** For a CORRECTION: the one copy to change, or null when it is not clear which. */
    private static async findCommunityScoreTwinId(row: DeletableScoreRow): Promise<number | null> {
        const candidates = await this.communityCopies(row);
        if (candidates.length !== 1) {
            logDebug(
                `Community cascade skipped for score_history#${row.id}: ${candidates.length} community_scores candidates ` +
                `(room ${row.game_room_id}, game "${row.game_name}", player "${row.iscored_username}", score ${row.score})`,
            );
            return null;
        }
        return candidates[0]!.id;
    }

    private static async deleteCommunityScoreTwin(row: DeletableScoreRow): Promise<void> {
        try {
            const db = await getDatabase();
            const kept = await db.all<Array<{ photo_url: string | null }>>(
                `SELECT photo_url FROM score_history
                 WHERE id <> ? AND source = 'community' AND game_room_id = ?
                   AND LOWER(game_name) = LOWER(?) AND LOWER(iscored_username) = LOWER(?)
                   AND score = ? AND submitted_by_user_id IS ? AND orphaned_at IS NULL`,
                row.id, row.game_room_id, row.game_name, row.iscored_username, row.score, row.submitted_by_user_id,
            );
            const copies = await this.communityCopies(row);
            const copy = this.chooseSpareCopy(row, copies, kept);
            if (!copy) {
                logDebug(`Community cascade skipped for score_history#${row.id}: ${copies.length} copies, ${kept.length} kept scores need one`);
                return;
            }
            await db.run('DELETE FROM community_scores WHERE id = ?', copy.id);
            logInfo(`Community cascade: community_scores#${copy.id} deleted with score_history#${row.id}`);
        } catch (err) {
            // Best-effort: the score_history row is already gone and that is
            // the delete the caller asked for.
            logDebug(`Community cascade failed for score_history#${row.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    /**
     * v2.108.0 (B2) — soft-delete the `global_scores` row that
     * `GlobalScoreService.fanOutFromRoomSubmission` created from this room
     * submission, closing the "delete it in the room, it lives forever on the
     * Global Scoreboard" asymmetry.
     *
     * ## The match key
     *
     * The fan-out's OWN uniqueness key is
     * `(global_game_id, origin_game_room_id, LOWER(iscored_username), score)`
     * (see the dedup guard in `fanOutFromRoomSubmission`), so the reverse
     * lookup uses the same columns plus `player_id`, which the fan-out set from
     * the submitter's Discord id. `global_game_id` (the score's own, else its
     * game's) is only added when known; without it, the copies have to agree on
     * one catalogue game, and a kept score of any table can need one.
     *
     * Gated on `row.submitted_by_user_id` being non-null: fan-out early-returns
     * for guest submissions, so a row without an attributed submitter has no
     * global twin by construction, and searching on name alone could reach a
     * different person's row.
     *
     * Acts on one row at most (`chooseSpareCopy`), and only on rows that are
     * not already soft-deleted: one Global row can stand for the same play on
     * two tournaments' boards, and then goes with the last of them. Soft delete (not hard) so the actor is
     * recorded and an admin can restore. `GlobalScoreService.softDelete`
     * invalidates `global_leaderboard_cache` itself.
     *
     * `plan` is a bulk delete's preview: `leaving` scores need no copy any more,
     * `taken` copies are already spoken for.
     */
    static async findDeletableGlobalCopyId(
        row: DeletableScoreRow, plan: { leaving?: number[]; taken?: Set<string> } = {},
    ): Promise<string | null> {
        const { link, copies: all } = await this.globalCopies(row);
        const copies = all.filter(c => !plan.taken?.has(c.id));
        if (copies.length === 0 || (!link && new Set(copies.map(c => c.global_game_id)).size > 1)) return null;
        const db = await getDatabase();
        // The fan-out never copies an iScored-synced score, so one needs none.
        const kept = (await db.all<Array<{ id: number; photo_url: string | null }>>(
            `SELECT id, photo_url FROM score_history
             WHERE id <> ? AND source <> 'sync' AND game_room_id = ? AND submitted_by_user_id = ?
               AND LOWER(iscored_username) = LOWER(?) AND score = ? AND orphaned_at IS NULL
               ${link ? 'AND (global_game_id = ? OR (global_game_id IS NULL AND LOWER(game_name) = LOWER(?)))' : ''}`,
            row.id, row.game_room_id, row.submitted_by_user_id, row.iscored_username, row.score,
            ...(link ? [link, row.game_name] : []),
        )).filter(k => !plan.leaving?.includes(k.id));
        const copy = this.chooseSpareCopy(row, copies, kept);
        if (!copy) logDebug(`Global fan-out cleanup skipped for score_history#${row.id}: ${copies.length} copies, ${kept.length} kept scores need one`);
        return copy?.id ?? null;
    }

    /** For a CORRECTION: the one Global copy to change, or null when it is not clear which or another score rests on it (B49). */
    private static async findFannedOutGlobalScoreId(row: DeletableScoreRow): Promise<string | null> {
        const { copies } = await this.globalCopies(row);
        return copies.length === 1 ? this.findDeletableGlobalCopyId(row) : null;
    }

    private static async globalCopies(row: DeletableScoreRow): Promise<{
        link: string | null;
        copies: Array<{ id: string; global_game_id: string; photo_url: string | null; at: string | null }>;
    }> {
        if (!row.submitted_by_user_id) return { link: null, copies: [] };
        const db = await getDatabase();

        let globalGameId: string | null = row.global_game_id ?? null;
        if (!globalGameId && row.game_id) {
            const g = await db.get('SELECT global_game_id FROM games WHERE id = ?', row.game_id);
            globalGameId = g?.global_game_id ?? null;
        }

        const clauses = [
            'origin_game_room_id = ?',
            'player_id = ?',
            'LOWER(iscored_username) = LOWER(?)',
            'score = ?',
            'deleted_at IS NULL',
        ];
        const params: any[] = [
            row.game_room_id, row.submitted_by_user_id, row.iscored_username, row.score,
        ];
        if (globalGameId) {
            clauses.push('global_game_id = ?');
            params.push(globalGameId);
        }

        return {
            link: globalGameId,
            copies: await db.all(
                `SELECT id, global_game_id, photo_url, submitted_at AS at FROM global_scores
                 WHERE ${clauses.join(' AND ')} ORDER BY submitted_at, id`,
                ...params,
            ),
        };
    }

    private static async softDeleteFannedOutGlobalScore(row: DeletableScoreRow, actorId: string): Promise<void> {
        if (!row.submitted_by_user_id) return;
        try {
            const id = await this.findDeletableGlobalCopyId(row);
            if (id === null) return;
            const { GlobalScoreService } = await import('./GlobalScoreService.js');
            // An auto-posted room row has ALREADY been tombstoned with its exact
            // play time by `deleteEvent`; letting the global soft-delete add its
            // own time-unknown tombstone would widen the suppression to every
            // future play of this table at this exact score.
            const ok = await GlobalScoreService.softDelete(id, actorId, {
                suppressReplay: !isAutoScoreSource(row.source),
            });
            if (ok) logInfo(`Global fan-out cleanup: global_scores#${id} soft-deleted with score_history#${row.id}`);
        } catch (err) {
            logDebug(`Global fan-out cleanup failed for score_history#${row.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    /**
     * Get all score history for a specific player + game in a room.
     * Returns both tournament and community submissions.
     *
     * v2.1.0: joins to tournaments so the inline-expand UI on leaderboards can
     * show which tournament each score counts for. `tournament_active` lets
     * the UI split "This tournament" vs "All time" without a second query.
     *
     * B1 (ADR 0054): one play that counts in several tournaments is listed
     * ONCE, as the row of a live tournament when it has one (so "This
     * tournament" still shows it), else its first row. `also_in` names the
     * other tournaments it counts in; `play_ids` are all its rows.
     */
    static async getPlayerGameHistory(
        gameRoomId: string,
        gameName: string,
        username: string,
        limit = 50,
    ) {
        const db = await getDatabase();
        const rows = await db.all<Array<Record<string, any> & {
            id: number; play_key: number; tournament_name: string | null; tournament_active: number;
        }>>(`
            SELECT sh.id, sh.score, sh.source, sh.photo_url, sh.created_at, sh.game_id,
                   ${samePlayKeySql('sh')} AS play_key,
                   sh.iscored_username,
                   -- S23.7: verification state drives the checkmark + the
                   -- admin verify/unverify toggle on the history-expand rows.
                   sh.verified_by, sh.verified_at,
                   up.display_name,
                   sh.submitted_by_user_id,
                   sh.submitted_during_tournament_id as tournament_id,
                   t.name as tournament_name,
                   CASE WHEN t.is_active = 1 THEN 1 ELSE 0 END as tournament_active
            FROM score_history sh
            LEFT JOIN tournaments t ON t.id = sh.submitted_during_tournament_id
            LEFT JOIN user_mappings um ON LOWER(um.iscored_username) = LOWER(sh.iscored_username)
            LEFT JOIN user_profiles up ON up.discord_user_id = COALESCE(sh.submitted_by_user_id, um.discord_user_id)
            WHERE sh.game_room_id = ?
            AND LOWER(sh.game_name) = LOWER(?)
            AND LOWER(sh.iscored_username) = LOWER(?)
            AND sh.orphaned_at IS NULL
            ORDER BY sh.created_at DESC, sh.id DESC
            LIMIT ?
        `, gameRoomId, gameName, username, limit);
        const plays = new Map<number, typeof rows>();
        for (const row of rows) plays.set(row.play_key, [...(plays.get(row.play_key) ?? []), row]);
        const out: Array<Record<string, any>> = [];
        const seen = new Set<number>();
        for (const row of rows) {
            if (seen.has(row.play_key)) continue;
            seen.add(row.play_key);
            const members = plays.get(row.play_key)!;
            const shown = members.find(m => m.tournament_active === 1) ?? [...members].sort((x, y) => x.id - y.id)[0]!;
            const { play_key: _key, ...rest } = shown;
            out.push({
                ...rest,
                play_ids: members.map(m => m.id).sort((x, y) => x - y),
                also_in: members.filter(m => m.id !== shown.id && m.tournament_name)
                    .map(m => m.tournament_name as string),
            });
        }
        return out;
    }

    /**
     * Get all score history entries for a specific game (all players).
     */
    static async getGameHistory(
        gameRoomId: string,
        gameName: string,
        limit = 100,
    ) {
        const db = await getDatabase();
        return db.all(`
            SELECT sh.id, sh.iscored_username, up.display_name, sh.score, sh.source, sh.created_at
            FROM score_history sh
            LEFT JOIN user_mappings um ON LOWER(um.iscored_username) = LOWER(sh.iscored_username)
            LEFT JOIN user_profiles up ON up.discord_user_id = COALESCE(sh.submitted_by_user_id, um.discord_user_id)
            WHERE sh.game_room_id = ?
            AND LOWER(sh.game_name) = LOWER(?)
            AND sh.orphaned_at IS NULL
            -- B1 (ADR 0054): one play in several tournaments is one entry.
            AND ${firstOfPlaySql('sh')}
            ORDER BY sh.created_at DESC
            LIMIT ?
        `, gameRoomId, gameName, limit);
    }

    /**
     * Get all submissions for a specific game_id (tournament game instance).
     * Returns every score submitted by each player, not just the best.
     */
    static async getGameSubmissions(gameRoomId: string, gameId: string) {
        const db = await getDatabase();
        return db.all(`
            SELECT sh.id, sh.iscored_username, up.display_name, sh.score, sh.source, sh.photo_url, sh.created_at,
                   sh.verified_by, sh.verified_at
            FROM score_history sh
            LEFT JOIN user_mappings um ON LOWER(um.iscored_username) = LOWER(sh.iscored_username)
            LEFT JOIN user_profiles up ON up.discord_user_id = COALESCE(sh.submitted_by_user_id, um.discord_user_id)
            WHERE sh.game_room_id = ? AND sh.game_id = ?
            AND sh.orphaned_at IS NULL
            ORDER BY sh.score DESC, sh.created_at ASC
        `, gameRoomId, gameId);
    }

    /**
     * Get score counts per player for a specific game instance.
     * Returns { username: count } for players with more than 1 score.
     */
    static async getPlayerScoreCounts(gameRoomId: string, gameId: string): Promise<Record<string, number>> {
        const db = await getDatabase();
        // Look up game name so we can match score_history entries that have game_id=NULL
        // (e.g. community scores logged without a game_id)
        const game = await db.get('SELECT name FROM games WHERE id = ?', gameId);
        const gameName = game?.name;

        const rows = await db.all(`
            SELECT LOWER(iscored_username) as player_key, ${countPlaysSql('score_history')} as cnt
            FROM score_history
            WHERE game_room_id = ? AND (game_id = ? ${gameName ? 'OR (game_id IS NULL AND LOWER(game_name) = LOWER(?))' : ''})
            GROUP BY LOWER(iscored_username)
            HAVING cnt > 1
        `, ...(gameName ? [gameRoomId, gameId, gameName] : [gameRoomId, gameId]));
        const map: Record<string, number> = {};
        for (const row of rows) {
            map[(row as any).player_key] = (row as any).cnt;
        }
        return map;
    }
}
