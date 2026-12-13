import { describe, it, expect, beforeEach } from 'vitest';
import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import { setupTestDb, createTestRoom, seedCatalogueGames } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { signToken } from '../api/auth.js';
import { AttemptService, ATTEMPT_REFUSAL_TEXT } from '../services/AttemptService.js';
import { drainBackgroundTasks } from '../utils/backgroundTasks.js';

/**
 * Host corrections on a Limited-attempts table.
 *
 *   W135.1  a desktop game over the limit keeps its score, so a host who voids
 *           a false start can reinstate the real game.
 *   W135.2  a score with no start on record uses no attempt (owner 2026-12-13).
 *   W135.3  a reinstated score's Global row is given the room; never a second row.
 *   W69     a void can be taken back.
 */
const USER = '123456789012345678';
const DESKTOP = 'castcade-install-uuid-fix';
const CABINET = 'fp-device-uuid-fix';

const playerToken = signToken({ role: 'player', gameRoomIds: [], discordId: USER, username: USER });
const adminToken = signToken({ role: 'super_admin', gameRoomIds: [], discordId: 'super-1', username: 'admin' });
const nowSec = () => Math.floor(Date.now() / 1000);

type Row = {
    id: number; status: string; attempt_no: number; score: number | null; ended_ts: number | null;
    score_history_id: number | null; voided_from_status: string | null; voided_at: string | null; voided_by: string | null;
};

let app: express.Express;
let roomId: string;
let tournamentId: string;
let gameId: string;
const tokens: Record<string, string> = {};

async function pair(device: string, type?: 'desktop') {
    const codeRes = await request(app).post('/api/me/witness/pairing-code').set('Authorization', `Bearer ${playerToken}`).send({});
    const res = await request(app).get('/api/witness/pair')
        .query({ code: codeRes.body.code, device, username: 'Owner', ...(type ? { type } : {}) });
    tokens[device] = res.body.token;
}

/** The one limited table, with `limit` attempts per player. */
async function table(limit: number | null, practiceGames: number | null = null) {
    const db = await getDatabase();
    tournamentId = crypto.randomUUID();
    await db.run(
        `INSERT INTO tournaments (id, name, type, mode, cadence, is_active, game_room_id, format, max_attempts, practice_games)
         VALUES (?, 'Five Shots', 'WG', 'pinball', '{}', 1, ?, 'rotation', ?, ?)`,
        tournamentId, roomId, limit, practiceGames,
    );
    gameId = crypto.randomUUID();
    await db.run(
        `INSERT INTO games (id, tournament_id, name, status, game_room_id, start_date) VALUES (?, ?, 'Bad Cats', 'ACTIVE', ?, ?)`,
        gameId, tournamentId, roomId, new Date(Date.now() - 3 * 3_600_000).toISOString(),
    );
}

const names = { table: 'Bad Cats (Williams 1989)', rom: 'bcats_l5', slug: 'vpx-badcats' };
const startCall = (key: string, started = nowSec()) =>
    request(app).get('/api/witness/attempt').query({ device: DESKTOP, token: tokens[DESKTOP], ...names, started, key });
/** A desktop score; `key` null = the companion never saw the start. */
const scoreCall = (key: string | null, score: number, ended = nowSec()) =>
    request(app).get('/api/witness/score').query({
        device: DESKTOP, token: tokens[DESKTOP], ...names, score, started: ended - 300, ended, dur: 300, reason: 'game_over',
        ...(key ? { attempt: key } : {}),
    });
/** A cabinet game report, started `minAgo` minutes ago, four minutes long. */
const cabinetScore = (minAgo: number, score: number) => {
    const started = nowSec() - minAgo * 60;
    return request(app).get('/api/witness/score').query({
        device: CABINET, token: tokens[CABINET], ...names, score, started, ended: started + 240, dur: 240, reason: 'game_over',
    });
};

