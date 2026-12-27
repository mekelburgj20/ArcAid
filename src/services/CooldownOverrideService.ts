import { v4 as uuidv4 } from 'uuid';
import { EmbedBuilder } from 'discord.js';
import { getDatabase } from '../database/database.js';
import { TournamentEngine } from '../engine/TournamentEngine.js';
import { cooldownDaysRemaining } from './PickQueueService.js';
import { lastRunOfGame } from './GameCooldownService.js';
import { NotificationService } from './NotificationService.js';
import { ActivityLogService } from './ActivityLogService.js';
import { AuditService } from './AuditService.js';
import { presentableName, resolveUserLabels } from './PlayerProfileResolver.js';
import {
    closeChannelEmbed, getTournamentColor, resolveAnnouncementChannelId, resolveUserMention, sendChannelEmbed,
} from '../utils/discord.js';
import { askButton, decisionButtons } from '../utils/cooldownOverrideButtons.js';
import { publicBaseUrl, roomPicksUrl } from '../utils/publicLinks.js';
import { escapeMd } from '../utils/runRecapText.js';
import { trackBackground } from '../utils/backgroundTasks.js';
import { logError, logInfo } from '../utils/logger.js';

/**
 * A6 - one-time cooldown exceptions ("allow it once").
 *
 * A pick waiting for its table's cooldown can be allowed by a room admin: the
 * player asks (only where the tournament's own setting is on), or the admin
 * allows it with no request. The exception is one column on the queued row
 * (`games.cooldown_override_granted_at`), read by `TournamentEngine.isQueuedRowEligible`
 * alone, and gone the moment the pick leaves the queue. It works at the
 * player's next turn, at once only when they hold an open pick and a slot is
 * free, and never touches the game that is running.
 *
 * Requests are closed by `settle`, which looks at the facts (is the pick still
 * queued, is the cooldown over, is the setting still on...) instead of hooking
 * every path that can change one of them. It runs before every read and write
 * here and once a minute, so a request can never be answered after its reason
 * is gone. Every status change is an `UPDATE ... WHERE status = 'pending'`
 * acted on only when `changes === 1`: the first admin wins.
 */

/** Requests one player may have waiting in one tournament. */
export const MAX_PENDING_PER_PLAYER = 2;
/** A request nobody answered closes after this many days. */
export const REQUEST_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export type CloseReason = 'left_queue' | 'cooldown_over' | 'seven_days' | 'tournament_ended' | 'turned_off';

const CLOSE_TEXT: Record<CloseReason, string> = {
    left_queue: 'The pick is no longer in the queue.',
    cooldown_over: 'The cooldown is over, so this pick no longer needs an exception.',
    seven_days: `Nobody answered within ${REQUEST_DAYS} days.`,
    tournament_ended: 'The tournament has ended.',
    turned_off: 'This tournament no longer takes requests.',
};

export type OverrideErrorCode =
    | 'NOT_FOUND' | 'TURNED_OFF' | 'PAUSED' | 'NOT_IN_COOLDOWN' | 'ALREADY_ALLOWED' | 'ALREADY_ASKED'
    | 'ALREADY_DENIED' | 'TOO_MANY' | 'ALREADY_DECIDED' | 'CLOSED';

/** A refusal whose message is ready to show. */
export class CooldownOverrideError extends Error {
    constructor(public readonly code: OverrideErrorCode, message: string) {
        super(message);
        this.name = 'CooldownOverrideError';
    }
    get httpStatus(): number { return this.code === 'NOT_FOUND' ? 404 : 409; }
}

/** Where a held pick stands with its exception, for the queue views. */
export interface PickException {
    state: 'none' | 'pending' | 'allowed' | 'denied';
    /** The player may ask now. */
    canAsk: boolean;
}

/** Who decided: a Discord/Google account, or a password admin's name. */
export interface Decider {
    userId: string | null;
    name: string | null;
}

interface DecisionContext {
    by: Decider;
    via: 'web' | 'discord';
    ip?: string;
    correlationId?: string;
}

