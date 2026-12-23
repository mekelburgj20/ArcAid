import fs from 'fs';
import path from 'path';
import { getDatabase } from '../database/database.js';
import { ScoreHistoryService } from './ScoreHistoryService.js';
import { ActivityLogService, fmtScore } from './ActivityLogService.js';
import {
    checkAttemptLimitSubmission, checkEventSubmissionForGame, checkSanctionedTypedSubmission,
} from './EventSubmissionGate.js';
import { TournamentEntryService } from './TournamentEntryService.js';
import { openCardSql } from '../utils/openCard.js';
import { GAME_RUN_GRACE_SEC, gameRunWindowSql, scoreOnCardSql } from '../utils/gameRunWindow.js';
import { entryRefusal, normalizeEntryMode } from '../utils/tournamentEntry.js';
import { isMidnightGame, normalizeMidnightResult } from '../utils/midnightRule.js';
import { logInfo, logWarn } from '../utils/logger.js';
import { trackBackground } from '../utils/backgroundTasks.js';
import type { TokenPayload } from '../api/auth.js';

/**
 * B1 (ADR 0054) - "Also count this score in...": one real-world play may count
 * in every Open-play tournament of the room running that table, as ONE play
 * linked across them (`score_history.same_play_of`), never duplicated.
 *
 * A copy is a board row in the other tournament: its own `score_history` row
 * (the original's player, score, photo, platform, engine, device, source and
 * play time; the family's first row in `same_play_of`), the `submissions` upsert
 * the rotation close crowns from, the card's cache flush and broadcast, the
 * iScored mirror for that game (typed scores only; machine scores are never
 * pushed to iScored), and an activity row. NO second Global copy (ADR 0023:
 * Global keeps one copy per play) and NO second Lobby post: the first row's
 * were the play's.
 *
 * Every typed-score gate runs per tournament, in the order the root CLAUDE.md
 * lists for a manual write path, against the SCORE'S player (an admin may do
 * this for a player; it is still that player's entry and membership that
 * count): event round (that tournament's own round), Limited attempts,
 * Sanctioned play (owner 2026-12-19: only Open play takes a copy), the roster,
 * entry (`entryRefusal`), room membership (`RoomAccessService.checkMayWrite`),
 * then the game resolved ONCE for that tournament (`SubmissionGameResolver`),
 * then platform (`ScoreProvenanceService.validateForRoomGame`). Then three of
 * its own: the play must have happened during that card's run (no old score
 * moved onto a live board), the tournament's Midnight Madness box (a Witness
 * play only; typed scores are never checked, `midnight.md`), and the family
 * must not hold a row there already.
 */

export interface AlsoCountTarget {
    tournamentId: string;
    tournamentName: string;
    gameId: string;
    gameName: string;
    roundNo: number | null;
}

export type AlsoCountCode =
    | 'already_counted' | 'already_there' | 'not_open' | 'ambiguous' | 'event' | 'limited' | 'sanctioned' | 'roster'
    | 'not_entered' | 'membership' | 'game' | 'platform' | 'played_before' | 'midnight' | 'not_written';

export interface AlsoCountRefusal extends AlsoCountTarget { code: AlsoCountCode; reason: string }

export interface AlsoCountResult {
    tournamentId: string;
    tournamentName: string;
    status: 'counted' | 'refused';
    code?: AlsoCountCode;
    reason?: string;
    historyId?: number;
}

/** Why a score cannot be counted anywhere else at all (the whole request is refused). */
export type AlsoCountScoreRefusal = { code: 'source' | 'no_account' | 'hidden'; message: string };

interface SourceRow {
    id: number; game_room_id: string; game_id: string | null; game_name: string; iscored_username: string;
    discord_user_id: string | null; submitted_by_user_id: string | null; score: number; photo_url: string | null;
    source: string; platform: string | null; engine: string | null; device: string | null; created_at: string;
    submitted_during_tournament_id: string | null; global_game_id: string | null; same_play_of: number | null;
    orphaned_at: string | null;
}

interface OpenCard {
    game_id: string; game_name: string; round_no: number | null; start_date: string | null;
    scheduled_start_at: string | null; tournament_id: string; tournament_name: string; format: string | null;
    checkin_required: number | null; refuse_midnight: number | null;
}

