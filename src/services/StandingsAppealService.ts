import { getDatabase } from '../database/database.js';
import { logInfo, logWarn } from '../utils/logger.js';
import { logsSupported } from '../utils/witnessVersion.js';
import { ActivityLogService } from './ActivityLogService.js';
import { AuditService } from './AuditService.js';
import { GlobalStandingsService, ON_GLOBAL_SQL, type FailedScore } from './GlobalStandingsService.js';
import { IdentityLinkService } from './IdentityLinkService.js';
import { presentableName, resolveUserLabels } from './PlayerProfileResolver.js';
import type { EvidenceRow } from './WitnessEvidenceService.js';
import { WitnessLogService, type LogRequest } from './WitnessLogService.js';
import { trackBackground } from '../utils/backgroundTasks.js';

/**
 * Scores the Arcaid standard leaves out of Witness only (B32.3, ADR 0044
 * decision 5, `.claude/rules/standings.md`): the one alert when such a score
 * arrives, the player's appeal, and the operator's decision.
 *
 * Whether a score fails, and why, is always `GlobalStandingsService.failedScores`:
 * there is no second check here, and a tournament's stored verdict on the same
 * play is never read.
 */

/** A score can be appealed this long after the game: a device's logs only reach back so far. */
export const APPEAL_DAYS = 7;
/** A score that has been on the Global Scoreboard longer than this has not just arrived, whoever asks. */
const ARRIVAL_MINUTES = 10;
/** How many decided appeals the operator's page shows. */
const DECIDED_LIST_LIMIT = 50;

export type AppealStatus = 'pending' | 'upheld' | 'denied';

/** Where a score's appeal stands, as its own player reads it. */
export interface AppealState {
    appeal: { status: AppealStatus; sent_at: string; decided_at: string | null; reason: string | null } | null;
    /** Until when the score can be appealed; null when it cannot be (any more). */
    appeal_until: string | null;
}

/** "This score was not verified", for its own player: on a play and in the breakdown. */
export interface StandingsNote extends AppealState {
    score_id: string;
    reasons: string[];
}

/** What the appeal dialog needs to know, for the score's own player. */
export interface AppealForm extends StandingsNote {
    name: string;
    score: number;
    /** The device that recorded the score; null when Arcaid holds no record of which one it was. */
    device: {
        id: string;
        name: string | null;
        kind: 'cabinet' | 'pc';
        /** `ok`: this player can ask it for its logs. */
        state: 'ok' | 'unpaired' | 'not_owner' | 'unsupported';
        /** With `not_owner`: who can. */
        owners: string[];
    } | null;
    /** The player's newest log request to that device, whatever became of it. */
    request: LogRequest | null;
    /** The newest bundle from it that can hold this game: what an appeal sends. */
    bundle: LogRequest | null;
}

/** One appeal on the operator's page. Names only, never an id. */
export interface AdminAppeal {
    id: number;
    status: AppealStatus;
    sent_at: string;
    note: string | null;
    /** Why the score failed when it was appealed. */
    reasons: string[];
    /** The rules changed since: the score passes by itself now. */
    passes_now: boolean;
    /** The score is no longer on the Global Scoreboard. */
    score_gone: boolean;
    player: string;
    global_game_id: string;
    game: string;
    score: number;
    played_at: string | null;
    device: string | null;
    /** What the device measured, with each rule of the Arcaid standard. */
    evidence: Pick<EvidenceRow, 'id' | 'checks' | 'evidence' | 'midnightResult' | 'deviceStartedTs' | 'playedAt'> | null;
    /** Null once the bundle is gone: its 30 days are over, the player removed it or unpaired the device. */
    logs: { id: string; size_bytes: number; ready_at: string; expires_at: string } | null;
    decided_at: string | null;
    decided_by: string | null;
    decision_reason: string | null;
}