interface RequestRow {
    id: string;
    game_room_id: string;
    tournament_id: string;
    game_id: string | null;
    game_name: string;
    requester_user_id: string;
    days_remaining_at_request: number;
    status: 'pending' | 'approved' | 'denied' | 'expired';
    close_reason: CloseReason | null;
    requested_at: string;
    resolved_by: string | null;
    resolved_at: string | null;
    discord_channel_id: string | null;
    discord_message_id: string | null;
}

/** A queued pick with what its tournament says about exceptions. */
interface PickRow {
    id: string;
    name: string;
    tournament_id: string;
    global_game_id: string | null;
    picker_discord_id: string | null;
    cooldown_override_granted_at: string | null;
    tournament_name: string;
    tournament_type: string | null;
    game_room_id: string | null;
    room_slug: string | null;
    room_name: string | null;
    is_active: number;
    enabled: number;
    poll_picks: number | null;
    winner_picks: number | null;
    season_finished_at: string | null;
}

const PICK_SQL = `
    SELECT g.id, g.name, g.tournament_id, g.global_game_id, g.picker_discord_id, g.cooldown_override_granted_at,
           t.name AS tournament_name, t.type AS tournament_type, t.game_room_id, t.is_active, t.poll_picks, t.winner_picks,
           t.season_finished_at, t.cooldown_overrides_enabled AS enabled, r.slug AS room_slug, r.name AS room_name
      FROM games g JOIN tournaments t ON t.id = g.tournament_id LEFT JOIN game_rooms r ON r.id = t.game_room_id
     WHERE g.status = 'QUEUED' AND g.name != '[Pending Pick]'`;

/** The setting is on and this tournament has player queues at all. */
const takesExceptions = (t: Pick<PickRow, 'enabled' | 'poll_picks' | 'winner_picks'>) =>
    !!t.enabled && !t.poll_picks && t.winner_picks !== 0;

const daysWords = (n: number) => `${n} day${n === 1 ? '' : 's'}`;

async function nameOf(userId: string | null): Promise<string> {
    if (!userId) return 'An admin';
    return (await resolveUserLabels([userId]))[userId] ?? presentableName(userId);
}

export class CooldownOverrideService {
    private static async pick(gameId: string): Promise<PickRow | undefined> {
        const db = await getDatabase();
        return db.get<PickRow>(`${PICK_SQL} AND g.id = ?`, gameId);
    }

    private static async byId(requestId: string): Promise<RequestRow | undefined> {
        const db = await getDatabase();
        return db.get<RequestRow>('SELECT * FROM cooldown_override_requests WHERE id = ?', requestId);
    }

    private static async inCooldown(p: PickRow): Promise<boolean> {
        return !(await TournamentEngine.getInstance()
            .isGameEligible(p.tournament_id, p.name, undefined, { quiet: true, globalGameId: p.global_game_id }));
    }

    private static daysLeft(p: PickRow): Promise<number> {
        return cooldownDaysRemaining(p.tournament_id, p.name, { minDays: 1, globalGameId: p.global_game_id });
    }

    /** An admin said no since the table was last played here: that answer holds for this whole cooldown. */
    private static async deniedThisCooldown(p: PickRow, userId: string): Promise<boolean> {
        const db = await getDatabase();
        const lastRun = await lastRunOfGame(p.tournament_id, p.name, p.global_game_id);
        return !!(await db.get(
            `SELECT 1 FROM cooldown_override_requests
              WHERE tournament_id = ? AND requester_user_id = ? AND status = 'denied' AND LOWER(game_name) = LOWER(?)
                AND resolved_at >= ?`,
            p.tournament_id, userId, p.name, lastRun?.start_date ?? '',
        ));
    }

    private static async pendingFor(tournamentId: string, userId: string): Promise<number> {
        const db = await getDatabase();
        const row = await db.get<{ n: number }>(
            `SELECT COUNT(*) AS n FROM cooldown_override_requests
              WHERE tournament_id = ? AND requester_user_id = ? AND status = 'pending'`, tournamentId, userId);
        return row?.n ?? 0;
    }

    // ------------------------------------------------------------------
    // Reads
    // ------------------------------------------------------------------

