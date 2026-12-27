/**
 * W140 (ADR 0052) - the games a player played on "Nowhere", kept for that
 * player alone, who may post one later or delete it.
 *
 * **Why its own table and not `witness_evidence`:** the trail is read by other
 * people (everyone on a shared device, a tournament's runner). A private play
 * there would be one missing filter away from being shown. Nothing but this
 * service reads `witness_private_plays`, every read names the player, and
 * holding a play writes no activity row and no log line. The one read across
 * players is `heldCatalogueIds` (C23.6), which answers catalogue ids alone.
 *
 * **Posting is the ingest, not a copy of it.** `payload` is the whole
 * `VpxScoreInput` the device sent (minus its target), so a play posted later is
 * matched, gated, signed, badged, fanned out and announced like one sent on the
 * day, including by rules added after it was held. The one addition is
 * `input.post`: which boards the player chose.
 *
 * **A post that lands nowhere leaves no trace** (`VpxScoreIngestService.trail`
 * skips it) and the play stays private.
 *
 * Once a play is posted or deleted its content is wiped, but the row and its
 * `play_key` stay until the end of the retention period: a device re-sends up
 * to seven days of games, and without the key the play would come back.
 */
import { createHash } from 'crypto';
import { getDatabase } from '../database/database.js';
import { logWarn } from '../utils/logger.js';
import { IdentityLinkService } from './IdentityLinkService.js';
import type { PostBoard, VpxIngestResult, VpxScoreInput } from './VpxScoreIngestService.js';
import type { RecentPlay } from './WitnessEvidenceService.js';

/** How long a private play is kept. Longer than the seven days a device re-sends. */
export const PRIVATE_PLAY_DAYS = 30;
/** A post the process died in the middle of can be tried again after this. */
const POSTING_STALE_SEC = 600;

/** What the observation of a posted game needs and the ingest input does not carry. */
export interface PrivatePlayObservation {
    via: string | null;
    partial: boolean | null;
}

export type Payload = { input: Omit<VpxScoreInput, 'target' | 'post' | 'move'>; observation: PrivatePlayObservation };

interface PrivatePlayRow {
    id: number;
    device_id: string;
    table_name: string;
    score: number;
    played_at: string;
    payload: string;
    created_ts: number;
}

export interface PrivatePlayOptions {
    /** The boards it can be posted to now. */
    boards: PostBoard[];
    /** Open tournaments running this table that never take a private play (Limited attempts, Sanctioned). */
    locked: string[];
}

export class WitnessPrivatePlayError extends Error {
    readonly code: 'NOT_FOUND' | 'INVALID' | 'NOT_OPEN' | 'REFUSED' | 'BANNED' | 'JOIN_REQUIRED';
    constructor(code: WitnessPrivatePlayError['code'], message: string) {
        super(message);
        this.name = 'WitnessPrivatePlayError';
        this.code = code;
    }
}

const nowSec = () => Math.floor(Date.now() / 1000);
const oldestKept = () => nowSec() - PRIVATE_PLAY_DAYS * 86_400;

function sqliteUtc(epochSec: number): string {
    return new Date(epochSec * 1000).toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
}

/** One game of one player on one device. Never the table's name: a re-send may have resolved a better one. */
export function playKey(input: Payload['input']): string {
    return createHash('sha256').update(JSON.stringify([
        input.deviceId, input.canonicalUserId, Math.floor(input.startedTs), Math.floor(input.endedTs), Math.floor(input.score),
    ])).digest('hex');
}