export type AppealErrorCode =
    | 'NOT_FOUND' | 'PASSES' | 'CLOSED' | 'ALREADY_APPEALED' | 'NO_DEVICE' | 'LOGS_NEEDED'
    | 'DECIDED' | 'SCORE_GONE';

export class StandingsAppealError extends Error {
    constructor(readonly code: AppealErrorCode, message: string) {
        super(message);
        this.name = 'StandingsAppealError';
    }
}

interface AppealRow {
    id: number;
    global_score_id: string;
    status: AppealStatus;
    reasons: string;
    note: string | null;
    log_request_id: string | null;
    created_at: string;
    decided_at: string | null;
    decided_by: string | null;
    decision_reason: string | null;
}

/** The play behind a Global score: the trail row written when it landed. */
interface PlayRow {
    global_score_id: string;
    device_id: string;
    played_at: string;
    score: number;
    table_name: string;
    created_at: string;
}

/** SQLite UTC text, or ISO -> epoch ms. */
const ms = (text: string): number => Date.parse(text.includes('T') ? text : `${text.replace(' ', 'T')}Z`);
const iso = (text: string | null): string | null => (text ? new Date(ms(text)).toISOString() : null);

/**
 * When the 7 days end. Counted from the PLAY; the end of a game is the device's
 * own clock, so a clock running ahead is held to when the server heard of it.
 */
const closesAt = (p: PlayRow): number => Math.min(ms(p.played_at), ms(p.created_at)) + APPEAL_DAYS * 86_400_000;

const scoreText = (n: number): string => n.toLocaleString('en-US');

function settingsUrl(): string {
    return `${(process.env.PUBLIC_URL || 'https://arcaid.app').replace(/\/$/, '')}/account/settings#witness-devices`;
}

export class StandingsAppealService {
    /** The play each score came from: its FIRST trail row (a later one is a repeat of the same number). */
    private static async playsOf(scoreIds: string[]): Promise<Map<string, PlayRow>> {
        const db = await getDatabase();
        const rows = await db.all<PlayRow[]>(
            `SELECT global_score_id, device_id, played_at, score, table_name, created_at
               FROM witness_evidence WHERE global_score_id IN (SELECT value FROM json_each(?)) ORDER BY id`,
            JSON.stringify(scoreIds),
        );
        const out = new Map<string, PlayRow>();
        for (const r of rows) if (!out.has(r.global_score_id)) out.set(r.global_score_id, r);
        return out;
    }

    /**
     * The appeal on each score's PLAY. A game that counted in two rooms has two
     * Global rows; they are one game with one appeal, so the state of either is
     * the state of both (while the appealed row is still on the board).
     */
    private static async appealRows(scoreIds: string[]): Promise<Map<string, AppealRow>> {
        const db = await getDatabase();
        const rows = await db.all<Array<AppealRow & { asked: string }>>(
            `WITH asked(id) AS (SELECT value FROM json_each(?)),
                  same(asked, id) AS (
                    SELECT id, id FROM asked
                    UNION
                    SELECT a.id, e2.global_score_id FROM asked a
                      JOIN witness_evidence e ON e.global_score_id = a.id
                      JOIN witness_evidence e2 ON e2.canonical_user_id = e.canonical_user_id AND e2.device_id = e.device_id
                           AND e2.played_at = e.played_at AND e2.score = e.score AND e2.table_name = e.table_name
                           AND e2.global_score_id IS NOT NULL)
             SELECT same.asked, ap.* FROM same
               JOIN standings_appeals ap ON ap.global_score_id = same.id
               JOIN global_scores s ON s.id = same.id
              WHERE same.id = same.asked OR (s.deleted_at IS NULL AND s.exclude_from_global = 0)
              ORDER BY (same.id = same.asked) DESC, ap.id`,
            JSON.stringify(scoreIds),
        );
        const out = new Map<string, AppealRow>();
        for (const r of rows) if (!out.has(r.asked)) out.set(r.asked, r);
        return out;
    }