    /** Where each of these held picks stands. One player's queue at a time, so the loop is short. */
    static async statesFor(gameIds: string[], userId: string): Promise<Map<string, PickException>> {
        const out = new Map<string, PickException>();
        if (gameIds.length === 0) return out;
        const db = await getDatabase();
        const marks = gameIds.map(() => '?').join(',');
        const picks = await db.all<PickRow[]>(`${PICK_SQL} AND g.id IN (${marks})`, ...gameIds);
        for (const tournamentId of new Set(picks.map(p => p.tournament_id))) await this.settle({ tournamentId });
        const pending = new Set((await db.all<Array<{ game_id: string }>>(
            `SELECT game_id FROM cooldown_override_requests WHERE status = 'pending' AND game_id IN (${marks})`, ...gameIds,
        )).map(r => r.game_id));
        for (const p of picks) {
            const state = p.cooldown_override_granted_at ? 'allowed'
                : pending.has(p.id) ? 'pending'
                : await this.deniedThisCooldown(p, userId) ? 'denied' : 'none';
            const canAsk = state === 'none' && takesExceptions(p) && !!p.is_active
                && await this.pendingFor(p.tournament_id, userId) < MAX_PENDING_PER_PLAYER;
            out.set(p.id, { state, canAsk });
        }
        return out;
    }

    /** The tournament's own setting, where it means something. */
    static async isOnFor(tournamentId: string): Promise<boolean> {
        const db = await getDatabase();
        const t = await db.get(
            'SELECT cooldown_overrides_enabled AS enabled, poll_picks, winner_picks FROM tournaments WHERE id = ?', tournamentId);
        return !!t && takesExceptions(t);
    }

    /** Whether a player may be offered "ask" for a game they are about to queue here. */
    static async canAskIn(tournamentId: string, userId: string): Promise<boolean> {
        if (!(await this.isOnFor(tournamentId))) return false;
        await this.settle({ tournamentId });
        return await this.pendingFor(tournamentId, userId) < MAX_PENDING_PER_PLAYER;
    }

    /** The admin queue: every request waiting in this room, oldest first. */
    static async listPending(roomId: string) {
        await this.settle({ roomId });
        const db = await getDatabase();
        const rows = await db.all<RequestRow[]>(
            `SELECT * FROM cooldown_override_requests WHERE game_room_id = ? AND status = 'pending' ORDER BY requested_at`, roomId);
        const names = await resolveUserLabels(rows.map(r => r.requester_user_id));
        const out = [];
        for (const r of rows) {
            const p = r.game_id ? await this.pick(r.game_id) : undefined;
            if (!p) continue;
            out.push({
                id: r.id,
                gameId: r.game_id,
                gameName: r.game_name,
                tournamentId: r.tournament_id,
                tournamentName: p.tournament_name,
                playerName: names[r.requester_user_id] ?? presentableName(null),
                daysLeft: await this.daysLeft(p),
                requestedAt: r.requested_at,
                closesAt: new Date(Date.parse(r.requested_at) + REQUEST_DAYS * DAY_MS).toISOString(),
            });
        }
        return out;
    }

    static async pendingCount(roomId: string): Promise<number> {
        await this.settle({ roomId });
        const db = await getDatabase();
        const row = await db.get<{ n: number }>(
            `SELECT COUNT(*) AS n FROM cooldown_override_requests WHERE game_room_id = ? AND status = 'pending'`, roomId);
        return row?.n ?? 0;
    }

    /** The room a button belongs to: it carries only the request's or the pick's id. */
    static async roomOf(ref: { requestId: string } | { gameId: string }): Promise<string | null> {
        if ('requestId' in ref) return (await this.byId(ref.requestId))?.game_room_id ?? null;
        return (await this.pick(ref.gameId))?.game_room_id ?? null;
    }

    // ------------------------------------------------------------------
    // The player asks
    // ------------------------------------------------------------------