/** Scores that may be counted elsewhere: typed ones and Witness / Castcade ones. */
const COPYABLE_SOURCES = new Set(['tournament', 'community', 'vpx']);

const REFUSAL_TEXT: Record<Exclude<AlsoCountCode, 'event' | 'membership' | 'platform' | 'not_entered'>, string> = {
    already_counted: 'This score already counts there.',
    already_there: 'The player already has this same score on that tournament\'s card.',
    not_open: 'That tournament has no open card for this table.',
    ambiguous: 'That tournament has two open cards for this table, so it is not clear which one.',
    limited: 'Only Open play tournaments take a copy: this one limits attempts.',
    sanctioned: 'Only Open play tournaments take a copy: this one is Sanctioned play.',
    roster: 'That tournament is invite-only and the player is not on its roster.',
    game: 'That table is not open there any more.',
    played_before: 'This score was played before that tournament opened this table.',
    midnight: 'That tournament keeps Midnight Madness games off its board.',
    not_written: 'This score already counts there.',
};

const ENTRY_TEXT: Record<string, string> = {
    not_joined: 'The player has not joined that tournament.',
    not_on_roster: 'That tournament is invite-only and the player is not on its roster.',
    not_checked_in: 'The player is not checked in for that event.',
    not_member: 'The player is not a member of this room.',
};

function toMs(value: string | null | undefined): number {
    if (!value) return NaN;
    return Date.parse(/[TZ]|[+-]\d\d:?\d\d$/.test(value) ? value : `${value.replace(' ', 'T')}Z`);
}

export class AlsoCountService {
    private static async sourceRow(historyId: number): Promise<SourceRow | undefined> {
        const db = await getDatabase();
        return db.get<SourceRow>(
            `SELECT id, game_room_id, game_id, game_name, iscored_username, discord_user_id, submitted_by_user_id,
                    score, photo_url, source, platform, engine, device, created_at,
                    submitted_during_tournament_id, global_game_id, same_play_of, orphaned_at
               FROM score_history WHERE id = ?`,
            historyId,
        );
    }

    /** Null when this score may be counted elsewhere; else why not, for the whole request. */
    static scoreRefusal(row: Pick<SourceRow, 'source' | 'submitted_by_user_id' | 'orphaned_at'>): AlsoCountScoreRefusal | null {
        if (row.orphaned_at) return { code: 'hidden', message: 'This score is hidden.' };
        if (!COPYABLE_SOURCES.has(row.source)) {
            return { code: 'source', message: 'A score from an iScored sync or an AtGames pull counts only where it was pulled.' };
        }
        if (!row.submitted_by_user_id) {
            return { code: 'no_account', message: 'This score has no player account, so it cannot count anywhere else.' };
        }
        return null;
    }

    /** The other tournaments of the room with an open card for this table, one per tournament (two = ambiguous). */
    private static async openCards(row: SourceRow): Promise<OpenCard[]> {
        const db = await getDatabase();
        return db.all<OpenCard[]>(
            `SELECT g.id AS game_id, g.name AS game_name, g.round_no, g.start_date, g.scheduled_start_at,
                    t.id AS tournament_id, t.name AS tournament_name, t.format, t.checkin_required, t.refuse_midnight
               FROM games g
               JOIN tournaments t ON t.id = g.tournament_id
              WHERE t.game_room_id = ? AND LOWER(g.name) = LOWER(?)
                AND ${openCardSql('g', 't')}
                AND t.id IS NOT ?
              ORDER BY t.name, g.id`,
            row.game_room_id, row.game_name, row.submitted_during_tournament_id,
        );
    }