    /** Where each score's appeal stands. For the score's own player only: the caller has checked whose it is. */
    static async appealStates(scoreIds: string[]): Promise<Map<string, AppealState>> {
        const plays = await StandingsAppealService.playsOf(scoreIds);
        const appeals = await StandingsAppealService.appealRows(scoreIds);
        const now = Date.now();
        return new Map(scoreIds.map((id): [string, AppealState] => {
            const a = appeals.get(id);
            const play = plays.get(id);
            return [id, {
                appeal: a ? { status: a.status, sent_at: iso(a.created_at)!, decided_at: iso(a.decided_at), reason: a.decision_reason } : null,
                appeal_until: !a && play && now <= closesAt(play) ? new Date(closesAt(play)).toISOString() : null,
            }];
        }));
    }

    /**
     * The note for each of a player's own plays whose score fails the standard.
     * `plays` = a play's key and the Global rows it made; a row that is not this
     * player's says nothing.
     */
    static async notesForPlays(userId: string, plays: ReadonlyMap<string, string[]>): Promise<Map<string, StandingsNote>> {
        const ids = [...new Set([...plays.values()].flat())];
        const failed = await GlobalStandingsService.failedScores(ids);
        const me = await IdentityLinkService.resolveCanonical(userId);
        const states = await StandingsAppealService.appealStates(ids.filter(id => failed.get(id)?.player_id === me));
        const out = new Map<string, StandingsNote>();
        for (const [key, scoreIds] of plays) {
            const id = scoreIds.find(s => states.has(s));
            if (id) out.set(key, { score_id: id, reasons: failed.get(id)!.reasons, ...states.get(id)! });
        }
        return out;
    }

    // --- the alert -------------------------------------------------------------

    /**
     * A Witness score has just landed on the Global Scoreboard: if it fails the
     * Arcaid standard, its player is told, once.
     *
     * Called by the ingest for a score it has just WRITTEN, never by a recompute:
     * the standings are computed when somebody looks, which would judge every old
     * score again after each restart or rule change. Two things hold that line
     * here as well: a score that has been on the board for more than
     * `ARRIVAL_MINUTES` is not an arrival, and the mark is per PLAY, so a game
     * that counted in two rooms, or that the device sent twice, is one alert.
     * Never throws: the score has already landed.
     */
    static async onScoreArrived(globalScoreId: string): Promise<boolean> {
        try {
            const db = await getDatabase();
            const row = await db.get<{ submitted_at: string }>('SELECT submitted_at FROM global_scores WHERE id = ?', globalScoreId);
            if (!row || Date.now() - ms(row.submitted_at) > ARRIVAL_MINUTES * 60_000) return false;
            const failed = (await GlobalStandingsService.failedScores([globalScoreId])).get(globalScoreId);
            const play = (await StandingsAppealService.playsOf([globalScoreId])).get(globalScoreId);
            if (!failed?.player_id || !play) return false;
            const marked = await db.run(
                'INSERT OR IGNORE INTO standings_flag_alerts (canonical_user_id, play_key, global_score_id) VALUES (?, ?, ?)',
                failed.player_id, `${play.device_id}|${play.played_at}|${play.score}|${play.table_name}`, globalScoreId,
            );
            if (marked.changes !== 1) return false;

            const next = Date.now() <= closesAt(play)
                ? `You can change the setup and play again, or appeal within ${APPEAL_DAYS} days of the game`
                : 'You can change the setup and play again';
            const { NotificationService } = await import('./NotificationService.js');
            return await NotificationService.notify({
                userId: failed.player_id, type: 'standingsFlag',
                message: `Your **${failed.name}** score of ${scoreText(failed.score)} was not verified, so it earns no points in the Witness only standings.`
                    + `\nWhy: ${failed.reasons.join('; ')}.\nIt still counts in All scores. ${next}: ${settingsUrl()}`,
                pushUrl: settingsUrl(),
                pushBody: `${failed.name} earns no Witness only points: ${failed.reasons.join('; ')}`,
            });
        } catch (err) {
            logWarn(`Standings: no alert for global score ${globalScoreId} (${err instanceof Error ? err.message : String(err)})`);
            return false;
        }
    }