    static async request(opts: { gameId: string; userId: string; roomId?: string | null }): Promise<{ gameName: string; tournamentName: string }> {
        const p = await this.pick(opts.gameId);
        if (!p || !p.game_room_id || p.picker_discord_id !== opts.userId || (opts.roomId && p.game_room_id !== opts.roomId)) {
            throw new CooldownOverrideError('NOT_FOUND', 'That pick is not in your queue any more.');
        }
        try {
            return await this.insertRequest(p, opts.userId);
        } catch (err) {
            if (err instanceof CooldownOverrideError) {
                void ActivityLogService.record({
                    roomId: p.game_room_id, category: 'lifecycle', eventType: 'cooldown_exception_refused', severity: 'problem',
                    userId: opts.userId, tournamentId: p.tournament_id, gameId: p.id, gameName: p.name,
                    summary: `Could not ask for a cooldown exception: ${p.name}`, details: { code: err.code, reason: err.message },
                });
            }
            throw err;
        }
    }

    private static async insertRequest(p: PickRow, userId: string): Promise<{ gameName: string; tournamentName: string }> {
        const db = await getDatabase();
        await this.settle({ tournamentId: p.tournament_id });

        if (!takesExceptions(p)) throw new CooldownOverrideError('TURNED_OFF', `${p.tournament_name} does not take requests for exceptions.`);
        if (p.season_finished_at) throw new CooldownOverrideError('TURNED_OFF', `${p.tournament_name} has ended.`);
        if (!p.is_active) throw new CooldownOverrideError('PAUSED', `${p.tournament_name} is paused. Ask again once it is running.`);
        if (p.cooldown_override_granted_at) {
            throw new CooldownOverrideError('ALREADY_ALLOWED', `An admin already allowed ${p.name}. It plays at your next turn.`);
        }
        if (!(await this.inCooldown(p))) {
            throw new CooldownOverrideError('NOT_IN_COOLDOWN', `${p.name} is not in cooldown any more. It plays at your next turn.`);
        }
        if (await this.deniedThisCooldown(p, userId)) {
            throw new CooldownOverrideError('ALREADY_DENIED', `An admin already said no to ${p.name}. It stays in your queue and plays when its cooldown ends.`);
        }

        const id = uuidv4();
        const days = await this.daysLeft(p);
        // The two limits are part of the INSERT, so two presses at once cannot pass both.
        const res = await db.run(
            `INSERT OR IGNORE INTO cooldown_override_requests
                (id, game_room_id, tournament_id, game_id, game_name, requester_user_id, days_remaining_at_request, status, requested_at)
             SELECT ?, ?, ?, ?, ?, ?, ?, 'pending', ?
              WHERE (SELECT COUNT(*) FROM cooldown_override_requests
                      WHERE tournament_id = ? AND requester_user_id = ? AND status = 'pending') < ?`,
            id, p.game_room_id, p.tournament_id, p.id, p.name, userId, days, new Date().toISOString(),
            p.tournament_id, userId, MAX_PENDING_PER_PLAYER,
        );
        if (res.changes !== 1) {
            const own = await db.get(`SELECT 1 FROM cooldown_override_requests WHERE game_id = ? AND status = 'pending'`, p.id);
            throw own
                ? new CooldownOverrideError('ALREADY_ASKED', `You already asked for ${p.name}. The room's admins have your request.`)
                : new CooldownOverrideError('TOO_MANY', `You already have ${MAX_PENDING_PER_PLAYER} requests waiting in ${p.tournament_name}. Wait for an answer, or remove one of those picks.`);
        }
        // Only a held pick can be allowed, so one the rotation has not reached yet goes on hold now.
        await db.run(`UPDATE games SET queue_held_at = ? WHERE id = ? AND status = 'QUEUED' AND queue_held_at IS NULL`, new Date().toISOString(), p.id);

        void ActivityLogService.record({
            roomId: p.game_room_id, category: 'lifecycle', eventType: 'cooldown_exception_requested',
            userId, tournamentId: p.tournament_id, gameId: p.id, gameName: p.name,
            summary: `Asked for a cooldown exception: ${p.name} (${daysWords(days)} left)`,
        });
        void trackBackground(this.announce(id, p, userId, days)
            .catch(err => logError('Could not tell the admins about an exception request (continuing):', err)));
        return { gameName: p.name, tournamentName: p.tournament_name };
    }

    // ------------------------------------------------------------------
    // An admin decides
    // ------------------------------------------------------------------

