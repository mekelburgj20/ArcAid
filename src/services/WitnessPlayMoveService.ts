import { getDatabase } from '../database/database.js';
import { logError, logInfo, logWarn } from '../utils/logger.js';
import { isMidnightGame } from '../utils/midnightRule.js';
import { integrityEvidenceOf } from '../utils/sanctionedRules.js';
import { isSelfCorrectionLocked } from '../utils/scoreCorrectionPolicy.js';
import { ActivityLogService } from './ActivityLogService.js';
import { IdentityLinkService } from './IdentityLinkService.js';
import { escapeMd } from '../utils/runRecapText.js';
import type { DbRow } from './WitnessEvidenceService.js';
import type { VpxScoreInput } from './VpxScoreIngestService.js';
import { trackBackground } from '../utils/backgroundTasks.js';

/**
 * W131.4 (ADR 0045, docs/shared-device-plan.md §6) - moving a play on a shared
 * Witness device to the player who really played it.
 *
 * Owner rulings 2026-11-27: a move is not an edit (the number never changes,
 * only whose it is); BOTH players agree to every move (either may start it,
 * the other accepts; a device owner has no say over anyone's scores); never in
 * a Sanctioned or Limited-attempts tournament, never once the card is locked.
 *
 * Accepting never UPDATEs the player on a score row. The play LANDS for the
 * receiver through the ingest itself (`VpxScoreIngestService.ingest`, with the
 * receiver's routing, entry and checks, as if their device had reported it),
 * and only then is it REMOVED from the giver through the delete path
 * (`ScoreHistoryService.deleteEvent`, which tombstones it for the giver so a
 * cabinet replay cannot bring it back, recomputes their `submissions` best and
 * drops the caches; their Global row is soft-deleted the same way). A landing
 * that throws leaves the play with the giver. Nothing is announced: the play
 * was posted when it first landed.
 */

/** A request nobody answered expires after this many days. */
export const MOVE_EXPIRY_DAYS = 7;
/** A play that counted on no tournament board can be moved this long after it arrived. */
export const UNBOARDED_MOVE_DAYS = 30;
/** Plays in one request. */
export const MAX_PLAYS_PER_MOVE = 50;

export type MoveStatus = 'pending' | 'accepted' | 'declined' | 'cancelled' | 'expired' | 'failed';

export type MoveErrorCode = 'NOT_FOUND' | 'NOT_ALLOWED' | 'INVALID' | 'REFUSED' | 'NOT_PENDING';

export class WitnessPlayMoveError extends Error {
    constructor(readonly code: MoveErrorCode, message: string, readonly reasons: string[] = []) {
        super(message);
        this.name = 'WitnessPlayMoveError';
    }
}

/** Where a play would count for the receiver (the ingest's own `match`, dry run). */
export type MovePreview = {
    counts: Array<{ gameName: string; tournamentName: string | null; roomName: string | null }>;
    /** Nothing takes it on a board, so it goes to the receiver's Global Scoreboard record (when the device allows). */
    global: boolean;
    /** Why it would count in no tournament, when one of that name is open to them. */
    reason: string | null;
};

export type MovePlaySummary = {
    playId: number;
    tableName: string;
    score: number;
    playedAt: string;
    preview: MovePreview | null;
};

export type MoveView = {
    id: number;
    deviceId: string;
    deviceKind: 'cabinet' | 'pc';
    status: MoveStatus;
    createdAt: string;
    decidedAt: string | null;
    expiresAt: string;
    reason: string | null;
    fromLabel: string | null;
    toLabel: string | null;
    /** The viewer started it. */
    byYou: boolean;
    /** The viewer is the one who has to answer it. */
    answerByYou: boolean;
    /** The viewer is the one the plays are going to. */
    toYou: boolean;
    plays: MovePlaySummary[];
};

type MoveRow = {
    id: number; device_id: string; from_user_id: string; to_user_id: string; initiated_by: string;
    status: string; created_at: string; decided_at: string | null; decided_by: string | null; reason: string | null;
};

type TrailRow = DbRow & {
    moved_to_move_id: number | null;
    moved_from_move_id: number | null;
};

type Play = { key: string; rows: TrailRow[] };

const LOCKED_TEXT = 'It was played in a Sanctioned or Limited-attempts tournament, where plays cannot be moved (a host can still delete it).';

function playKey(r: { device_id: string; played_at: string; score: number; table_name: string }): string {
    return `${r.device_id}|${r.played_at}|${r.score}|${r.table_name}`;
}