    // --- the appeal ------------------------------------------------------------

    /** The viewer's own score that fails the standard. Anyone else's, or no such score: the same NOT_FOUND. */
    private static async ownFailedScore(viewerId: string, scoreId: string): Promise<FailedScore> {
        const me = await IdentityLinkService.resolveCanonical(viewerId);
        const failed = (await GlobalStandingsService.failedScores([scoreId])).get(scoreId);
        if (failed?.player_id === me) return failed;
        const db = await getDatabase();
        const passing = failed ? undefined : await db.get<{ owner: string }>(
            `SELECT COALESCE(s.submitted_by_user_id, s.player_id) AS owner
               FROM global_scores s JOIN global_games gg ON gg.id = s.global_game_id WHERE s.id = ? AND ${ON_GLOBAL_SQL}`,
            scoreId,
        );
        if (passing && await IdentityLinkService.resolveCanonical(passing.owner) === me) {
            throw new StandingsAppealError('PASSES', 'The settings check did not stop this score, so there is nothing to appeal.');
        }
        throw new StandingsAppealError('NOT_FOUND', 'No such score of yours on the Global Scoreboard.');
    }

    /**
     * The player's newest request to the device that recorded the play, and the
     * newest bundle of THEIRS that arrived after the play did, so it can hold it.
     * A bundle belongs to whoever asked for it: another player's is never seen
     * here, shared device or not.
     */
    private static async logsFor(viewerId: string, play: PlayRow): Promise<{ request: LogRequest | null; bundle: LogRequest | null }> {
        const mine = (await WitnessLogService.list(viewerId)).filter(r => r.deviceId === play.device_id);
        return {
            request: mine[0] ?? null,
            bundle: mine.find(r => r.status === 'ready' && r.readyAt && Date.parse(r.readyAt) >= ms(play.created_at)) ?? null,
        };
    }

    static async form(viewerId: string, scoreId: string): Promise<AppealForm> {
        const failed = await StandingsAppealService.ownFailedScore(viewerId, scoreId);
        const state = (await StandingsAppealService.appealStates([scoreId])).get(scoreId)!;
        const play = (await StandingsAppealService.playsOf([scoreId])).get(scoreId);
        return {
            score_id: scoreId, name: failed.name, score: failed.score, reasons: failed.reasons, ...state,
            device: play ? await StandingsAppealService.deviceFor(viewerId, play.device_id) : null,
            ...(play ? await StandingsAppealService.logsFor(viewerId, play) : { request: null, bundle: null }),
        };
    }

    /** Can this player ask the device for its logs? `WitnessLogService.request` has the last word. */
    private static async deviceFor(viewerId: string, deviceId: string): Promise<NonNullable<AppealForm['device']>> {
        const db = await getDatabase();
        const d = await db.get<{
            canonical_user_id: string; device_type: string | null; device_model_name: string | null;
            app_version: string | null; revoked_at: string | null;
        }>(
            `SELECT canonical_user_id, device_type, device_model_name, app_version, revoked_at
               FROM witness_devices WHERE atgames_unique_id = ?`,
            deviceId,
        );
        const { WitnessDevicePlayersService } = await import('./WitnessDevicePlayersService.js');
        const people = d && !d.revoked_at ? await WitnessDevicePlayersService.listPlayers(viewerId, deviceId) : null;
        const isOwner = d?.canonical_user_id === viewerId || people?.some(p => p.isYou && p.role === 'owner') === true;
        return {
            id: deviceId,
            name: d?.device_model_name ?? null,
            kind: d?.device_type === 'desktop' ? 'pc' : 'cabinet',
            // Not on the device any more (it was unpaired, or they left it): being on it again is the way back.
            state: !d || d.revoked_at || (!isOwner && !people) ? 'unpaired'
                : !isOwner ? 'not_owner'
                : logsSupported(d.device_type, d.app_version) ? 'ok' : 'unsupported',
            owners: isOwner ? [] : (people ?? []).filter(p => p.role === 'owner').map(p => p.label).filter((l): l is string => !!l),
        };
    }