const rows = async () => (await getDatabase()).all<Row[]>('SELECT * FROM attempts WHERE game_id = ? ORDER BY id', gameId);
const byKey = async (key: string) =>
    (await (await getDatabase()).get<Row>('SELECT * FROM attempts WHERE game_id = ? AND attempt_key = ?', gameId, key))!;
const byScore = async (score: number) => (await rows()).find(r => r.score === score)!;
const boardScores = async () =>
    (await (await getDatabase()).all<Array<{ score: number }>>('SELECT score FROM score_history WHERE game_id = ? ORDER BY id', gameId)).map(r => r.score);
const used = async () => (await AttemptService.usedByPlayer(USER, [gameId]))[gameId] ?? 0;

const act = (id: number, action: 'void' | 'restore' | 'reinstate', body: object = {}, token = adminToken) =>
    request(app).post(`/api/rooms/${roomId}/admin/tournaments/${tournamentId}/attempts/${id}/${action}`)
        .set('Authorization', `Bearer ${token}`).send(body);
const listed = async (id: number) =>
    (await request(app).get(`/api/rooms/${roomId}/admin/tournaments/${tournamentId}/attempts`).set('Authorization', `Bearer ${adminToken}`))
        .body.attempts.find((a: { id: number }) => a.id === id);

type GlobalRow = {
    id: string; origin_type: string; origin_game_room_id: string | null; origin_game_id: string | null;
    submitted_from_room_id: string | null; submitted_during_tournament_id: string | null;
    exclude_from_global: number; deleted_at: string | null; global_game_id: string;
};
const globalRows = async (score: number) =>
    (await getDatabase()).all<GlobalRow[]>('SELECT * FROM global_scores WHERE score = ?', score);

beforeEach(async () => {
    await setupTestDb();
    app = express();
    app.use(express.json());
    const { default: globalRouter } = await import('../api/routes/global.js');
    app.use('/api', globalRouter);
    const { default: integrityRouter } = await import('../api/routes/integrity.js');
    app.use('/api', integrityRouter);
    roomId = await createTestRoom();
    const db = await getDatabase();
    await db.run(`INSERT INTO room_members (user_id, room_id, source) VALUES (?, ?, 'submission')`, USER, roomId);
    await seedCatalogueGames('Bad Cats');
    await pair(DESKTOP, 'desktop');
    await pair(CABINET);
}, 30_000);

describe('W135.1: a desktop game over the limit can be reinstated', () => {
    it('limit reached, an over-limit start, its score, the false attempt voided, and the game lands on the board', async () => {
        await table(1);
        expect((await startCall('false-start')).body).toMatchObject({ status: 'counted', attempt: 1, of: 1 });
        expect((await startCall('real')).body).toMatchObject({ status: 'over_limit', attempt: 2 });
        expect((await byKey('real')).score).toBeNull();

        const ended = nowSec();
        const refused = await scoreCall('real', 2_743_391_000, ended);
        expect(refused.body).toMatchObject({ status: 'not_sanctioned', reasons: [ATTEMPT_REFUSAL_TEXT.over_limit], fallback: 'global' });
        expect(await byKey('real')).toMatchObject({ status: 'over_limit', score: 2_743_391_000, ended_ts: ended });
        expect(await boardScores()).toEqual([]);

        const real = await byKey('real');
        expect((await act(real.id, 'reinstate')).body.code).toBe('NO_ROOM');
        expect((await act((await byKey('false-start')).id, 'void')).status).toBe(200);
        expect(await listed(real.id)).toMatchObject({ reinstatable: true, reinstateBlockedReason: null });

        const res = await act(real.id, 'reinstate');
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ success: true, attemptNo: 1, of: 1 });
        expect(await boardScores()).toEqual([2_743_391_000]);
        expect(await byKey('real')).toMatchObject({ status: 'scored', attempt_no: 1, score_history_id: res.body.scoreHistoryId });
    });

    it('the score is written once: a second score on the same key does not replace it', async () => {
        await table(1);
        await startCall('a');
        await startCall('b');
        const ended = nowSec();
        await scoreCall('b', 500, ended - 60);
        await scoreCall('b', 900, ended);
        expect(await byKey('b')).toMatchObject({ score: 500, ended_ts: ended - 60 });
    });

    it('a cabinet start filed first (no score yet) keeps the score of the report that follows', async () => {
        await table(1);
        await cabinetScore(30, 100);
        const started = nowSec() - 600;
        const start = {
            tournamentId, gameId, gameRoomId: roomId, canonicalUserId: USER, deviceId: CABINET,
            key: `cab:${started}`, limit: 1, startedTs: started,
        };
        await AttemptService.recordStart({ ...start, cabinet: true });
        expect(await byKey(`cab:${started}`)).toMatchObject({ status: 'over_limit', score: null });
        const bound = await AttemptService.recordStartAndBind({ ...start, score: 777, endedTs: started + 240 });
        expect(bound).toMatchObject({ ok: false, reason: 'over_limit' });
        expect(await byKey(`cab:${started}`)).toMatchObject({ status: 'over_limit', score: 777, ended_ts: started + 240 });
    });
});