    /**
     * Every gate for one tournament, in the write-path order. Returns the target
     * (and the game the resolver chose) or the refusal.
     */
    private static async gate(
        row: SourceRow, cards: OpenCard[], familyTournaments: Set<string>, token: TokenPayload | null,
    ): Promise<{ ok: true; target: AlsoCountTarget; card: OpenCard } | { ok: false; refusal: AlsoCountRefusal }> {
        const card = cards[0]!;
        const target: AlsoCountTarget = {
            tournamentId: card.tournament_id, tournamentName: card.tournament_name,
            gameId: card.game_id, gameName: card.game_name, roundNo: card.round_no ?? null,
        };
        const refuse = (code: AlsoCountCode, reason?: string) =>
            ({ ok: false as const, refusal: { ...target, code, reason: reason ?? REFUSAL_TEXT[code as keyof typeof REFUSAL_TEXT] } });
        const playerId = row.submitted_by_user_id!;

        if (familyTournaments.has(card.tournament_id)) return refuse('already_counted');
        if (cards.length > 1) return refuse('ambiguous');
        // The same player's same score already on that card, typed there on its
        // own (a web row names no game, so `log`'s duplicate check would miss it).
        if (await AlsoCountService.alreadyOnCard(row, card)) return refuse('already_there');

        // 1. The event round: that tournament's own round of the table, now.
        const eventGate = await checkEventSubmissionForGame({ gameId: card.game_id, userId: playerId });
        if (!eventGate.ok) return refuse('event', eventGate.message);
        // 2-3. Open play only (owner 2026-12-19): never Limited attempts, never Sanctioned.
        if (!(await checkAttemptLimitSubmission(card.tournament_id)).ok) return refuse('limited');
        if (!(await checkSanctionedTypedSubmission(card.tournament_id)).ok) return refuse('sanctioned');
        // 4. The roster.
        if (!(await TournamentEntryService.checkRosterSubmission(card.tournament_id, playerId)).ok) return refuse('roster');
        // 5. Entry (`entryAllowed`, through its reason).
        const refusal = await AlsoCountService.entryRefusalFor(row.game_room_id, card, playerId);
        if (refusal) return refuse('not_entered', ENTRY_TEXT[refusal] ?? ENTRY_TEXT.not_member);
        // 6. Room membership (a non-open room).
        const { RoomAccessService } = await import('./RoomAccessService.js');
        const access = await RoomAccessService.checkMayWrite(row.game_room_id, playerId, token);
        if (!access.ok) return refuse('membership', access.message);
        // 7. The game, resolved ONCE for this tournament.
        const { resolveSubmissionGame } = await import('./SubmissionGameResolver.js');
        const resolved = await resolveSubmissionGame({ roomId: row.game_room_id, gameName: row.game_name, gameId: card.game_id });
        if (!resolved || resolved.id !== card.game_id || resolved.status !== 'ACTIVE') return refuse('game');
        // 8. Platform.
        const { ScoreProvenanceService } = await import('./ScoreProvenanceService.js');
        const provenance = await ScoreProvenanceService.validateForRoomGame(
            row.game_room_id, card.game_name, row.engine ?? 'unknown', row.device ?? 'unknown',
            { tournamentId: card.tournament_id, gameId: card.game_id },
        );
        if (!provenance.ok) return refuse('platform', provenance.error);
        // 9. The play happened during this card's run.
        if (!(await AlsoCountService.playedDuringRun(row, card))) return refuse('played_before');
        // 10. The tournament's Midnight Madness box (a Witness play only).
        if (card.refuse_midnight === 1 && row.source === 'vpx' && await AlsoCountService.isMidnightPlay(row)) {
            return refuse('midnight');
        }
        return { ok: true, target, card };
    }

    private static async entryRefusalFor(roomId: string, card: OpenCard, playerId: string) {
        const { IdentityLinkService } = await import('./IdentityLinkService.js');
        const { RoomMembershipService } = await import('./RoomMembershipService.js');
        const { EventService } = await import('./EventService.js');
        const candidates = Array.from(await IdentityLinkService.expandCandidates(playerId));
        const config = await TournamentEntryService.getConfig(card.tournament_id);
        const mode = normalizeEntryMode(config?.mode);
        return entryRefusal({
            format: card.format === 'event' ? 'event' : 'rotation',
            roomless: false,
            checkinRequired: card.checkin_required === 1,
            isMember: await RoomMembershipService.isMemberAny(candidates, roomId),
            isParticipant: !!(await EventService.isParticipant(card.tournament_id, playerId)),
            entryMode: mode,
            onRoster: mode === 'invited' ? await TournamentEntryService.isOnRoster(card.tournament_id, playerId) : false,
        });
    }