    /**
     * Allow or deny a request. Throws `ALREADY_DECIDED` with who decided when
     * somebody else was first, `CLOSED` with why when the request is over.
     * `started` = the player held an open pick, so the game is live now.
     */
    static async resolve(opts: DecisionContext & {
        requestId: string; roomId: string; decision: 'approved' | 'denied';
    }): Promise<{ gameName: string; tournamentName: string; started: boolean }> {
        const db = await getDatabase();
        const found = await this.byId(opts.requestId);
        if (!found || found.game_room_id !== opts.roomId) throw new CooldownOverrideError('NOT_FOUND', 'That request is gone.');
        await this.settle({ tournamentId: found.tournament_id });

        const res = await db.run(
            `UPDATE cooldown_override_requests SET status = ?, resolved_by = ?, resolved_at = ? WHERE id = ? AND status = 'pending'`,
            opts.decision, opts.by.userId ?? opts.by.name ?? 'admin', new Date().toISOString(), opts.requestId,
        );
        if (res.changes !== 1) throw await this.tooLate(opts, (await this.byId(opts.requestId)) ?? found);

        const p = found.game_id ? await this.pick(found.game_id) : undefined;
        if (!p || (opts.decision === 'approved' && !(await this.grant(p.id)))) {
            // It left the queue between the two statements.
            await db.run(
                `UPDATE cooldown_override_requests SET status = 'expired', close_reason = 'left_queue', resolved_by = NULL WHERE id = ?`, found.id);
            this.refreshPost(found.id);
            throw new CooldownOverrideError('CLOSED', CLOSE_TEXT.left_queue);
        }

        const started = opts.decision === 'approved' && await this.startIfTheirTurn(p, opts.by);
        await this.recordDecision(p, opts.decision === 'approved' ? 'allowed' : 'denied', opts, found.requester_user_id);
        this.refreshPost(found.id);
        this.tellPlayer(p, found.requester_user_id, opts.decision, started);
        return { gameName: p.name, tournamentName: p.tournament_name, started };
    }

    /**
     * Allow a queued pick with no request (Game States, or queueing for a
     * player). A request that is waiting for it is answered by this.
     */
    static async allow(opts: DecisionContext & {
        gameId: string; roomId: string;
    }): Promise<{ gameName: string; tournamentName: string; started: boolean }> {
        const db = await getDatabase();
        const p = await this.pick(opts.gameId);
        if (!p || p.game_room_id !== opts.roomId || !p.picker_discord_id) {
            throw new CooldownOverrideError('NOT_FOUND', 'That pick is not in a player\'s queue any more.');
        }
        await this.settle({ tournamentId: p.tournament_id });
        const waiting = await db.get<{ id: string }>(
            `SELECT id FROM cooldown_override_requests WHERE game_id = ? AND status = 'pending'`, p.id);
        if (waiting) return this.resolve({ ...opts, requestId: waiting.id, decision: 'approved' });

        if (!takesExceptions(p)) {
            throw new CooldownOverrideError('TURNED_OFF', `${p.tournament_name} does not allow exceptions. Turn on "Cooldown exceptions" in its settings first.`);
        }
        if (p.cooldown_override_granted_at) throw new CooldownOverrideError('ALREADY_ALLOWED', `${p.name} is already allowed.`);
        if (!(await this.inCooldown(p))) throw new CooldownOverrideError('NOT_IN_COOLDOWN', `${p.name} is not in cooldown, so it needs no exception.`);
        if (!(await this.grant(p.id))) throw new CooldownOverrideError('CLOSED', CLOSE_TEXT.left_queue);

        const started = await this.startIfTheirTurn(p, opts.by);
        await this.recordDecision(p, 'allowed', opts, p.picker_discord_id);
        this.tellPlayer(p, p.picker_discord_id, 'approved', started);
        return { gameName: p.name, tournamentName: p.tournament_name, started };
    }

    private static async grant(gameId: string): Promise<boolean> {
        const db = await getDatabase();
        const now = new Date().toISOString();
        const res = await db.run(
            `UPDATE games SET cooldown_override_granted_at = ?, queue_held_at = COALESCE(queue_held_at, ?) WHERE id = ? AND status = 'QUEUED'`,
            now, now, gameId);
        return res.changes === 1;
    }