describe('W135.2: a score with no start on record uses no attempt', () => {
    it('goes to Global, stays in the host\'s list, and takes no attempt number from the games that count', async () => {
        await table(2);
        const old = await scoreCall(null, 111);
        expect(old.body).toMatchObject({ status: 'not_sanctioned', reasons: [ATTEMPT_REFUSAL_TEXT.unreported], fallback: 'global' });
        expect(await globalRows(111)).toHaveLength(1);
        expect(await boardScores()).toEqual([]);
        expect(await used()).toBe(0);
        expect((await AttemptService.publicUsedByGame(tournamentId))[gameId]).toBeUndefined();
        expect(await listed((await byScore(111)).id)).toMatchObject({ status: 'unreported', attemptNo: 1, used: 0, voidable: true, reinstatable: false });

        // The whole allowance is still there, numbered from 1.
        expect((await startCall('k1')).body).toMatchObject({ status: 'counted', attempt: 1, of: 2, remaining: 1 });
        await scoreCall(null, 222, nowSec() - 30);
        expect(await byScore(222)).toMatchObject({ status: 'unreported', attempt_no: 2 });
        expect((await startCall('k2')).body).toMatchObject({ status: 'counted', attempt: 2, of: 2, remaining: 0 });
        // Past the limit it inflates nothing either ("6 of 5").
        expect((await startCall('k3')).body).toMatchObject({ status: 'over_limit', attempt: 3 });
        await scoreCall(null, 333, nowSec() - 60);
        expect(await used()).toBe(2);
        expect((await startCall('k4')).body).toMatchObject({ status: 'over_limit', attempt: 4 });
    });

    it('does not fill the room for a reinstate', async () => {
        await table(1);
        await startCall('a');
        await startCall('b');
        await scoreCall('b', 900);
        await scoreCall(null, 111, nowSec() - 60);
        await act((await byKey('a')).id, 'void');
        expect((await act((await byKey('b')).id, 'reinstate')).body).toMatchObject({ success: true, attemptNo: 1 });
    });

    it('a start call that arrives after its score says so and still uses nothing', async () => {
        await table(2);
        await scoreCall('late-key', 111);
        const res = await startCall('late-key');
        expect(res.body).toMatchObject({ ok: true, status: 'no_match', game: 'Bad Cats', attempt: null, reason: ATTEMPT_REFUSAL_TEXT.unreported });
        expect(await used()).toBe(0);
        expect(await byKey('late-key')).toMatchObject({ status: 'unreported', score: 111 });
    });

    it('keeps the words a companion may recognise', () => {
        expect(ATTEMPT_REFUSAL_TEXT.unreported).toMatch(/^no game start was reported for this score/);
    });
});