    /** The player's same score is already on this card (`scoreOnCardSql`: whatever its `game_id`). */
    private static async alreadyOnCard(row: SourceRow, card: OpenCard): Promise<boolean> {
        const db = await getDatabase();
        return !!await db.get(
            `SELECT 1 FROM score_history sh, games g
              WHERE g.id = ? AND sh.game_room_id = ? AND sh.score = ? AND sh.orphaned_at IS NULL
                AND (sh.submitted_by_user_id = ? OR LOWER(sh.iscored_username) = LOWER(?))
                AND ${scoreOnCardSql('sh', 'g')}
              LIMIT 1`,
            card.game_id, row.game_room_id, row.score, row.submitted_by_user_id, row.iscored_username,
        );
    }

    /** The play's time is inside the card's run (`gameRunWindowSql`; a round from its scheduled start). */
    private static async playedDuringRun(row: SourceRow, card: OpenCard): Promise<boolean> {
        if (card.round_no != null && card.scheduled_start_at) {
            const played = toMs(row.created_at);
            const opened = toMs(card.scheduled_start_at);
            return Number.isFinite(played) && Number.isFinite(opened) && played >= opened - GAME_RUN_GRACE_SEC * 1000;
        }
        const db = await getDatabase();
        return !!await db.get(
            `SELECT 1 FROM score_history sh, games g WHERE sh.id = ? AND g.id = ? AND ${gameRunWindowSql('sh', 'g')}`,
            row.id, card.game_id,
        );
    }

    /** Was this Witness play a Midnight Madness game, as its trail row judged it at ingest (`midnight.md`)? */
    private static async isMidnightPlay(row: SourceRow): Promise<boolean> {
        const db = await getDatabase();
        const found = await db.all<Array<{ midnight_result: string | null }>>(
            `SELECT midnight_result FROM witness_evidence WHERE score_history_id IN (?, ?)`,
            row.id, row.same_play_of ?? row.id,
        );
        return found.some(f => isMidnightGame(normalizeMidnightResult(f.midnight_result)));
    }

    /** The tournaments this play already counts in. */
    private static async familyTournaments(row: SourceRow): Promise<Set<string>> {
        const family = await ScoreHistoryService.familyOf(row.id);
        return new Set(family.map(r => r.submitted_during_tournament_id).filter((t): t is string => !!t));
    }

    /**
     * The tournaments this score could also count in now, and those it could
     * not, with the reason. `token` is the caller's (it only matters when the
     * caller is the player).
     */
    static async eligible(historyId: number, token: TokenPayload | null): Promise<
        { ok: true; historyId: number; eligible: AlsoCountTarget[]; refused: AlsoCountRefusal[]; alsoIn: string[] }
        | { ok: false; status: 404; error: string }
        | { ok: false; status: 409; error: string; code: AlsoCountScoreRefusal['code'] }
    > {
        const row = await AlsoCountService.sourceRow(historyId);
        if (!row) return { ok: false, status: 404, error: 'Score not found' };
        const already = await AlsoCountService.familyTournaments(row);
        const alsoIn = await AlsoCountService.tournamentNames([...already].filter(t => t !== row.submitted_during_tournament_id));
        const scoreRefusal = AlsoCountService.scoreRefusal(row);
        if (scoreRefusal) return { ok: false, status: 409, error: scoreRefusal.message, code: scoreRefusal.code };
        const eligible: AlsoCountTarget[] = [];
        const refused: AlsoCountRefusal[] = [];
        for (const cards of AlsoCountService.byTournament(await AlsoCountService.openCards(row))) {
            const gated = await AlsoCountService.gate(row, cards, already, token);
            if (gated.ok) eligible.push(gated.target);
            else refused.push(gated.refusal);
        }
        return { ok: true, historyId: row.id, eligible, refused, alsoIn };
    }

    private static byTournament(cards: OpenCard[]): OpenCard[][] {
        const map = new Map<string, OpenCard[]>();
        for (const c of cards) map.set(c.tournament_id, [...(map.get(c.tournament_id) ?? []), c]);
        return [...map.values()];
    }

    private static async tournamentNames(ids: string[]): Promise<string[]> {
        if (ids.length === 0) return [];
        const db = await getDatabase();
        const rows = await db.all<Array<{ name: string }>>(
            `SELECT name FROM tournaments WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY name`, ...ids,
        );
        return rows.map(r => r.name);
    }