export class WitnessPrivatePlayService {
    /**
     * Keep a game that started while its player was on Nowhere. A re-send of
     * one already held, posted or deleted changes nothing. Never throws and
     * never logs what was played.
     */
    static async hold(input: Payload['input'], observation: PrivatePlayObservation): Promise<void> {
        try {
            const score = Math.floor(Number(input.score));
            if (!input.deviceId || !input.tableName || !Number.isFinite(score) || score <= 0) return;
            if (!Number.isFinite(input.startedTs) || !Number.isFinite(input.endedTs) || input.endedTs <= 0) return;
            const db = await getDatabase();
            // D30 - one decided under a login linked since: its content is wiped, so only its old key knows it.
            for (const login of await IdentityLinkService.getLinkForCanonical(input.canonicalUserId)) {
                const key = playKey({ ...input, canonicalUserId: login.provider_user_id });
                if (await db.get('SELECT 1 FROM witness_private_plays WHERE play_key = ?', key)) return;
            }
            await db.run(
                `INSERT OR IGNORE INTO witness_private_plays
                    (canonical_user_id, device_id, play_key, table_name, score, played_at, payload, created_ts)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                input.canonicalUserId, input.deviceId, playKey(input), input.tableName, score,
                sqliteUtc(Math.floor(input.endedTs)), JSON.stringify({ input, observation } satisfies Payload), nowSec(),
            );
        } catch (err) {
            logWarn(`Witness: a private play was not kept (${err instanceof Error ? err.name : 'error'})`);
        }
    }

    /** The player's own private plays, newest first, shaped for "Where your plays went". */
    static async listForUser(userId: string, limit = 30): Promise<RecentPlay[]> {
        const db = await getDatabase();
        const rows = await db.all<PrivatePlayRow[]>(
            `SELECT id, device_id, table_name, score, played_at, payload, created_ts FROM witness_private_plays
              WHERE canonical_user_id = ? AND status <> 'done' AND created_ts > ?
              ORDER BY played_at DESC, id DESC LIMIT ?`,
            userId, oldestKept(), Math.min(100, Math.max(1, limit)),
        );
        return rows.map(r => {
            const quit = (JSON.parse(r.payload) as Payload).input.quit ?? null;
            return {
                key: `private:${r.id}`,
                playedAt: r.played_at, tableName: r.table_name, score: r.score, deviceId: r.device_id,
                quit: quit?.quit ?? null, quitBall: quit?.quitBall ?? null,
                // W123: the midnight rule is judged when the game is posted, on the board it lands on.
                midnight: null,
                signedBy: null, signedOtherGame: false,
                destinations: [{
                    status: 'nowhere', tournamentName: null, roundNo: null, roomName: null, roomSlug: null,
                    gameName: null, globalGameId: null, reason: null,
                }],
                // Not a trail row: a move request can never name it.
                playId: 0, moved: null,
                privatePlay: { id: r.id, keptUntil: sqliteUtc(r.created_ts + PRIVATE_PLAY_DAYS * 86_400) },
            };
        });
    }

    /**
     * Slot the private plays into the trail's list by when they were played.
     * The trail's own order (arrival) is kept.
     */
    static merge(trail: RecentPlay[], held: RecentPlay[], limit: number): RecentPlay[] {
        const out: RecentPlay[] = [];
        let h = 0;
        for (const play of trail) {
            while (h < held.length && held[h]!.playedAt >= play.playedAt) out.push(held[h++]!);
            out.push(play);
        }
        return [...out, ...held.slice(h)].slice(0, limit);
    }

    /**
     * C23.6 - the catalogue games the plays still held could be posted to, so a
     * delete keeps them. Ids only: never whose play, its score or how many.
     */
    static async heldCatalogueIds(): Promise<string[]> {
        const db = await getDatabase();
        const rows = await db.all<Array<{ table_name: string; payload: string }>>(
            `SELECT table_name, payload FROM witness_private_plays WHERE status <> 'done' AND created_ts > ?`, oldestKept(),
        );
        if (rows.length === 0) return [];
        const { VpxScoreIngestService } = await import('./VpxScoreIngestService.js');
        return VpxScoreIngestService.catalogueIdsNamedBy(rows.map(r => {
            try {
                return (JSON.parse(r.payload) as Payload).input;
            } catch {
                return { tableName: r.table_name };
            }
        }));
    }

    /**
     * The SQL condition "no play was held since `epochSec`": a caller that
     * read `heldCatalogueIds` at that second puts it in its DELETE, so a play
     * held in between stops it.
     */
    static noneHeldSinceSql(epochSec: number): string {
        return `NOT EXISTS (SELECT 1 FROM witness_private_plays WHERE status <> 'done' AND created_ts >= ${Math.floor(epochSec)})`;
    }

    private static async payloadOf(userId: string, id: number): Promise<Payload> {
        const db = await getDatabase();
        const row = await db.get<{ payload: string }>(
            `SELECT payload FROM witness_private_plays
              WHERE id = ? AND canonical_user_id = ? AND status <> 'done' AND created_ts > ?`,
            id, userId, oldestKept(),
        );
        if (!row) throw new WitnessPrivatePlayError('NOT_FOUND', 'That game is no longer here.');
        return JSON.parse(row.payload) as Payload;
    }

    /** Where this play can be posted right now. Writes nothing. */
    static async options(userId: string, id: number): Promise<PrivatePlayOptions> {
        const { input } = await WitnessPrivatePlayService.payloadOf(userId, id);
        const { VpxScoreIngestService } = await import('./VpxScoreIngestService.js');
        return VpxScoreIngestService.postOptions(input);
    }

    /**
     * Post a private play: to the chosen boards, or with none to the Global
     * Scoreboard alone. Final once it lands. The boards are checked again here,
     * so a table that closed while the player was choosing is refused.
     */
    static async post(userId: string, id: number, gameIds: readonly string[]): Promise<VpxIngestResult> {
        const { input, observation } = await WitnessPrivatePlayService.payloadOf(userId, id);
        const { VpxScoreIngestService } = await import('./VpxScoreIngestService.js');
        const { BanService } = await import('./BanService.js');
        if ((await BanService.isIdentityBanned(userId)).banned) {
            throw new WitnessPrivatePlayError('BANNED', 'This account is banned.');
        }

        const chosen = [...new Set(gameIds)];
        if (chosen.length > 0) {
            const { boards } = await VpxScoreIngestService.postOptions(input);
            const { RoomAccessService } = await import('./RoomAccessService.js');
            for (const gameId of chosen) {
                const board = boards.find(b => b.gameId === gameId);
                if (!board) {
                    throw new WitnessPrivatePlayError('NOT_OPEN', 'That tournament can no longer take this game. Choose again.');
                }
                if (board.roomId && (await BanService.isIdentityBanned(userId, board.roomId)).banned) {
                    throw new WitnessPrivatePlayError('BANNED', `You can't post scores in ${board.roomName ?? 'that room'}.`);
                }
                const access = await RoomAccessService.checkMayWrite(board.roomId, userId);
                if (!access.ok) throw new WitnessPrivatePlayError('JOIN_REQUIRED', access.message);
            }
        }