describe('W135.3: a reinstated score\'s Global row gets the room', () => {
    /** One attempt, spent and voided; the player's real game was refused over the limit. */
    async function overLimitPlay(score: number) {
        await table(1);
        await cabinetScore(40, 100);
        await cabinetScore(20, score);
        await act((await byScore(100)).id, 'void');
        return byScore(score);
    }

    it('the one row carries the origin a room fan-out writes, so Global filtered to the room lists it', async () => {
        const row = await overLimitPlay(5_000);
        const [before] = await globalRows(5_000);
        expect(before).toMatchObject({ origin_type: 'global', origin_game_room_id: null });
        const { GlobalLeaderboardService } = await import('../services/GlobalLeaderboardService.js');
        const inRoom = async () => (await GlobalLeaderboardService.getForGame(before!.global_game_id, roomId)).map(r => r.score);
        // Read first, so a stale cached board would show.
        expect(await inRoom()).not.toContain(5_000);

        expect((await act(row.id, 'reinstate')).status).toBe(200);
        const after = await globalRows(5_000);
        expect(after).toHaveLength(1);
        expect(after[0]).toMatchObject({
            id: before!.id, origin_type: 'game_room', origin_game_room_id: roomId, origin_game_id: gameId,
            submitted_from_room_id: roomId, submitted_during_tournament_id: tournamentId, exclude_from_global: 0,
        });
        expect(await inRoom()).toContain(5_000);
        // It is the board score's copy now: deleting that score takes it along.
        await act(row.id, 'void', { deleteScore: true });
        expect((await globalRows(5_000))[0]!.deleted_at).not.toBeNull();
    });

    it('a replay\'s refusal names no Global row, and the copy is still found', async () => {
        const row = await overLimitPlay(5_000);
        const db = await getDatabase();
        await db.run(
            `INSERT INTO witness_evidence (device_id, canonical_user_id, outcome, game_id, tournament_id, table_name, score, played_at)
             SELECT device_id, canonical_user_id, outcome, game_id, tournament_id, table_name, score, played_at
               FROM witness_evidence WHERE score = 5000`);
        expect((await act(row.id, 'reinstate')).status).toBe(200);
        expect((await globalRows(5_000))[0]).toMatchObject({ origin_game_room_id: roomId });
    });

    it('a room that keeps its scores off Global leaves the row as it is', async () => {
        const row = await overLimitPlay(5_000);
        const db = await getDatabase();
        await db.run(`INSERT OR REPLACE INTO game_room_settings (game_room_id, key, value) VALUES (?, 'GLOBAL_SCOREBOARD_ENABLED', 'false')`, roomId);
        expect((await act(row.id, 'reinstate')).status).toBe(200);
        expect(await globalRows(5_000)).toMatchObject([{ origin_type: 'global', origin_game_room_id: null }]);
    });

    it('a private row stays private', async () => {
        const { PreferencesService } = await import('../services/PreferencesService.js');
        await PreferencesService.setShareToGlobal(USER, false);
        const row = await overLimitPlay(5_000);
        expect((await act(row.id, 'reinstate')).status).toBe(200);
        expect(await globalRows(5_000)).toMatchObject([{ origin_game_room_id: roomId, exclude_from_global: 1 }]);
    });

    it('a failure there does not undo the reinstate', async () => {
        const row = await overLimitPlay(5_000);
        const db = await getDatabase();
        await db.exec(`CREATE TRIGGER no_origin BEFORE UPDATE OF origin_type ON global_scores BEGIN SELECT RAISE(ABORT, 'no'); END`);
        expect((await act(row.id, 'reinstate')).status).toBe(200);
        expect(await boardScores()).toContain(5_000);
        expect(await globalRows(5_000)).toMatchObject([{ origin_type: 'global' }]);
    });
});