    /**
     * Count this score in each of `tournamentIds` too. Each is gated again (the
     * list the player saw may be out of date) and answered on its own: counted,
     * or refused with the reason. Authorization is the caller's.
     */
    static async alsoCount(historyId: number, tournamentIds: string[], actor: { userId: string; token: TokenPayload | null }): Promise<
        { ok: true; results: AlsoCountResult[] }
        | { ok: false; status: 404; error: string }
        | { ok: false; status: 409; error: string; code: AlsoCountScoreRefusal['code'] }
    > {
        const row = await AlsoCountService.sourceRow(historyId);
        if (!row) return { ok: false, status: 404, error: 'Score not found' };
        const scoreRefusal = AlsoCountService.scoreRefusal(row);
        if (scoreRefusal) return { ok: false, status: 409, error: scoreRefusal.message, code: scoreRefusal.code };

        const root = row.same_play_of ?? row.id;
        const cardsByTournament = new Map(
            AlsoCountService.byTournament(await AlsoCountService.openCards(row)).map(c => [c[0]!.tournament_id, c]),
        );
        const results: AlsoCountResult[] = [];
        for (const tournamentId of [...new Set(tournamentIds)]) {
            const cards = cardsByTournament.get(tournamentId);
            const already = await AlsoCountService.familyTournaments(row);
            if (!cards) {
                const [name] = await AlsoCountService.tournamentNames([tournamentId]);
                const code: AlsoCountCode = already.has(tournamentId) ? 'already_counted' : 'not_open';
                results.push({ tournamentId, tournamentName: name ?? 'That tournament', status: 'refused', code, reason: REFUSAL_TEXT[code as keyof typeof REFUSAL_TEXT] });
                continue;
            }
            const gated = await AlsoCountService.gate(row, cards, already, actor.token);
            if (!gated.ok) {
                AlsoCountService.logRefusal(row, gated.refusal, actor.userId);
                results.push({
                    tournamentId, tournamentName: gated.refusal.tournamentName, status: 'refused',
                    code: gated.refusal.code, reason: gated.refusal.reason,
                });
                continue;
            }
            const copyId = await AlsoCountService.writeCopy(row, root, gated.card, actor.userId);
            if (copyId == null) {
                results.push({ tournamentId, tournamentName: gated.target.tournamentName, status: 'refused', code: 'not_written', reason: REFUSAL_TEXT.not_written });
                continue;
            }
            results.push({ tournamentId, tournamentName: gated.target.tournamentName, status: 'counted', historyId: copyId });
        }
        return { ok: true, results };
    }