    /** The exception stands whatever happens here: a failed start leaves the pick for the player's next turn. */
    private static async startIfTheirTurn(p: PickRow, by: Decider): Promise<boolean> {
        try {
            const actor = `admin:${by.userId ?? by.name ?? 'admin'}`;
            return await TournamentEngine.getInstance().startGrantedPick(p.id, actor, 'admin_on_behalf') === 'started';
        } catch (err) {
            logError(`Could not start the allowed pick "${p.name}" at once; it plays at the player's next turn:`, err);
            return false;
        }
    }

    private static async tooLate(opts: { decision: string; by: Decider }, r: RequestRow): Promise<CooldownOverrideError> {
        const err = r.status === 'expired'
            ? new CooldownOverrideError('CLOSED', `This request is closed. ${CLOSE_TEXT[r.close_reason ?? 'left_queue']}`)
            : new CooldownOverrideError('ALREADY_DECIDED', `${await nameOf(r.resolved_by)} already ${r.status === 'approved' ? 'allowed' : 'denied'} this request.`);
        void ActivityLogService.record({
            roomId: r.game_room_id, category: 'admin', eventType: 'cooldown_exception_refused', severity: 'problem',
            actorUserId: opts.by.userId, userId: r.requester_user_id, tournamentId: r.tournament_id, gameId: r.game_id, gameName: r.game_name,
            summary: `Cooldown exception not ${opts.decision === 'approved' ? 'allowed' : 'denied'}, the request was already closed: ${r.game_name}`,
            details: { code: err.code, reason: err.message },
        });
        return err;
    }

    private static async recordDecision(p: PickRow, what: 'allowed' | 'denied', opts: DecisionContext, playerId: string): Promise<void> {
        void ActivityLogService.record({
            roomId: p.game_room_id, category: 'admin', eventType: `cooldown_exception_${what}`,
            userId: playerId, actorUserId: opts.by.userId, tournamentId: p.tournament_id, gameId: p.id, gameName: p.name,
            summary: `Cooldown exception ${what}: ${p.name}`,
            details: { via: opts.via, ...(opts.by.userId ? {} : { actorName: opts.by.name }) },
        });
        await AuditService.log({
            actor: opts.by.userId ?? opts.by.name ?? 'admin',
            action: `cooldown_exception.${what}`,
            target_type: 'game',
            target_id: p.id,
            details: JSON.stringify({ roomId: p.game_room_id, tournamentId: p.tournament_id, gameName: p.name, forUserId: playerId, via: opts.via }),
            ip_address: opts.ip ?? '',
            correlation_id: opts.correlationId ?? '',
        });
    }

    // ------------------------------------------------------------------
    // Closing
    // ------------------------------------------------------------------

    /**
     * Close every request whose reason is gone, and (the once-a-minute run,
     * with no scope) take back an exception whose cooldown ended by itself, so
     * it cannot be kept for a later one. Never throws.
     */
    static async settle(scope: { roomId?: string; tournamentId?: string } = {}): Promise<void> {
        try {
            const db = await getDatabase();
            const rows = await db.all<RequestRow[]>(
                `SELECT * FROM cooldown_override_requests WHERE status = 'pending'
                    AND (? IS NULL OR game_room_id = ?) AND (? IS NULL OR tournament_id = ?)`,
                scope.roomId ?? null, scope.roomId ?? null, scope.tournamentId ?? null, scope.tournamentId ?? null);
            for (const r of rows) {
                const reason = await this.closeReason(r);
                if (reason) await this.close(r, reason);
            }
            if (scope.roomId || scope.tournamentId) return;
            for (const p of await db.all<PickRow[]>(`${PICK_SQL} AND g.cooldown_override_granted_at IS NOT NULL`)) {
                if (await this.inCooldown(p)) continue;
                await db.run(`UPDATE games SET cooldown_override_granted_at = NULL WHERE id = ? AND status = 'QUEUED'`, p.id);
            }
        } catch (err) {
            logError('Closing cooldown exception requests failed:', err);
        }
    }