describe('W69: a void can be taken back', () => {
    it('a scored attempt: same number, its score never left the board; audited, and one activity row each time', async () => {
        await table(3);
        await cabinetScore(40, 100);
        await cabinetScore(30, 200);
        const first = await byScore(100);
        expect(first.attempt_no).toBe(1);
        await act(first.id, 'void');
        expect(await byScore(100)).toMatchObject({ status: 'void', voided_from_status: 'scored' });
        expect(await used()).toBe(1);
        expect(await listed(first.id)).toMatchObject({ restorable: true, voidable: false });
        expect(await listed((await byScore(200)).id)).toMatchObject({ restorable: false });

        const res = await act(first.id, 'restore');
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ success: true, status: 'scored', attemptNo: 1, of: 3, scoreMissing: false });
        expect(await byScore(100)).toMatchObject({
            status: 'scored', attempt_no: 1, voided_from_status: null, voided_at: null, voided_by: null,
        });
        expect(await used()).toBe(2);
        expect(await boardScores()).toEqual([100, 200]);

        // Void and restore again: both are recorded again.
        await act(first.id, 'void');
        await act(first.id, 'restore');
        await drainBackgroundTasks();
        const db = await getDatabase();
        const activity = await db.all<Array<{ event_type: string; game_room_id: string }>>(
            `SELECT event_type, game_room_id FROM activity_log WHERE event_type IN ('attempt_voided', 'attempt_restored') ORDER BY id`);
        expect(activity.map(a => a.event_type).sort()).toEqual(['attempt_restored', 'attempt_restored', 'attempt_voided', 'attempt_voided']);
        expect(new Set(activity.map(a => a.game_room_id))).toEqual(new Set([roomId]));
        const audit = await db.get<{ details: string; actor: string }>(`SELECT details, actor FROM audit_log WHERE action = 'attempt.restore' ORDER BY id DESC LIMIT 1`);
        expect(JSON.parse(audit!.details)).toMatchObject({ roomId, attemptId: first.id, status: 'scored', attemptNo: 1 });
        expect(audit!.actor).toBe('super-1');
    });

    it('is refused at the limit, with the reason, and changes nothing', async () => {
        await table(1);
        await cabinetScore(40, 100);
        const first = await byScore(100);
        await act(first.id, 'void');
        await cabinetScore(30, 200);
        const res = await act(first.id, 'restore');
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('NO_ROOM');
        expect(res.body.error).toMatch(/^No room: 1 of 1 attempts are already used on this table/);
        expect(await byScore(100)).toMatchObject({ status: 'void', voided_from_status: 'scored' });
        expect(await used()).toBe(1);
    });

    it('two restores at once cannot both take the last attempt', async () => {
        await table(1);
        await cabinetScore(40, 100);
        await act((await byScore(100)).id, 'void');
        await cabinetScore(30, 200);
        await act((await byScore(200)).id, 'void');
        const [a, b] = [(await byScore(100)).id, (await byScore(200)).id];
        const both = await Promise.all([act(a, 'restore'), act(b, 'restore')]);
        expect(both.map(r => r.status).sort()).toEqual([200, 409]);
        expect(await used()).toBe(1);
    });

    it('takes the next number when its own was given to a later game', async () => {
        await table(3);
        await startCall('a');
        await startCall('b');
        await act((await byKey('b')).id, 'void');
        await startCall('c');
        expect((await byKey('c')).attempt_no).toBe(2);
        expect((await act((await byKey('b')).id, 'restore')).body).toMatchObject({ status: 'counted', attemptNo: 3 });
    });

    it('an over-limit game goes back over the limit, needs no room, and can then be reinstated', async () => {
        await table(1);
        await cabinetScore(40, 100);
        await cabinetScore(30, 200);
        const over = await byScore(200);
        await act(over.id, 'void');
        expect((await act(over.id, 'restore')).body).toMatchObject({ status: 'over_limit', attemptNo: 2 });
        await act((await byScore(100)).id, 'void', { deleteScore: true });
        expect((await act(over.id, 'reinstate')).status).toBe(200);
        expect(await boardScores()).toEqual([200]);
    });

    it('an unreported score needs no room and still uses no attempt', async () => {
        await table(1);
        await startCall('a');
        await scoreCall(null, 111);
        const row = await byScore(111);
        await act(row.id, 'void');
        expect((await act(row.id, 'restore')).body).toMatchObject({ status: 'unreported' });
        expect(await used()).toBe(1);
    });

    it('a score deleted with the void is not brought back, and the answer says so', async () => {
        await table(2);
        await cabinetScore(40, 100);
        const row = await byScore(100);
        await act(row.id, 'void', { deleteScore: true });
        expect((await act(row.id, 'restore')).body).toMatchObject({ status: 'scored', attemptNo: 1, scoreMissing: true });
        expect(await boardScores()).toEqual([]);
        expect(await used()).toBe(1);
    });

    it('a practice game respects the practice allowance', async () => {
        await table(3, 1);
        const db = await getDatabase();
        const insert = async (key: string, status: string) => Number((await db.run(
            `INSERT INTO attempts (tournament_id, game_id, game_room_id, canonical_user_id, device_id, attempt_key, attempt_no, status, started_ts, voided_from_status)
             VALUES (?, ?, ?, ?, 'd', ?, 1, ?, 1, ?)`,
            tournamentId, gameId, roomId, USER, key, status, status === 'void' ? 'practice' : null)).lastID);
        const voided = await insert('p1', 'void');
        expect((await act(voided, 'restore')).body).toMatchObject({ status: 'practice', attemptNo: 1, of: 1 });
        await act(voided, 'void');
        await insert('p2', 'practice');
        const refused = await act(voided, 'restore');
        expect(refused.status).toBe(409);
        expect(refused.body.code).toBe('NO_ROOM');
        expect(refused.body.error).toMatch(/practice games/);
    });

    it('a void from before the stored status: the void\'s audit row, else what the row shows', async () => {
        await table(9);
        await cabinetScore(40, 100);
        const db = await getDatabase();
        const insert = async (key: string, over: { score?: number; late?: number; shId?: number } = {}) => Number((await db.run(
            `INSERT INTO attempts (tournament_id, game_id, game_room_id, canonical_user_id, device_id, attempt_key, attempt_no,
                status, started_ts, late, ended_ts, score, score_history_id, voided_by, voided_at)
             VALUES (?, ?, ?, ?, 'old', ?, 5, 'void', 1, ?, ?, ?, ?, 'admin', datetime('now'))`,
            tournamentId, gameId, roomId, USER, key, over.late ?? 0, over.score ? 2 : null, over.score ?? null, over.shId ?? null)).lastID);
        const live = (await byScore(100)).score_history_id!;
        const audited = await insert('audited');
        await db.run(
            `INSERT INTO audit_log (actor, action, target_type, target_id, details) VALUES ('admin', 'attempt.void', 'tournament', ?, ?)`,
            tournamentId, JSON.stringify({ attemptId: audited, previousStatus: 'practice' }));
        const cases: Array<[number, string]> = [
            [audited, 'practice'],
            [await insert('live', { score: 7, shId: live }), 'scored'],
            [await insert('refused', { score: 8 }), 'over_limit'],
            [await insert('no-start', { score: 9, late: 1 }), 'unreported'],
            [await insert('bare'), 'counted'],
        ];
        for (const [id, status] of cases) expect((await act(id, 'restore')).body).toMatchObject({ success: true, status });
    });

    it('guards: only a voided row, only this tournament, only an admin of the room', async () => {
        await table(2);
        await cabinetScore(40, 100);
        const row = await byScore(100);
        expect((await act(row.id, 'restore')).body).toMatchObject({ code: 'NOT_RESTORABLE' });
        await act(row.id, 'void');
        expect((await act(row.id, 'restore', {}, playerToken)).status).toBe(403);
        expect((await act(99_999, 'restore')).status).toBe(404);
        const mine = tournamentId;
        await table(2);
        expect((await act(row.id, 'restore')).status).toBe(404);
        tournamentId = mine;
        expect((await act(row.id, 'restore')).status).toBe(200);
    });
});