        // Claimed first: a second press, or a delete, cannot run beside it.
        const db = await getDatabase();
        const claimed = await db.run(
            `UPDATE witness_private_plays SET status = 'posting', decided_ts = ?
              WHERE id = ? AND canonical_user_id = ?
                AND (status = 'held' OR (status = 'posting' AND decided_ts < ?))`,
            nowSec(), id, userId, nowSec() - POSTING_STALE_SEC,
        );
        if (claimed.changes !== 1) throw new WitnessPrivatePlayError('NOT_FOUND', 'That game is already being posted or deleted.');

        let result: VpxIngestResult;
        try {
            result = await VpxScoreIngestService.ingest({
                ...input,
                post: { gameIds: chosen },
                // The boards are `post`'s. Global is written here only when it is
                // the choice: a chosen board that refuses must not turn into a
                // Global post the player did not ask for.
                target: { roomId: null, tournamentId: null, globalOnly: false, globalFallback: chosen.length === 0 },
            });
        } catch (err) {
            await WitnessPrivatePlayService.release(id);
            throw err;
        }

        const outcomes = result.landed ?? [result];
        const onABoard = outcomes.some(o => o.status === 'ingested' || o.status === 'duplicate');
        if (!onABoard && result.status !== 'global' && result.status !== 'global_duplicate') {
            await WitnessPrivatePlayService.release(id);
            const why = result.reasons?.[0] ?? result.reason;
            throw new WitnessPrivatePlayError('REFUSED', why ? `It was not posted: ${why}.` : 'It was not posted.');
        }
        // The score is up: nothing below may make it look as if it were not.
        await WitnessPrivatePlayService.finish(id);
        if (onABoard) {
            try {
                const { WitnessService } = await import('./WitnessService.js');
                await WitnessService.storeGameObservation({
                    deviceId: input.deviceId!, canonicalUserId: userId, tableName: input.tableName,
                    startedTs: input.startedTs, endedTs: input.endedTs, durationSec: input.durationSec ?? null,
                    reason: input.reason ?? null, restarts: input.restarts ?? null, ...observation,
                });
            } catch (err) {
                logWarn(`Witness: a posted play's observation was not stored (${err instanceof Error ? err.message : String(err)})`);
            }
        }
        return result;
    }

    /** Delete a private play for good. */
    static async remove(userId: string, id: number): Promise<void> {
        const db = await getDatabase();
        const claimed = await db.run(
            `UPDATE witness_private_plays SET status = 'posting', decided_ts = ?
              WHERE id = ? AND canonical_user_id = ? AND status = 'held'`,
            nowSec(), id, userId,
        );
        if (claimed.changes !== 1) throw new WitnessPrivatePlayError('NOT_FOUND', 'That game is no longer here.');
        await WitnessPrivatePlayService.finish(id);
    }

    private static async release(id: number): Promise<void> {
        const db = await getDatabase();
        await db.run(`UPDATE witness_private_plays SET status = 'held', decided_ts = NULL WHERE id = ? AND status = 'posting'`, id);
    }

    /** Wipe the content, keep the key (see the class comment). */
    private static async finish(id: number): Promise<void> {
        const db = await getDatabase();
        await db.run(
            `UPDATE witness_private_plays
                SET status = 'done', decided_ts = ?, table_name = '', score = 0, played_at = '', payload = '{}'
              WHERE id = ?`,
            nowSec(), id,
        );
    }

    /** Daily: drop everything older than the retention period. */
    static async prune(): Promise<number> {
        const db = await getDatabase();
        const res = await db.run('DELETE FROM witness_private_plays WHERE created_ts <= ?', oldestKept());
        return res.changes ?? 0;
    }
}