    private static async closeReason(r: RequestRow): Promise<CloseReason | null> {
        const p = r.game_id ? await this.pick(r.game_id) : undefined;
        if (!p || p.name !== r.game_name || p.picker_discord_id !== r.requester_user_id) return 'left_queue';
        if (p.season_finished_at) return 'tournament_ended';
        if (!takesExceptions(p)) return 'turned_off';
        if (!(await this.inCooldown(p))) return 'cooldown_over';
        if (Date.now() - Date.parse(r.requested_at) >= REQUEST_DAYS * DAY_MS) return 'seven_days';
        return null;
    }

    private static async close(r: RequestRow, reason: CloseReason): Promise<void> {
        const db = await getDatabase();
        const res = await db.run(
            `UPDATE cooldown_override_requests SET status = 'expired', close_reason = ?, resolved_at = ? WHERE id = ? AND status = 'pending'`,
            reason, new Date().toISOString(), r.id);
        if (res.changes !== 1) return;
        logInfo(`Cooldown exception request for "${r.game_name}" closed (${reason}).`);
        void ActivityLogService.record({
            roomId: r.game_room_id, category: 'lifecycle', eventType: 'cooldown_exception_closed',
            userId: r.requester_user_id, tournamentId: r.tournament_id, gameId: r.game_id, gameName: r.game_name,
            summary: `Cooldown exception request closed: ${r.game_name}`, details: { reason: CLOSE_TEXT[reason] },
        });
        this.refreshPost(r.id);
    }

    // ------------------------------------------------------------------
    // Telling people
    // ------------------------------------------------------------------

    /** The post in the picks channel with its two buttons, and the admins' opt-in message. */
    private static async announce(requestId: string, p: PickRow, playerId: string, days: number): Promise<void> {
        const db = await getDatabase();
        const playerName = await nameOf(playerId);
        const player = escapeMd(playerName);
        const admins = (await db.all<Array<{ discord_user_id: string }>>(
            'SELECT DISTINCT discord_user_id FROM game_room_admins WHERE game_room_id = ?', p.game_room_id)).map(a => a.discord_user_id);

        const t = await db.get('SELECT discord_channel_id, discord_announce_routes FROM tournaments WHERE id = ?', p.tournament_id);
        const channelId = await resolveAnnouncementChannelId(p.game_room_id, t?.discord_channel_id, 'picks', t?.discord_announce_routes);
        if (channelId) {
            const pingUserIds: string[] = [];
            for (const id of admins) pingUserIds.push(...(await resolveUserMention(id, 'Admin', p.game_room_id)).pingIds);
            const embed = new EmbedBuilder()
                .setTitle(`${p.tournament_name}: exception asked for ${p.name}`.slice(0, 256))
                .setDescription(
                    `**${player}** asks to play **${p.name}** in **${p.tournament_name}** before its cooldown ends (${daysWords(days)} left).\n\n`
                    + '**Allow once**: it plays at their next turn. The game that is running now is not touched.\n'
                    + '**Deny**: it stays in their queue until the cooldown ends.')
                .setColor(getTournamentColor(p.tournament_type))
                .setFooter({ text: 'Only the room\'s admins can answer' })
                .setTimestamp();
            const sent = await sendChannelEmbed(channelId, embed, { pingUserIds, components: decisionButtons(requestId) });
            if (sent?.messageId) {
                await db.run(
                    'UPDATE cooldown_override_requests SET discord_channel_id = ?, discord_message_id = ? WHERE id = ?',
                    sent.threadId ?? channelId, sent.messageId, requestId);
                // Answered on the web while the post was on its way.
                await this.updatePost(requestId);
            }
        }

        const link = p.room_slug ? `${publicBaseUrl()}/${p.room_slug}/admin/pick-exceptions` : undefined;
        for (const id of admins) {
            await NotificationService.notify({
                userId: id, type: 'overrideRequest', roomId: p.game_room_id!, tournamentId: p.tournament_id,
                message: `**${player}** asks you to allow **${p.name}** once in **${p.tournament_name}** (${p.room_name ?? 'your room'}). Its cooldown has ${daysWords(days)} left.${link ? `\nAnswer here: ${link}` : ''}`,
                pushBody: `${playerName} asks to play ${p.name} in ${p.tournament_name} before its cooldown ends.`,
                ...(link ? { pushUrl: link } : {}),
            });
        }
    }