    /**
     * The player appeals. The bundle is sent to Arcaid support FIRST, through
     * `sendToSupport` (they agreed to that on the dialog), and the appeal is
     * written after it, so an appeal never waits on logs nobody can read.
     */
    static async submit(
        viewerId: string, scoreId: string, input: { log_request_id: string; note?: string | null | undefined },
        opts: { correlationId?: string } = {},
    ): Promise<StandingsNote> {
        const failed = await StandingsAppealService.ownFailedScore(viewerId, scoreId);
        const already = () => new StandingsAppealError('ALREADY_APPEALED', 'This score has already been appealed.');
        if ((await StandingsAppealService.appealRows([scoreId])).has(scoreId)) throw already();
        const play = (await StandingsAppealService.playsOf([scoreId])).get(scoreId);
        if (!play) {
            throw new StandingsAppealError('NO_DEVICE', 'Arcaid has no record of which device sent this score, so there are no logs to appeal with.');
        }
        if (Date.now() > closesAt(play)) {
            throw new StandingsAppealError('CLOSED', `A score can be appealed for ${APPEAL_DAYS} days after the game. That time is over.`);
        }
        const note = input.note?.trim() || null;
        const needLogs = () => new StandingsAppealError('LOGS_NEEDED', 'An appeal needs a log bundle that came from the device after this game. Get its logs and try again.');
        // The newest one that fits is what the dialog showed; any other id is a page that went stale.
        const { bundle } = await StandingsAppealService.logsFor(viewerId, play);
        if (!bundle || bundle.id !== input.log_request_id) throw needLogs();
        // Already with support (sent before, or from the cabinet itself): not sent twice, and its own note stays.
        if (!bundle.sharedAt) {
            const sent = await WitnessLogService.sendToSupport(viewerId, bundle.id, note, {
                alert: false, ...(opts.correlationId ? { correlationId: opts.correlationId } : {}),
            });
            if (!sent) throw needLogs();
        }

        const db = await getDatabase();
        const made = await db.run(
            'INSERT OR IGNORE INTO standings_appeals (global_score_id, reasons, note, log_request_id) VALUES (?, ?, ?, ?)',
            scoreId, JSON.stringify(failed.reasons), note, bundle.id,
        );
        if (made.changes !== 1) throw already();
        logInfo(`Standings appeal ${made.lastID} on global score ${scoreId}`);
        void ActivityLogService.record({
            roomId: null, category: 'score', eventType: 'standings_appeal',
            userId: failed.player_id, deviceId: play.device_id, gameName: failed.name, score: failed.score, source: 'vpx',
            summary: `Appealed a score that was not verified: ${scoreText(failed.score)} on ${failed.name}`,
            details: { appealId: made.lastID, globalScoreId: scoreId, reasons: failed.reasons },
        });
        void trackBackground(StandingsAppealService.tellOperator(failed, note));
        return { score_id: scoreId, reasons: failed.reasons, ...(await StandingsAppealService.appealStates([scoreId])).get(scoreId)! };
    }

    /** One message for the appeal and its logs, sent the way a shared bundle tells the operator. Best effort. */
    private static async tellOperator(failed: FailedScore, note: string | null): Promise<void> {
        try {
            const labels = await resolveUserLabels([failed.player_id!]);
            const { OpsAlertService } = await import('./OpsAlertService.js');
            await OpsAlertService.sendOperatorAlert([
                `${labels[failed.player_id!] || 'A player'} appealed a score that was not verified, and sent the device's logs.`,
                `${failed.name}: ${scoreText(failed.score)}`,
                `Why it was left out: ${failed.reasons.join('; ')}`,
                ...(note ? [`Note: ${note.slice(0, 200)}`] : []),
                'Decide it at Super Admin → Appeals.',
            ].join('\n'));
        } catch (err) {
            logWarn(`Standings: the operator was not told of an appeal (${err instanceof Error ? err.message : String(err)})`);
        }
    }