/** SQLite `datetime('now')` text → epoch seconds. */
function sqliteSeconds(text: string): number {
    const ms = Date.parse(text.includes('T') ? text : `${text.replace(' ', 'T')}Z`);
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

function plural(n: number, one: string, many: string): string {
    return `${n} ${n === 1 ? one : many}`;
}

function answererOf(m: Pick<MoveRow, 'initiated_by' | 'from_user_id' | 'to_user_id'>): string {
    return m.initiated_by === m.from_user_id ? m.to_user_id : m.from_user_id;
}

const TRAIL_SELECT = `SELECT e.*, g.name AS game_name FROM witness_evidence e LEFT JOIN games g ON g.id = e.game_id`;

export class WitnessPlayMoveService {
    /**
     * The plays named by `playIds` (any trail row of each), with every trail row
     * of each play still credited to `holderId` on this device.
     */
    private static async loadPlays(deviceId: string, holderId: string, seedIds: number[]): Promise<{ plays: Play[]; foreign: boolean; missing: boolean }> {
        const db = await getDatabase();
        if (seedIds.length === 0) return { plays: [], foreign: false, missing: true };
        const seeds = await db.all<TrailRow[]>(
            `${TRAIL_SELECT} WHERE e.device_id = ? AND e.id IN (${seedIds.map(() => '?').join(',')})`,
            deviceId, ...seedIds,
        );
        const missing = seeds.length < new Set(seedIds).size;
        const foreign = seeds.some(s => s.canonical_user_id !== holderId);
        const keys = new Map<string, TrailRow>();
        for (const s of seeds) if (!keys.has(playKey(s))) keys.set(playKey(s), s);
        const plays: Play[] = [];
        for (const [key, s] of keys) {
            const rows = await db.all<TrailRow[]>(
                `${TRAIL_SELECT}
                  WHERE e.device_id = ? AND e.canonical_user_id = ? AND e.played_at = ? AND e.score = ? AND e.table_name = ?
                    AND e.moved_to_move_id IS NULL
                  ORDER BY e.id`,
                deviceId, holderId, s.played_at, s.score, s.table_name,
            );
            plays.push({ key, rows });
        }
        return { plays, foreign, missing };
    }

    private static async movePlays(move: MoveRow): Promise<Play[]> {
        const db = await getDatabase();
        const items = await db.all<Array<{ evidence_id: number }>>(
            'SELECT evidence_id FROM witness_play_move_items WHERE move_id = ? ORDER BY evidence_id', move.id,
        );
        const { plays } = await WitnessPlayMoveService.loadPlays(move.device_id, move.from_user_id, items.map(i => i.evidence_id));
        return plays;
    }

    /** The ingest input that lands this play for `toUserId`, as their device would have reported it. */
    private static async inputFor(play: Play, toUserId: string, deviceId: string, moveId: number | null): Promise<VpxScoreInput> {
        const db = await getDatabase();
        const first = play.rows[0]!;
        const device = await db.get<{ device_type: string | null }>(
            'SELECT device_type FROM witness_devices WHERE atgames_unique_id = ?', deviceId,
        );
        let playDevice: 'pc' | 'vr_headset' | null = null;
        for (const r of play.rows) {
            if (!r.global_score_id) continue;
            const g = await db.get<{ device: string | null }>('SELECT device FROM global_scores WHERE id = ?', r.global_score_id);
            if (g?.device === 'vr_headset') playDevice = 'vr_headset';
        }
        const { rowToEvidence } = await import('./WitnessEvidenceService.js');
        const parsed = play.rows.map(r => rowToEvidence(r));
        // W123 - a row can hold midnight facts alone: the integrity evidence comes
        // from the row that has it, the midnight facts from the row that flagged
        // the play (else any that has them), so a move loses neither.
        const integrityRow = parsed.find(p => integrityEvidenceOf(p.evidence));
        const midnightRow = parsed.find(p => isMidnightGame(p.midnightResult))
            ?? parsed.find(p => p.evidence?.midnight || p.evidence?.utcOffset != null);
        const baseEvidence = (integrityRow ?? midnightRow)?.evidence ?? null;
        const withQuit = parsed.find(p => p.quit != null);
        const withBalls = parsed.find(p => p.ballPoints && p.ballPoints.length > 0);
        const endedTs = sqliteSeconds(first.played_at);
        // The game's start, when the device filed it as an observation; only a
        // Limited-attempts tournament reads it, and those refuse moves.
        const obs = await db.get<{ launch_ts: number }>(
            `SELECT launch_ts FROM witness_observations
              WHERE atgames_unique_id = ? AND exit_ts = ? AND kind = 'game' ORDER BY id LIMIT 1`,
            deviceId, endedTs,
        );
        const { WitnessService } = await import('./WitnessService.js');
        const target = await WitnessService.getDeviceTarget(deviceId, toUserId);
        return {
            canonicalUserId: await IdentityLinkService.resolveCanonical(toUserId),
            deviceType: device?.device_type === 'desktop' ? 'desktop' : 'atgames',
            playDevice,
            tableName: first.table_name,
            rom: first.rom,
            score: first.score,
            startedTs: obs?.launch_ts ?? endedTs,
            // W123 - the midnight rule reads only what the device itself sent.
            deviceStartedTs: (midnightRow ?? parsed.find(p => p.deviceStartedTs != null))?.deviceStartedTs ?? null,
            endedTs,
            target,
            deviceId,
            evidence: baseEvidence && {
                ...baseEvidence,
                utcOffset: midnightRow?.evidence?.utcOffset ?? null,
                midnight: midnightRow?.evidence?.midnight ?? null,
            },
            ballPoints: withBalls?.ballPoints ?? null,
            quit: withQuit ? { quit: withQuit.quit === true, quitBall: withQuit.quitBall } : null,
            attribution: null,
            move: moveId != null ? { id: moveId } : null,
        };
    }

    /** Where the play would count for `toUserId` (dry run), and whether that is somewhere moves are refused. */
    private static async preview(play: Play, toUserId: string, deviceId: string): Promise<MovePreview & { locked: boolean }> {
        const { VpxScoreIngestService } = await import('./VpxScoreIngestService.js');
        const input = await WitnessPlayMoveService.inputFor(play, toUserId, deviceId, null);
        const m = await VpxScoreIngestService.match(input);
        if (m.kind === 'target') {
            const db = await getDatabase();
            const ids = [...new Set(m.targets.map(t => t.tournament_id).filter((x): x is string => !!x))];
            const names = new Map<string, { t: string | null; r: string | null }>();
            if (ids.length) {
                const rows = await db.all<Array<{ id: string; name: string | null; room: string | null }>>(
                    `SELECT t.id, t.name, gr.name AS room FROM tournaments t
                       LEFT JOIN game_rooms gr ON gr.id = t.game_room_id
                      WHERE t.id IN (${ids.map(() => '?').join(',')})`,
                    ...ids,
                );
                for (const r of rows) names.set(r.id, { t: r.name, r: r.room });
            }
            // W123.2 (ADR 0050) - a board that keeps midnight games off would refuse it on landing.
            const taking: typeof m.targets = [];
            let refused: string | null = null;
            for (const t of m.targets) {
                const why = await VpxScoreIngestService.midnightRefusal(input, t);
                if (why) refused = why;
                else taking.push(t);
            }
            return {
                counts: taking.map(t => ({
                    gameName: t.name,
                    tournamentName: t.tournament_id ? names.get(t.tournament_id)?.t ?? null : null,
                    roomName: t.tournament_id ? names.get(t.tournament_id)?.r ?? null : null,
                })),
                global: taking.length === 0 && m.routing.globalFallback,
                reason: taking.length === 0 ? refused : null,
                locked: m.targets.some(t => isSelfCorrectionLocked(t)),
            };
        }
        return {
            counts: [], global: m.routing.globalFallback,
            reason: m.kind === 'none' ? m.reason : 'It matches several open tables of that name.',
            locked: false,
        };
    }

    /**
     * Why this play cannot move from `fromId` to `toId` now, or null. Checked
     * when the request is made and again when it is accepted.
     */
    private static async refusal(play: Play, fromId: string, toId: string, deviceId: string, ignoreMoveId: number | null): Promise<string | null> {
        const db = await getDatabase();
        const rows = play.rows;
        if (rows.length === 0) return 'This play is no longer credited to the same person.';
        if (rows.some(r => r.moved_from_move_id != null)) return 'This play was already moved once.';
        const ids = rows.map(r => r.id);
        const held = await db.get(
            `SELECT m.id FROM witness_play_move_items i JOIN witness_play_moves m ON m.id = i.move_id
              WHERE i.evidence_id IN (${ids.map(() => '?').join(',')}) AND m.status = 'pending' AND m.id <> ?
              LIMIT 1`,
            ...ids, ignoreMoveId ?? -1,
        );
        if (held) return 'Another move request already holds this play.';

        // Ruling 3: never in a Sanctioned or Limited-attempts tournament, wherever
        // the play landed or was refused (an over-limit play used an attempt there).
        const tids = [...new Set(rows.map(r => r.tournament_id).filter((x): x is string => !!x))];
        if (tids.length) {
            const ts = await db.all<Array<{ integrity_mode: string | null; max_attempts: number | null }>>(
                `SELECT integrity_mode, max_attempts FROM tournaments WHERE id IN (${tids.map(() => '?').join(',')})`,
                ...tids,
            );
            if (ts.some(t => isSelfCorrectionLocked(t))) return LOCKED_TEXT;
        }
        const first = rows[0]!;
        const attempt = await db.get(
            'SELECT 1 FROM attempts WHERE device_id = ? AND canonical_user_id IN (?, ?) AND score = ? AND ended_ts = ? LIMIT 1',
            deviceId, fromId, await IdentityLinkService.resolveCanonical(fromId), first.score, sqliteSeconds(first.played_at),
        );
        if (attempt) return LOCKED_TEXT;

        // Once the card is locked (the table is no longer ACTIVE) the board is settled.
        const boardRows = rows.filter(r => (r.outcome === 'ingested' || r.outcome === 'duplicate') && r.game_id);
        for (const r of boardRows) {
            const g = await db.get<{ status: string }>('SELECT status FROM games WHERE id = ?', r.game_id);
            if (!g || g.status !== 'ACTIVE') return 'The table it counted on has closed, so that board is settled.';
        }
        // A deleted play stays deleted.
        for (const r of rows) {
            if (r.outcome === 'ingested' && r.score_history_id != null) {
                const sh = await db.get('SELECT 1 FROM score_history WHERE id = ?', r.score_history_id);
                if (!sh) return 'It was deleted.';
            }
            if (r.outcome === 'global' && r.global_score_id) {
                const gs = await db.get<{ deleted_at: string | null }>('SELECT deleted_at FROM global_scores WHERE id = ?', r.global_score_id);
                if (gs?.deleted_at) return 'It was deleted.';
            }
        }
        const arrived = Math.min(...rows.map(r => sqliteSeconds(r.created_at)));
        if (boardRows.length === 0 && Date.now() / 1000 - arrived > UNBOARDED_MOVE_DAYS * 86400) {
            return `A play that counted in no tournament can be moved for ${UNBOARDED_MOVE_DAYS} days.`;
        }

        // The receiver was on the device when it was played, and still is.
        const member = await db.get<{ added_at: string }>(
            'SELECT added_at FROM witness_device_players WHERE device_id = ? AND canonical_user_id = ? AND removed_at IS NULL',
            deviceId, toId,
        );
        if (!member) return 'The player it would go to is not on this device.';
        if (sqliteSeconds(member.added_at) > arrived) return 'It was played before the player it would go to joined this device.';

        // W136 (ADR 0048) - a move lands the play for the receiver and then
        // removes it from the giver. With the receiver on Nowhere it would land
        // nowhere and still be removed: the score would be gone for both.
        const { WitnessNowhereService } = await import('./WitnessNowhereService.js');
        if (await WitnessNowhereService.isOn(deviceId, toId)) {
            return 'The player it would go to has this device set to send scores nowhere.';
        }

        const preview = await WitnessPlayMoveService.preview(play, toId, deviceId);
        if (preview.locked) {
            return 'For the player it would go to, it would count in a Sanctioned or Limited-attempts tournament, where plays cannot be moved.';
        }
        return null;
    }

    private static describe(play: Play): string {
        const r = play.rows[0];
        return r ? `${r.game_name ?? r.table_name} ${r.score.toLocaleString('en-US')}` : 'A play';
    }

    /**
     * Start a move. The viewer either gives plays credited to them to another
     * player on the device ("Not me", `toUserId` names who), or claims plays
     * credited to someone else ("That was me"). The other side then answers.
     */
    static async request(args: { actorId: string; deviceId: string; playIds: number[]; toUserId?: string | null }): Promise<MoveView> {
        const { actorId, deviceId } = args;
        const db = await getDatabase();
        const { WitnessDevicePlayersService } = await import('./WitnessDevicePlayersService.js');
        if (!(await WitnessDevicePlayersService.roleOn(deviceId, actorId))) {
            throw new WitnessPlayMoveError('NOT_FOUND', 'No such device on your account.');
        }
        const ids = [...new Set(args.playIds.filter(n => Number.isInteger(n) && n > 0))];
        if (ids.length === 0) throw new WitnessPlayMoveError('INVALID', 'Pick at least one play.');
        if (ids.length > MAX_PLAYS_PER_MOVE) throw new WitnessPlayMoveError('INVALID', `At most ${MAX_PLAYS_PER_MOVE} plays at a time.`);

        const holders = await db.all<Array<{ canonical_user_id: string }>>(
            `SELECT DISTINCT canonical_user_id FROM witness_evidence WHERE device_id = ? AND id IN (${ids.map(() => '?').join(',')})`,
            deviceId, ...ids,
        );
        if (holders.length === 0) throw new WitnessPlayMoveError('INVALID', 'Those plays are not on this device.');
        if (holders.length > 1) throw new WitnessPlayMoveError('INVALID', 'Pick plays credited to one person at a time.');
        const fromId = holders[0]!.canonical_user_id;
        let toId: string;
        if (fromId === actorId) {
            if (!args.toUserId || args.toUserId === actorId) throw new WitnessPlayMoveError('INVALID', 'Choose who played them.');
            if (!(await WitnessDevicePlayersService.roleOn(deviceId, args.toUserId))) {
                throw new WitnessPlayMoveError('INVALID', 'That person is not on this device.');
            }
            toId = args.toUserId;
        } else {
            if (args.toUserId && args.toUserId !== actorId) {
                throw new WitnessPlayMoveError('INVALID', 'You can claim plays for yourself, or give away your own.');
            }
            toId = actorId;
        }

        const { plays, missing } = await WitnessPlayMoveService.loadPlays(deviceId, fromId, ids);
        if (missing) throw new WitnessPlayMoveError('INVALID', 'Those plays are not on this device.');
        const reasons: string[] = [];
        for (const play of plays) {
            const why = await WitnessPlayMoveService.refusal(play, fromId, toId, deviceId, null);
            if (why) reasons.push(`${WitnessPlayMoveService.describe(play)}: ${why}`);
        }
        if (reasons.length) {
            throw new WitnessPlayMoveError('REFUSED', plays.length === 1 ? reasons[0]! : `${plural(reasons.length, 'play', 'plays')} cannot be moved.`, reasons);
        }

        const res = await db.run(
            `INSERT INTO witness_play_moves (device_id, from_user_id, to_user_id, initiated_by) VALUES (?, ?, ?, ?)`,
            deviceId, fromId, toId, actorId,
        );
        const moveId = Number(res.lastID);
        for (const play of plays) {
            for (const r of play.rows) {
                await db.run(
                    'INSERT OR IGNORE INTO witness_play_move_items (move_id, evidence_id, play_key) VALUES (?, ?, ?)',
                    moveId, r.id, play.key,
                );
            }
        }
        const move = (await db.get<MoveRow>('SELECT * FROM witness_play_moves WHERE id = ?', moveId))!;
        WitnessPlayMoveService.recordActivity(move, plays, 'play_move_requested', actorId,
            `Move of ${plural(plays.length, 'Witness play', 'Witness plays')} to another player on the device requested`);
        void trackBackground(WitnessPlayMoveService.notifyRequest(move, plays.length));
        logInfo(`Witness play move #${moveId} requested by ${actorId}: ${plays.length} play(s) on ${deviceId} from ${fromId} to ${toId}`);
        return (await WitnessPlayMoveService.view(move, actorId, true));
    }

    /** The other side agrees: the plays land for the receiver, then leave the giver. */
    static async accept(moveId: number, actorId: string): Promise<MoveView> {
        await WitnessPlayMoveService.expireDue();
        const db = await getDatabase();
        const move = await db.get<MoveRow>('SELECT * FROM witness_play_moves WHERE id = ?', moveId);
        if (!move || (move.from_user_id !== actorId && move.to_user_id !== actorId)) {
            throw new WitnessPlayMoveError('NOT_FOUND', 'No such move request.');
        }
        if (move.status !== 'pending') throw new WitnessPlayMoveError('NOT_PENDING', 'This request has already been answered.');
        if (answererOf(move) !== actorId) {
            throw new WitnessPlayMoveError('NOT_ALLOWED', 'The other player has to agree to this one.');
        }
        // Claimed first, so a second press (or the other side cancelling) cannot run it twice.
        const claimed = await db.run(
            `UPDATE witness_play_moves SET status = 'accepting', decided_at = datetime('now') WHERE id = ? AND status = 'pending'`, moveId,
        );
        if (claimed.changes !== 1) throw new WitnessPlayMoveError('NOT_PENDING', 'This request has already been answered.');
        const finish = (status: MoveStatus, reason: string | null) => db.run(
            `UPDATE witness_play_moves SET status = ?, reason = ?, decided_at = datetime('now'), decided_by = ? WHERE id = ?`,
            status, reason, actorId, moveId,
        );

        const plays = await WitnessPlayMoveService.movePlays(move);
        const reasons: string[] = [];
        for (const play of plays) {
            const why = await WitnessPlayMoveService.refusal(play, move.from_user_id, move.to_user_id, move.device_id, moveId);
            if (why) reasons.push(`${WitnessPlayMoveService.describe(play)}: ${why}`);
        }
        if (plays.length === 0) reasons.push('Its plays are no longer credited to the same person.');
        if (reasons.length) {
            await finish('failed', reasons.join(' '));
            WitnessPlayMoveService.recordActivity(move, plays, 'play_move_failed', actorId, 'Witness play move could not be completed');
            throw new WitnessPlayMoveError('REFUSED', reasons.length === 1 ? reasons[0]! : `${plural(reasons.length, 'play', 'plays')} cannot be moved any more.`, reasons);
        }

        const rooms = new Set<string | null>();
        let moved = 0;
        try {
            for (const play of plays) {
                for (const room of await WitnessPlayMoveService.movePlay(play, move, actorId)) rooms.add(room);
                moved++;
            }
        } catch (err) {
            logError(`Witness play move #${moveId} failed after ${moved} of ${plays.length} play(s):`, err);
            await finish('failed', moved === 0
                ? 'Something went wrong; nothing was moved.'
                : `Something went wrong after ${moved} of ${plays.length} plays were moved.`);
            throw new WitnessPlayMoveError('REFUSED', 'Something went wrong while moving the plays. Try again later.');
        }
        await finish('accepted', null);
        const done = (await db.get<MoveRow>('SELECT * FROM witness_play_moves WHERE id = ?', moveId))!;

        try {
            const { AuditService } = await import('./AuditService.js');
            await AuditService.log({
                actor: actorId, action: 'witness_play_move', target_type: 'witness_device', target_id: move.device_id,
                details: JSON.stringify({ moveId, from: move.from_user_id, to: move.to_user_id, initiatedBy: move.initiated_by, plays: plays.length }),
                ip_address: '', correlation_id: '',
            });
        } catch (err) {
            logWarn(`Witness play move #${moveId}: audit row not written (${err instanceof Error ? err.message : String(err)})`);
        }
        WitnessPlayMoveService.recordActivity(done, plays, 'play_move_accepted', actorId,
            `${plural(plays.length, 'Witness play', 'Witness plays')} moved to the player who played ${plays.length === 1 ? 'it' : 'them'} (both agreed)`,
            [...rooms]);
        void trackBackground(WitnessPlayMoveService.notifyDecision(done, plays.length));
        logInfo(`Witness play move #${moveId} accepted by ${actorId}: ${plays.length} play(s) from ${move.from_user_id} to ${move.to_user_id}`);
        return WitnessPlayMoveService.view(done, actorId, false);
    }

    /**
     * One play: land it for the receiver through the ingest, copy the launcher
     * signature fact across, then remove it from the giver. Returns the rooms
     * the play left or reached.
     */
    private static async movePlay(play: Play, move: MoveRow, actorId: string): Promise<Array<string | null>> {
        const db = await getDatabase();
        const { VpxScoreIngestService } = await import('./VpxScoreIngestService.js');
        const input = await WitnessPlayMoveService.inputFor(play, move.to_user_id, move.device_id, move.id);
        // Switched on since `refusal` looked: throwing leaves the play with the giver.
        if (input.target?.nowhere) throw new Error('the receiver now sends scores nowhere');
        const result = await VpxScoreIngestService.ingest(input);
        const first = play.rows[0]!;
        const keyArgs = [move.id, move.device_id, input.canonicalUserId, first.played_at, first.score, first.table_name] as const;

        // W72 - the launcher's signed record was checked once, when the play arrived.
        const signed = play.rows.find(r => r.signature_ok != null);
        if (signed) {
            await db.run(
                `UPDATE witness_evidence SET signature_ok = ?, signed_by = ?, signature_reason = ?
                  WHERE moved_from_move_id = ? AND device_id = ? AND canonical_user_id = ? AND played_at = ? AND score = ? AND table_name = ?`,
                signed.signature_ok, signed.signed_by ?? null, signed.signature_reason ?? null, ...keyArgs,
            );
        }

        const { ScoreHistoryService } = await import('./ScoreHistoryService.js');
        const { GlobalScoreService } = await import('./GlobalScoreService.js');
        // B1 (ADR 0054): rows of the same play the evidence does not list (an
        // "Also count" copy has no trail row of its own) leave with the play.
        // They go like the listed rows, through `deleteEvent`, whose
        // tombstone is the GIVER's (owner-keyed), so it never blocks the play
        // landing for the receiver, who can count it elsewhere again.
        const listed = new Set(play.rows.map(r => r.score_history_id).filter((id): id is number => id != null));
        const copies = new Set<number>();
        for (const id of listed) {
            for (const member of await ScoreHistoryService.familyOf(id)) {
                if (!listed.has(member.id) && member.submitted_by_user_id !== move.to_user_id) copies.add(member.id);
            }
        }
        for (const r of play.rows) {
            if (r.outcome === 'ingested' && r.score_history_id != null) {
                const row = await ScoreHistoryService.getDeletableRow(r.score_history_id);
                if (row) await ScoreHistoryService.deleteEvent(row, actorId);
            }
            // A repeat names the row an earlier play wrote (W107): not this play's to remove.
            if (r.global_score_id && r.outcome !== 'global_duplicate') await GlobalScoreService.softDelete(r.global_score_id, actorId);
        }
        for (const id of copies) {
            const row = await ScoreHistoryService.getDeletableRow(id);
            if (row) await ScoreHistoryService.deleteEvent(row, actorId);
        }
        await db.run(
            `UPDATE witness_evidence SET moved_to_move_id = ? WHERE id IN (${play.rows.map(() => '?').join(',')})`,
            move.id, ...play.rows.map(r => r.id),
        );

        const reached = await db.all<Array<{ game_room_id: string | null }>>(
            `SELECT DISTINCT game_room_id FROM witness_evidence
              WHERE moved_from_move_id = ? AND device_id = ? AND canonical_user_id = ? AND played_at = ? AND score = ? AND table_name = ?`,
            ...keyArgs,
        );
        logInfo(`Witness play move #${move.id}: "${first.table_name}" ${first.score} landed for ${move.to_user_id} as ${result.status}`);
        return [...play.rows.map(r => r.game_room_id), ...reached.map(r => r.game_room_id)];
    }

    /** The other side says no. */
    static async decline(moveId: number, actorId: string): Promise<MoveView> {
        return WitnessPlayMoveService.close(moveId, actorId, 'declined');
    }

    /** The one who asked takes it back. */
    static async cancel(moveId: number, actorId: string): Promise<MoveView> {
        return WitnessPlayMoveService.close(moveId, actorId, 'cancelled');
    }

    private static async close(moveId: number, actorId: string, status: 'declined' | 'cancelled'): Promise<MoveView> {
        const db = await getDatabase();
        const move = await db.get<MoveRow>('SELECT * FROM witness_play_moves WHERE id = ?', moveId);
        if (!move || (move.from_user_id !== actorId && move.to_user_id !== actorId)) {
            throw new WitnessPlayMoveError('NOT_FOUND', 'No such move request.');
        }
        const allowed = status === 'declined' ? answererOf(move) === actorId : move.initiated_by === actorId;
        if (!allowed) {
            throw new WitnessPlayMoveError('NOT_ALLOWED', status === 'declined'
                ? 'You asked for this one; cancel it instead.'
                : 'Only the player who asked can cancel it.');
        }
        const res = await db.run(
            `UPDATE witness_play_moves SET status = ?, decided_at = datetime('now'), decided_by = ? WHERE id = ? AND status = 'pending'`,
            status, actorId, moveId,
        );
        if (res.changes !== 1) throw new WitnessPlayMoveError('NOT_PENDING', 'This request has already been answered.');
        const done = (await db.get<MoveRow>('SELECT * FROM witness_play_moves WHERE id = ?', moveId))!;
        const plays = await WitnessPlayMoveService.movePlays(done);
        if (status === 'declined') {
            WitnessPlayMoveService.recordActivity(done, plays, 'play_move_declined', actorId, 'Witness play move declined; the plays stay where they are');
            void trackBackground(WitnessPlayMoveService.notifyDecision(done, plays.length));
        }
        return WitnessPlayMoveService.view(done, actorId, false);
    }

    /**
     * Expire what is due: unanswered for `MOVE_EXPIRY_DAYS`, or a table one of
     * its plays counted on has closed (the board is settled). Run by the
     * per-minute sweep and before every read and answer.
     */
    static async expireDue(): Promise<number> {
        const db = await getDatabase();
        // An accept the process died in the middle of (a deploy restart) never finishes by itself.
        await db.run(
            `UPDATE witness_play_moves SET status = 'failed', reason = 'Interrupted while the plays were being moved.'
              WHERE status = 'accepting' AND decided_at < datetime('now', '-10 minutes')`,
        );
        const pending = await db.all<MoveRow[]>(`SELECT * FROM witness_play_moves WHERE status = 'pending'`);
        let n = 0;
        for (const move of pending) {
            let reason: string | null = null;
            if (Date.now() / 1000 - sqliteSeconds(move.created_at) > MOVE_EXPIRY_DAYS * 86400) {
                reason = `Nobody answered in ${MOVE_EXPIRY_DAYS} days.`;
            } else {
                const closed = await db.get(
                    `SELECT 1 FROM witness_play_move_items i
                       JOIN witness_evidence e ON e.id = i.evidence_id
                       LEFT JOIN games g ON g.id = e.game_id
                      WHERE i.move_id = ? AND e.outcome IN ('ingested', 'duplicate') AND e.game_id IS NOT NULL
                        AND (g.id IS NULL OR g.status <> 'ACTIVE')
                      LIMIT 1`,
                    move.id,
                );
                if (closed) reason = 'A table one of the plays counted on has closed.';
            }
            if (!reason) continue;
            const res = await db.run(
                `UPDATE witness_play_moves SET status = 'expired', reason = ?, decided_at = datetime('now') WHERE id = ? AND status = 'pending'`,
                reason, move.id,
            );
            if (res.changes !== 1) continue;
            n++;
            const done = (await db.get<MoveRow>('SELECT * FROM witness_play_moves WHERE id = ?', move.id))!;
            const plays = await WitnessPlayMoveService.movePlays(done);
            WitnessPlayMoveService.recordActivity(done, plays, 'play_move_expired', null, 'Witness play move expired; the plays stay where they are');
            void trackBackground(WitnessPlayMoveService.notifyDecision(done, plays.length));
        }
        return n;
    }

    /** The viewer's requests: waiting on them, waiting on the other side, and what was decided in the last week. */
    static async listForUser(userId: string): Promise<{ incoming: MoveView[]; outgoing: MoveView[]; recent: MoveView[] }> {
        await WitnessPlayMoveService.expireDue();
        const db = await getDatabase();
        const rows = await db.all<MoveRow[]>(
            `SELECT * FROM witness_play_moves
              WHERE (from_user_id = ? OR to_user_id = ?)
                AND (status = 'pending' OR decided_at >= datetime('now', '-7 days'))
              ORDER BY id DESC LIMIT 50`,
            userId, userId,
        );
        const incoming: MoveView[] = [];
        const outgoing: MoveView[] = [];
        const recent: MoveView[] = [];
        for (const m of rows) {
            if (m.status === 'pending') {
                const v = await WitnessPlayMoveService.view(m, userId, true);
                (v.answerByYou ? incoming : outgoing).push(v);
            } else if (m.status !== 'accepting') {
                recent.push(await WitnessPlayMoveService.view(m, userId, false));
            }
        }
        return { incoming, outgoing, recent };
    }

    /** How many requests wait on this player's answer (the count on Account Settings). */
    static async incomingCount(userId: string): Promise<number> {
        const db = await getDatabase();
        const row = await db.get<{ n: number }>(
            `SELECT COUNT(*) AS n FROM witness_play_moves
              WHERE status = 'pending' AND created_at >= datetime('now', ?)
                AND ((initiated_by = from_user_id AND to_user_id = ?) OR (initiated_by = to_user_id AND from_user_id = ?))`,
            `-${MOVE_EXPIRY_DAYS} days`, userId, userId,
        );
        return row?.n ?? 0;
    }

    private static async view(m: MoveRow, viewerId: string, withPreview: boolean): Promise<MoveView> {
        const db = await getDatabase();
        const { resolveUserLabels } = await import('./PlayerProfileResolver.js');
        const labels = await resolveUserLabels([m.from_user_id, m.to_user_id]);
        const device = await db.get<{ device_type: string | null }>(
            'SELECT device_type FROM witness_devices WHERE atgames_unique_id = ?', m.device_id,
        );
        // The plays as the request named them (one row per play), whoever holds them now.
        const items = await db.all<Array<{ play_key: string; evidence_id: number }>>(
            'SELECT play_key, MIN(evidence_id) AS evidence_id FROM witness_play_move_items WHERE move_id = ? GROUP BY play_key ORDER BY evidence_id DESC',
            m.id,
        );
        const plays: MovePlaySummary[] = [];
        const pendingPlays = withPreview && m.status === 'pending' ? await WitnessPlayMoveService.movePlays(m) : [];
        const byKey = new Map(pendingPlays.map(p => [p.key, p]));
        for (const it of items) {
            const r = await db.get<{ table_name: string; score: number; played_at: string; game_name: string | null }>(
                `SELECT e.table_name, e.score, e.played_at, g.name AS game_name
                   FROM witness_evidence e LEFT JOIN games g ON g.id = e.game_id WHERE e.id = ?`,
                it.evidence_id,
            );
            if (!r) continue;
            let preview: MovePreview | null = null;
            const play = byKey.get(it.play_key);
            if (play && play.rows.length) {
                try {
                    const p = await WitnessPlayMoveService.preview(play, m.to_user_id, m.device_id);
                    preview = { counts: p.counts, global: p.global, reason: p.reason };
                } catch (err) {
                    logWarn(`Witness play move #${m.id}: preview failed (${err instanceof Error ? err.message : String(err)})`);
                }
            }
            plays.push({ playId: it.evidence_id, tableName: r.game_name ?? r.table_name, score: r.score, playedAt: r.played_at, preview });
        }
        const expires = new Date((sqliteSeconds(m.created_at) + MOVE_EXPIRY_DAYS * 86400) * 1000).toISOString();
        return {
            id: m.id,
            deviceId: m.device_id,
            deviceKind: device?.device_type === 'desktop' ? 'pc' : 'cabinet',
            status: (m.status === 'accepting' ? 'pending' : m.status) as MoveStatus,
            createdAt: m.created_at,
            decidedAt: m.decided_at,
            expiresAt: expires,
            reason: m.reason,
            fromLabel: labels[m.from_user_id] ?? null,
            toLabel: labels[m.to_user_id] ?? null,
            byYou: m.initiated_by === viewerId,
            answerByYou: answererOf(m) === viewerId,
            toYou: m.to_user_id === viewerId,
            plays,
        };
    }

    /**
     * One activity row per room the plays left or reached (room-less when
     * none: a Global-only play). Ids only; labels resolve at read.
     */
    private static recordActivity(
        move: MoveRow, plays: Play[], eventType: string, actorId: string | null, summary: string,
        extraRooms: Array<string | null> = [],
    ): void {
        const rooms = new Set<string | null>([...plays.flatMap(p => p.rows.map(r => r.game_room_id)), ...extraRooms]);
        const real = [...rooms].filter((r): r is string => !!r);
        const targets: Array<string | null> = real.length ? real : [null];
        const first = plays[0]?.rows[0];
        for (const roomId of targets) {
            void ActivityLogService.record({
                roomId, category: 'score', eventType,
                severity: eventType === 'play_move_failed' ? 'problem' : 'info',
                userId: move.from_user_id, actorUserId: actorId, deviceId: move.device_id,
                tableName: plays.length === 1 ? first?.table_name ?? null : null,
                score: plays.length === 1 ? first?.score ?? null : null,
                source: 'vpx',
                summary,
                details: { moveId: move.id, from: move.from_user_id, to: move.to_user_id, initiatedBy: move.initiated_by, plays: plays.length, reason: move.reason },
            });
        }
    }

    private static settingsUrl(): string {
        return `${(process.env.PUBLIC_URL || 'https://arcaid.app').replace(/\/$/, '')}/account/settings#witness-devices`;
    }

    private static async notifyRequest(move: MoveRow, count: number): Promise<void> {
        try {
            const { resolveUserLabels } = await import('./PlayerProfileResolver.js');
            const labels = await resolveUserLabels([move.from_user_id, move.to_user_id]);
            const asker = move.initiated_by;
            const askerName = escapeMd(labels[asker] ?? 'A player on your device');
            const plays = plural(count, 'play', 'plays');
            const text = asker === move.from_user_id
                ? `**${askerName}** says ${plays} credited to ${askerName} on your shared Arcaid Witness device ${count === 1 ? 'was' : 'were'} yours.`
                : `**${askerName}** says ${plays} credited to you on your shared Arcaid Witness device ${count === 1 ? 'was' : 'were'} ${askerName}'s.`;
            const url = WitnessPlayMoveService.settingsUrl();
            const { NotificationService } = await import('./NotificationService.js');
            await NotificationService.notify({
                userId: answererOf(move), type: 'witnessPlayMove',
                message: `${text}\nAccept or decline in Account Settings: ${url}`,
                pushUrl: url,
            });
        } catch (err) {
            logWarn(`Witness play move #${move.id}: request notification not sent (${err instanceof Error ? err.message : String(err)})`);
        }
    }

    private static async notifyDecision(move: MoveRow, count: number): Promise<void> {
        try {
            const { resolveUserLabels } = await import('./PlayerProfileResolver.js');
            const labels = await resolveUserLabels([move.from_user_id, move.to_user_id]);
            const answerer = answererOf(move);
            const who = escapeMd(labels[answerer] ?? 'The other player');
            const plays = plural(count, 'play', 'plays');
            const text = move.status === 'accepted'
                ? `**${who}** agreed: ${plays} moved to ${escapeMd(labels[move.to_user_id] ?? 'the player who played them')}.`
                : move.status === 'declined'
                ? `**${who}** declined to move ${plays}; they stay where they are.`
                : `Your request to move ${plays} expired: ${move.reason ?? 'nobody answered'}`;
            const url = WitnessPlayMoveService.settingsUrl();
            const { NotificationService } = await import('./NotificationService.js');
            await NotificationService.notify({
                userId: move.initiated_by, type: 'witnessPlayMove',
                message: `${text}\n${url}`, pushUrl: url,
            });
        } catch (err) {
            logWarn(`Witness play move #${move.id}: decision notification not sent (${err instanceof Error ? err.message : String(err)})`);
        }
    }
}