    private static refreshPost(requestId: string): void {
        void trackBackground(this.updatePost(requestId)
            .catch(err => logError('Could not update the post of a closed exception request (continuing):', err)));
    }

    /** Write the answer into the request's post and take its buttons away. */
    private static async updatePost(requestId: string): Promise<void> {
        const r = await this.byId(requestId);
        if (!r || r.status === 'pending' || !r.discord_channel_id || !r.discord_message_id) return;
        const db = await getDatabase();
        const t = await db.get('SELECT name, type FROM tournaments WHERE id = ?', r.tournament_id);
        const player = escapeMd(await nameOf(r.requester_user_id));
        const head = r.status === 'approved' ? 'allowed once' : r.status === 'denied' ? 'not allowed' : 'request closed';
        const answer = r.status === 'approved' ? `Allowed by **${escapeMd(await nameOf(r.resolved_by))}**. It plays at their next turn.`
            : r.status === 'denied' ? `Denied by **${escapeMd(await nameOf(r.resolved_by))}**. It stays in their queue until the cooldown ends.`
            : CLOSE_TEXT[r.close_reason ?? 'left_queue'];
        const embed = new EmbedBuilder()
            .setTitle(`${t?.name ?? 'Tournament'}: ${r.game_name} ${head}`.slice(0, 256))
            .setDescription(`**${player}** asked to play **${r.game_name}** in **${t?.name ?? 'the tournament'}** before its cooldown ended.\n\n${answer}`)
            .setColor(getTournamentColor(t?.type))
            .setTimestamp();
        await closeChannelEmbed(r.discord_channel_id, r.discord_message_id, embed);
    }

    /** The player's opt-in message about an answer. */
    private static tellPlayer(p: PickRow, playerId: string, decision: 'approved' | 'denied', started: boolean): void {
        const body = decision === 'denied'
            ? 'The answer is no for now. It stays in your queue and plays when its cooldown ends.'
            : started ? 'An admin allowed it, and it is live now.' : 'An admin allowed it once. It plays at your next turn.';
        void trackBackground(NotificationService.notify({
            userId: playerId, type: 'pickHeld', roomId: p.game_room_id!, tournamentId: p.tournament_id,
            message: `About your pick **${p.name}** in **${p.tournament_name}**: ${body}`,
            pushBody: `${p.name} in ${p.tournament_name}: ${body}`,
            ...(p.room_slug ? { pushUrl: roomPicksUrl(p.room_slug, p.tournament_name) } : {}),
        }));
    }

    /**
     * A rotation just put this pick on hold: tell its player (opt-in), with
     * the button to ask where the tournament takes requests. Never sent for a
     * pick the player queued knowing it would wait: that one starts on hold.
     */
    static async notifyHeld(gameId: string): Promise<void> {
        const p = await this.pick(gameId);
        if (!p?.picker_discord_id || !p.game_room_id || p.cooldown_override_granted_at) return;
        const canAsk = (await this.statesFor([p.id], p.picker_discord_id)).get(p.id)?.canAsk ?? false;
        const days = await this.daysLeft(p);
        const link = p.room_slug ? roomPicksUrl(p.room_slug, p.tournament_name) : undefined;
        await NotificationService.notify({
            userId: p.picker_discord_id, type: 'pickHeld', roomId: p.game_room_id, tournamentId: p.tournament_id,
            message: `Your pick **${p.name}** in **${p.tournament_name}** is on hold: it was played there recently and can play again in ${daysWords(days)}. `
                + `It keeps its place at the front of your queue.${canAsk ? ' You can ask the room\'s admins to allow it once.' : ''}${link ? `\n${link}` : ''}`,
            pushBody: `${p.name} in ${p.tournament_name} can play again in ${daysWords(days)}.`,
            ...(link ? { pushUrl: link } : {}),
            ...(canAsk ? { components: askButton(p.id) } : {}),
        });
    }
}