    /** One copy on one board. Null when `log` found it already there (nothing written). */
    private static async writeCopy(row: SourceRow, root: number, card: OpenCard, actorUserId: string): Promise<number | null> {
        const db = await getDatabase();
        const provenance = { platform: row.platform, engine: row.engine ?? 'unknown', device: row.device ?? 'unknown' };
        let id: number | null;
        let username = row.iscored_username;
        if (row.source === 'vpx') {
            // A Witness play lands through the ingest's own board write (W93's
            // `submissions` upsert and the cache flush included).
            const { VpxScoreIngestService } = await import('./VpxScoreIngestService.js');
            const written = await VpxScoreIngestService.writeBoardRow({
                canonicalUserId: row.submitted_by_user_id!,
                target: { id: card.game_id, name: card.game_name, game_room_id: row.game_room_id, tournament_id: card.tournament_id },
                // The original's provenance, as the ingest wrote it.
                score: row.score, playedAt: row.created_at, samePlayOf: root,
                provenance: provenance as import('./VpxScoreIngestService.js').WitnessProvenance,
            });
            id = written.id;
            username = written.username;
            if (id != null && row.photo_url) await db.run('UPDATE score_history SET photo_url = ? WHERE id = ?', row.photo_url, id);
        } else {
            id = await ScoreHistoryService.log({
                gameName: card.game_name, gameRoomId: row.game_room_id, gameId: card.game_id,
                username, discordUserId: row.submitted_by_user_id ?? row.discord_user_id ?? undefined,
                score: row.score, photoUrl: row.photo_url ?? undefined,
                source: row.source as 'tournament' | 'community',
                tournamentId: card.tournament_id,
                platform: row.platform, engine: row.engine, device: row.device,
                createdAt: row.created_at, globalGameId: row.global_game_id, samePlayOf: root,
            });
            if (id != null) {
                // The web route's best-per-player upsert: higher only, with its photo.
                const submissionId = `${card.game_id}-${username.toLowerCase()}`;
                const existing = await db.get<{ score: number }>('SELECT score FROM submissions WHERE id = ?', submissionId);
                if (!existing || row.score > existing.score) {
                    await db.run(
                        `INSERT OR REPLACE INTO submissions (
                            id, game_id, discord_user_id, iscored_username, score, photo_url, timestamp,
                            submitted_from_room_id, submitted_during_tournament_id, submitted_by_user_id,
                            submitted_by_anonymous_name, merged_from_anonymous_identity_id, platform,
                            engine, device
                         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`,
                        submissionId, card.game_id, 'COMMUNITY', username, row.score, row.photo_url,
                        new Date(toMs(row.created_at) || Date.now()).toISOString(),
                        row.game_room_id, card.tournament_id, row.submitted_by_user_id, row.platform,
                        provenance.engine, provenance.device,
                    );
                }
                const { LeaderboardService } = await import('./LeaderboardService.js');
                await LeaderboardService.invalidate(card.game_id);
                // The iScored mirror for THIS game (typed scores only).
                const { syncScoreToIScored } = await import('./IScoredSubmitSync.js');
                trackBackground(syncScoreToIScored({
                    roomId: row.game_room_id, gameName: card.game_name, username, score: row.score,
                    persistentPhotoPath: AlsoCountService.photoPath(row.photo_url),
                    platform: row.platform, gameId: card.game_id,
                }));
            }
        }
        if (id == null) return null;

        const { emitLeaderboardUpdated } = await import('../api/websocket.js');
        emitLeaderboardUpdated(row.game_room_id, { gameId: card.game_id });
        // A typed copy's landing row is written by `log`; a Witness one's here.
        if (row.source === 'vpx') {
            void ActivityLogService.record({
                roomId: row.game_room_id, category: 'score', eventType: 'score_landed',
                userId: row.submitted_by_user_id, playerAlias: username, actorUserId: actorUserId,
                tournamentId: card.tournament_id, gameId: card.game_id, gameName: card.game_name,
                source: row.source, score: row.score,
                summary: `Score ${fmtScore(row.score)} on ${card.game_name} also counted (same play as score #${root})`,
                details: { scoreHistoryId: id, samePlayOf: root, alsoCounted: true },
                dedupeKey: `sh:${id}`,
            });
        }
        logInfo(`Also count: score_history#${row.id} (${row.score} on "${row.game_name}") counted in tournament ${card.tournament_id} as #${id}, family #${root}, by ${actorUserId}`);
        return id;
    }

    private static photoPath(photoUrl: string | null): string | undefined {
        const m = photoUrl?.match(/^\/api\/score-photos\/([^/]+)\/([^/]+)$/);
        if (!m) return undefined;
        const file = path.join(process.cwd(), 'data', 'score-photos', m[1]!, m[2]!);
        try { return fs.existsSync(file) ? file : undefined; } catch { return undefined; }
    }

    private static logRefusal(row: SourceRow, refusal: AlsoCountRefusal, actorUserId: string): void {
        try {
            void ActivityLogService.record({
                roomId: row.game_room_id, category: 'score', eventType: 'score_refused', severity: 'problem',
                userId: row.submitted_by_user_id, actorUserId, tournamentId: refusal.tournamentId,
                gameName: row.game_name, source: 'web', score: row.score,
                summary: `Score ${fmtScore(row.score)} on ${row.game_name} not counted in another tournament (also count: ${refusal.code}): ${refusal.reason}`,
                details: { gate: `also count: ${refusal.code}`, code: refusal.code, reasons: [refusal.reason], scoreHistoryId: row.id },
            });
        } catch (err) {
            logWarn(`Also count: refusal row not written (${err instanceof Error ? err.message : String(err)})`);
        }
    }
}