    // --- the operator ----------------------------------------------------------

    /** An appeal waits only while its score is on the Global Scoreboard; a restored score brings its appeal back. */
    static async pendingCount(): Promise<number> {
        const db = await getDatabase();
        return (await db.get<{ n: number }>(
            `SELECT COUNT(*) AS n FROM standings_appeals a JOIN global_scores s ON s.id = a.global_score_id
               JOIN global_games gg ON gg.id = s.global_game_id WHERE a.status = 'pending' AND ${ON_GLOBAL_SQL}`,
        ))!.n;
    }

    /** Super admin only. Waiting appeals oldest first, then the latest decisions. */
    static async listForOperator(): Promise<{ pending: AdminAppeal[]; decided: AdminAppeal[] }> {
        const db = await getDatabase();
        type Row = AppealRow & {
            global_game_id: string; game: string; score: number; on_global: number;
            submitted_by_user_id: string | null; iscored_username: string | null;
        };
        const read = (where: string, tail: string) => db.all<Row[]>(
            `SELECT a.*, s.global_game_id, COALESCE(NULLIF(gg.display_name, ''), gg.name) AS game, s.score,
                    s.submitted_by_user_id, s.iscored_username, (${ON_GLOBAL_SQL}) AS on_global
               FROM standings_appeals a JOIN global_scores s ON s.id = a.global_score_id
               JOIN global_games gg ON gg.id = s.global_game_id
              WHERE ${where} ORDER BY ${tail}`,
        );
        const pending = await read(`a.status = 'pending' AND ${ON_GLOBAL_SQL}`, 'a.id');
        const decided = await read("a.status <> 'pending'", `a.decided_at DESC, a.id DESC LIMIT ${DECIDED_LIST_LIMIT}`);
        const rows = [...pending, ...decided];
        const ids = rows.map(r => r.global_score_id);
        const failed = await GlobalStandingsService.failedScores(ids);
        const plays = await StandingsAppealService.playsOf(ids);
        const labels = await resolveUserLabels(rows.flatMap(r => [r.submitted_by_user_id, r.decided_by]).filter((id): id is string => !!id));
        const bundles = new Map((await WitnessLogService.listShared(
            rows.map(r => r.log_request_id).filter((id): id is string => !!id),
        )).map(l => [l.id, l]));
        const devices = new Map((await db.all<Array<{ id: string; type: string | null; name: string | null }>>(
            `SELECT atgames_unique_id AS id, device_type AS type, device_model_name AS name FROM witness_devices
              WHERE atgames_unique_id IN (SELECT value FROM json_each(?))`,
            JSON.stringify([...plays.values()].map(p => p.device_id)),
        )).map(d => [d.id, d.name || (d.type === 'desktop' ? 'PC with Castcade' : 'Cabinet')]));

        const view = async (r: Row): Promise<AdminAppeal> => {
            const play = plays.get(r.global_score_id);
            const measured = await GlobalStandingsService.standardEvidence(r.global_score_id);
            const bundle = r.log_request_id ? bundles.get(r.log_request_id) : undefined;
            return {
                id: r.id, status: r.status, sent_at: iso(r.created_at)!, note: r.note,
                reasons: JSON.parse(r.reasons) as string[],
                passes_now: r.on_global === 1 && !failed.has(r.global_score_id),
                score_gone: r.on_global !== 1,
                player: presentableName(r.submitted_by_user_id ? labels[r.submitted_by_user_id] : null, r.iscored_username),
                global_game_id: r.global_game_id, game: r.game, score: r.score,
                played_at: iso(play?.played_at ?? null),
                device: play ? devices.get(play.device_id) ?? null : null,
                evidence: measured && {
                    id: measured.row.id, checks: measured.checks, evidence: measured.row.evidence,
                    midnightResult: measured.row.midnightResult, deviceStartedTs: measured.row.deviceStartedTs, playedAt: measured.row.playedAt,
                },
                logs: bundle ? { id: bundle.id, size_bytes: bundle.sizeBytes, ready_at: bundle.readyAt, expires_at: bundle.expiresAt } : null,
                decided_at: iso(r.decided_at),
                decided_by: r.decided_by ? labels[r.decided_by] ?? null : null,
                decision_reason: r.decision_reason,
            };
        };
        return { pending: await Promise.all(pending.map(view)), decided: await Promise.all(decided.map(view)) };
    }

    /** Uphold or deny. Final: one decision per appeal. The score itself is never touched. */
    static async decide(
        appealId: number, input: { decision: 'uphold' | 'deny'; reason: string },
        actor: { userId: string | null; name: string; ip: string; correlationId: string },
    ): Promise<void> {
        const db = await getDatabase();
        const row = await db.get<AppealRow & { game: string; score: number; owner: string; on_global: number }>(
            `SELECT a.*, COALESCE(NULLIF(gg.display_name, ''), gg.name) AS game, s.score,
                    COALESCE(s.submitted_by_user_id, s.player_id) AS owner, (${ON_GLOBAL_SQL}) AS on_global
               FROM standings_appeals a JOIN global_scores s ON s.id = a.global_score_id
               JOIN global_games gg ON gg.id = s.global_game_id WHERE a.id = ?`,
            appealId,
        );
        if (!row) throw new StandingsAppealError('NOT_FOUND', 'No such appeal.');
        const decided = () => new StandingsAppealError('DECIDED', 'This appeal has already been decided.');
        if (row.status !== 'pending') throw decided();
        if (row.on_global !== 1) {
            throw new StandingsAppealError('SCORE_GONE', 'This score is no longer on the Global Scoreboard, so there is nothing to decide.');
        }
        const status: AppealStatus = input.decision === 'uphold' ? 'upheld' : 'denied';
        const res = await db.run(
            `UPDATE standings_appeals SET status = ?, decision_reason = ?, decided_by = ?, decided_at = datetime('now')
              WHERE id = ? AND status = 'pending'`,
            status, input.reason, actor.userId, appealId,
        );
        if (res.changes !== 1) throw decided();

        const player = await IdentityLinkService.resolveCanonical(row.owner);
        await AuditService.log({
            actor: actor.name, action: 'standings_appeal.decide', target_type: 'global_score', target_id: row.global_score_id,
            details: JSON.stringify({ appealId, decision: status, reason: input.reason }),
            ip_address: actor.ip, correlation_id: actor.correlationId,
        }).catch(() => { logWarn(`Standings appeal ${appealId}: the decision was not audited`); });
        void ActivityLogService.record({
            roomId: null, category: 'admin', eventType: 'standings_appeal_decided',
            userId: player, actorUserId: actor.userId, gameName: row.game, score: row.score, source: 'vpx',
            summary: `${status === 'upheld' ? 'Upheld' : 'Denied'} an appeal: ${scoreText(row.score)} on ${row.game}`,
            details: { appealId, globalScoreId: row.global_score_id, decision: status, reason: input.reason },
        });
        const what = status === 'upheld'
            ? `Your appeal was upheld: your **${row.game}** score of ${scoreText(row.score)} now counts in the Witness only standings.`
            : `Your appeal was denied: your **${row.game}** score of ${scoreText(row.score)} stays out of the Witness only standings. It still counts in All scores.`;
        const { NotificationService } = await import('./NotificationService.js');
        void trackBackground(NotificationService.notify({
            userId: player, type: 'appealDecision',
            message: `${what}\nReason: ${input.reason}\n${settingsUrl()}`,
            pushUrl: settingsUrl(), pushBody: what.replace(/\*\*/g, ''),
        }));
    }
}
