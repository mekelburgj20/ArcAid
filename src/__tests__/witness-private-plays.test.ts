import { describe, it, expect, beforeEach } from 'vitest';
import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import { setupTestDb, createTestRoom, seedCatalogueGames } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { signToken } from '../api/auth.js';
import { drainBackgroundTasks } from '../utils/backgroundTasks.js';
import { PRIVATE_PLAY_DAYS, WitnessPrivatePlayService } from '../services/WitnessPrivatePlayService.js';

/**
 * W140 (ADR 0052) - a game played on "Nowhere" is kept for its player alone,
 * who can post it later (Global, or a tournament whose table is still open) or
 * delete it. What must never happen: someone else sees it, a post that failed
 * leaves a trace of it, it reaches a Limited-attempts or Sanctioned board or a
 * closed one, or a device's re-send brings it back.
 */
const USER = '123456789012345678';
const OTHER = '222222222222222222';
const CABINET = 'fp-device-uuid-private';
const HOUR = 3600;

const bearer = (id: string) => `Bearer ${signToken({ role: 'player', gameRoomIds: [], discordId: id, username: id })}`;
const nowSec = () => Math.floor(Date.now() / 1000);
const iso = (sec: number) => new Date(sec * 1000).toISOString();

let app: express.Express;
let token: string;
let roomId: string;

async function join(room: string, user = USER) {
    const db = await getDatabase();
    await db.run(`INSERT OR IGNORE INTO room_members (user_id, room_id, source) VALUES (?, ?, 'submission')`, user, room);
}

async function game(opts: { room?: string; name?: string; maxAttempts?: number; sanctioned?: boolean; upSince?: number; tournament?: string } = {}) {
    const db = await getDatabase();
    const tournamentId = crypto.randomUUID();
    await db.run(
        `INSERT INTO tournaments (id, name, type, mode, cadence, is_active, game_room_id, format, max_attempts, integrity_mode)
         VALUES (?, ?, 'WG', 'pinball', '{}', 1, ?, 'rotation', ?, ?)`,
        tournamentId, opts.tournament ?? 'Weekly', opts.room ?? roomId, opts.maxAttempts ?? null, opts.sanctioned ? 'sanctioned' : 'open',
    );
    const gameId = crypto.randomUUID();
    await db.run(
        `INSERT INTO games (id, tournament_id, name, status, game_room_id, start_date) VALUES (?, ?, ?, 'ACTIVE', ?, ?)`,
        gameId, tournamentId, opts.name ?? 'Bad Cats', opts.room ?? roomId, iso(opts.upSince ?? nowSec() - 24 * HOUR),
    );
    return { tournamentId, gameId };
}

/** The player has been on Nowhere for two hours. */
async function nowhere(user = USER) {
    await request(app).patch(`/api/me/witness/devices/${CABINET}`).set('Authorization', bearer(user)).send({ nowhere: true });
    const db = await getDatabase();
    await db.run('UPDATE witness_nowhere_periods SET started_ts = ? WHERE canonical_user_id = ?', nowSec() - 2 * HOUR, user);
}

const report = (extra: Record<string, unknown> = {}) => {
    const ended = (extra.ended as number | undefined) ?? nowSec() - 60;
    return request(app).get('/api/witness/score').query({
        device: CABINET, token, table: 'Bad Cats (Williams 1989)', rom: 'bcats_l5', slug: 'vpx-badcats',
        score: 8_366_650, started: ended - 300, ended, dur: 300, reason: 'game_over', ...extra,
    });
};

type Play = { key: string; tableName: string; score: number; privatePlay?: { id: number; keptUntil: string }; destinations: Array<{ status: string }> };
const plays = async (user = USER): Promise<Play[]> =>
    (await request(app).get('/api/me/witness/plays').set('Authorization', bearer(user))).body;

/** Play one game on Nowhere and return its private id. */
async function held(extra: Record<string, unknown> = {}): Promise<number> {
    await report(extra);
    const mine = (await plays()).filter(p => p.privatePlay);
    expect(mine).toHaveLength(1);
    return mine[0]!.privatePlay!.id;
}

const options = (id: number, user = USER) =>
    request(app).get(`/api/me/witness/private-plays/${id}/options`).set('Authorization', bearer(user));
const post = (id: number, body: unknown, user = USER) =>
    request(app).post(`/api/me/witness/private-plays/${id}/post`).set('Authorization', bearer(user)).send(body as object);
const remove = (id: number, user = USER) =>
    request(app).delete(`/api/me/witness/private-plays/${id}`).set('Authorization', bearer(user));

async function traces() {
    await drainBackgroundTasks();
    const db = await getDatabase();
    const count = async (sql: string) => (await db.get<{ n: number }>(sql))!.n;
    return {
        history: await count('SELECT COUNT(*) AS n FROM score_history'),
        submissions: await count('SELECT COUNT(*) AS n FROM submissions'),
        global: await count('SELECT COUNT(*) AS n FROM global_scores'),
        trail: await count('SELECT COUNT(*) AS n FROM witness_evidence'),
        attempts: await count('SELECT COUNT(*) AS n FROM attempts'),
        observations: await count('SELECT COUNT(*) AS n FROM witness_observations'),
        activity: await count('SELECT COUNT(*) AS n FROM activity_log WHERE table_name IS NOT NULL OR score IS NOT NULL'),
    };
}
const NOTHING = { history: 0, submissions: 0, global: 0, trail: 0, attempts: 0, observations: 0, activity: 0 };

beforeEach(async () => {
    await setupTestDb();
    app = express();
    app.use(express.json());
    const { default: globalRouter } = await import('../api/routes/global.js');
    app.use('/api', globalRouter);
    roomId = await createTestRoom();
    await join(roomId);
    const { WitnessService } = await import('../services/WitnessService.js');
    const { code } = await WitnessService.createPairingCode(USER);
    token = (await WitnessService.redeemPairingCode(code, CABINET, null, 'atgames')).token;
    await seedCatalogueGames('Bad Cats');
}, 30_000);

describe('a game played on Nowhere is private', () => {
    it('is listed for its player as sent nowhere, once however often it is re-sent, and leaves nothing anywhere else', async () => {
        await game();
        await nowhere();
        const ended = nowSec() - 60;
        expect((await report({ ended })).body.status).toBe('no_match');
        // The seven-day re-send, with a better table name this time.
        await report({ ended, table: 'Bad Cats' });

        const list = await plays();
        expect(list).toHaveLength(1);
        expect(list[0]).toMatchObject({
            tableName: 'Bad Cats (Williams 1989)', score: 8_366_650,
            privatePlay: { id: expect.any(Number), keptUntil: expect.any(String) },
            destinations: [{ status: 'nowhere' }],
        });
        expect(await traces()).toEqual(NOTHING);
    });

    it('a broken report is not kept', async () => {
        await nowhere();
        await report({ score: 0 });
        await report({ score: 'lots' });
        await report({ table: '' });
        expect(await plays()).toEqual([]);
    });

    it('sits among the other plays by when it was played', async () => {
        await game();
        const db = await getDatabase();
        await report({ ended: nowSec() - 3 * HOUR, score: 111 });
        await nowhere();
        await report({ ended: nowSec() - HOUR, score: 222 });
        await request(app).patch(`/api/me/witness/devices/${CABINET}`).set('Authorization', bearer(USER)).send({});
        await db.run('UPDATE witness_nowhere_periods SET ended_ts = ?', nowSec() - 1800);
        await report({ ended: nowSec() - 60, score: 333 });
        expect((await plays()).map(p => [p.score, !!p.privatePlay])).toEqual([[333, false], [222, true], [111, false]]);
    });

    it('nobody else on a shared device sees it, and nobody else can read, post or delete it', async () => {
        await request(app).get('/api/witness/heartbeat').query({ device: CABINET, token, clock_offset: '0' });
        const { WitnessDevicePlayersService } = await import('../services/WitnessDevicePlayersService.js');
        const { code } = await WitnessDevicePlayersService.createInvite(USER, CABINET);
        await WitnessDevicePlayersService.acceptInvite(OTHER, code);
        await nowhere();
        await report({ clock_offset: '0' });
        const id = (await plays())[0]!.privatePlay!.id;

        expect(await plays(OTHER)).toEqual([]);
        for (const viewer of [USER, OTHER]) {
            const device = await request(app).get(`/api/me/witness/devices/${CABINET}/plays`).set('Authorization', bearer(viewer));
            expect(device.body.sittings).toEqual([]);
        }
        expect((await options(id, OTHER)).status).toBe(404);
        expect((await post(id, { global: true }, OTHER)).status).toBe(404);
        expect((await remove(id, OTHER)).status).toBe(404);
        expect((await plays())[0]!.privatePlay!.id).toBe(id);
        expect((await traces()).trail).toBe(0);
    });
});

describe('posting one', () => {
    it('to a tournament lands exactly like a live play, with its evidence, and only once', async () => {
        const { gameId } = await game();
        await nowhere();
        const ended = nowSec() - 60;
        const id = await held({ ended, balls: '1000000,7366650', quit: '1', quit_ball: '2' });
        expect((await options(id)).body).toEqual({
            boards: [expect.objectContaining({ gameId, gameName: 'Bad Cats', tournamentName: 'Weekly', roomId })],
            locked: [],
        });

        const [first, second] = await Promise.all([post(id, { gameIds: [gameId] }), post(id, { gameIds: [gameId] })]);
        expect([first.status, second.status].sort()).toEqual([200, 404]);

        const db = await getDatabase();
        expect(await db.all('SELECT score, game_id, source, submitted_by_user_id FROM score_history'))
            .toEqual([{ score: 8_366_650, game_id: gameId, source: 'vpx', submitted_by_user_id: USER }]);
        expect(await db.all('SELECT score FROM submissions WHERE game_id = ?', gameId)).toEqual([{ score: 8_366_650 }]);
        // Global through the board's own fan-out: one row, not two.
        expect(await db.all('SELECT score FROM global_scores')).toEqual([{ score: 8_366_650 }]);
        expect(await db.all('SELECT kind, launch_ts, exit_ts FROM witness_observations'))
            .toEqual([{ kind: 'game', launch_ts: ended - 300, exit_ts: ended }]);

        const list = await plays();
        expect(list).toHaveLength(1);
        expect(list[0]).toMatchObject({ quit: true, quitBall: 2, destinations: [{ status: 'counted' }] });
        expect(list[0]!.privatePlay).toBeUndefined();
        expect((await db.get<{ ball_points: string }>('SELECT ball_points FROM witness_evidence'))!.ball_points).toContain('7366650');

        // Nothing of the play is left in the private store, and a re-send does not bring it back.
        expect(await db.get('SELECT status, table_name, score, payload FROM witness_private_plays'))
            .toEqual({ status: 'done', table_name: '', score: 0, payload: '{}' });
        await report({ ended });
        expect((await plays()).filter(p => p.privatePlay)).toEqual([]);
    });

    it('to the Global Scoreboard alone, even while a tournament could take it', async () => {
        await game();
        await nowhere();
        const id = await held();
        expect((await post(id, { global: true })).body).toEqual({ success: true, notPosted: [] });
        expect(await traces()).toMatchObject({ history: 0, submissions: 0, global: 1, trail: 1, attempts: 0 });
        const [play] = await plays();
        expect(play).toMatchObject({ destinations: [{ status: 'global' }] });
    });

    it('to the tournaments chosen and no others', async () => {
        const a = await game({ tournament: 'A' });
        await game({ tournament: 'B' });
        const c = await game({ tournament: 'C' });
        await nowhere();
        const id = await held();
        expect((await options(id)).body.boards).toHaveLength(3);
        expect((await post(id, { gameIds: [a.gameId, c.gameId] })).status).toBe(200);
        const db = await getDatabase();
        const landed = (await db.all<Array<{ game_id: string }>>('SELECT game_id FROM score_history')).map(r => r.game_id);
        expect(landed.sort()).toEqual([a.gameId, c.gameId].sort());
    });

    it('never to a Limited-attempts or Sanctioned tournament, offered or forced', async () => {
        const limited = await game({ maxAttempts: 3, tournament: 'Five Shots' });
        const sanctioned = await game({ sanctioned: true, tournament: 'Pro League' });
        await nowhere();
        const id = await held();
        expect((await options(id)).body).toEqual({ boards: [], locked: expect.arrayContaining(['Five Shots', 'Pro League']) });
        for (const g of [limited, sanctioned]) {
            expect((await post(id, { gameIds: [g.gameId] })).body).toMatchObject({ code: 'NOT_OPEN' });
        }
        // The ingest itself refuses too, whatever called it.
        const { VpxScoreIngestService } = await import('../services/VpxScoreIngestService.js');
        const ended = nowSec() - 60;
        const direct = await VpxScoreIngestService.ingest({
            canonicalUserId: USER, deviceId: CABINET, deviceType: 'atgames', tableName: 'Bad Cats', score: 5,
            startedTs: ended - 300, endedTs: ended, post: { gameIds: [limited.gameId, sanctioned.gameId] },
            target: { roomId: null, tournamentId: null, globalFallback: false },
        });
        expect(direct.status).toBe('no_match');
        expect(await traces()).toEqual(NOTHING);
        expect((await plays())[0]!.privatePlay!.id).toBe(id);

        // Global is still there.
        expect((await post(id, { global: true })).status).toBe(200);
        expect(await traces()).toMatchObject({ history: 0, attempts: 0, global: 1 });
    });

    it('not to a table that has closed, even while the player was choosing; Global still works', async () => {
        const { gameId } = await game();
        await nowhere();
        const id = await held();
        expect((await options(id)).body.boards).toHaveLength(1);
        const db = await getDatabase();
        await db.run(`UPDATE games SET status = 'COMPLETED' WHERE id = ?`, gameId);
        expect((await post(id, { gameIds: [gameId] })).body).toMatchObject({ code: 'NOT_OPEN' });
        expect((await options(id)).body).toEqual({ boards: [], locked: [] });
        expect(await traces()).toEqual(NOTHING);
        expect((await post(id, { global: true })).status).toBe(200);
    });

    it('not to a table that went up after the game was played', async () => {
        await game({ upSince: nowSec() - 30 });
        await nowhere();
        const id = await held({ ended: nowSec() - 600 });
        expect((await options(id)).body.boards).toEqual([]);
    });

    it('an event: only the round that is still open, not an earlier one while the event goes on', async () => {
        const db = await getDatabase();
        const eventId = crypto.randomUUID();
        await db.run(
            `INSERT INTO tournaments (id, name, type, mode, cadence, is_active, game_room_id, format, checkin_required, end_grace_sec)
             VALUES (?, 'Friday Night', 'EV', 'pinball', '{}', 1, ?, 'event', 0, 60)`,
            eventId, roomId,
        );
        const roundId = crypto.randomUUID();
        await db.run(
            `INSERT INTO games (id, tournament_id, name, status, game_room_id, round_no, scheduled_start_at, scheduled_end_at)
             VALUES (?, ?, 'Bad Cats', 'ACTIVE', ?, 1, ?, ?)`,
            roundId, eventId, roomId, iso(nowSec() - 1800), iso(nowSec() + 600),
        );
        await nowhere();
        const id = await held();
        expect((await options(id)).body.boards).toEqual([expect.objectContaining({ gameId: roundId, roundNo: 1, tournamentName: 'Friday Night' })]);

        // The round's time is up (grace included) before the clock has closed it ...
        await db.run('UPDATE games SET scheduled_end_at = ? WHERE id = ?', iso(nowSec() - 70), roundId);
        expect((await options(id)).body.boards).toEqual([]);
        expect((await post(id, { gameIds: [roundId] })).body.code).toBe('NOT_OPEN');
        // ... and after.
        await db.run(`UPDATE games SET status = 'COMPLETED', scheduled_end_at = ? WHERE id = ?`, iso(nowSec() + 600), roundId);
        expect((await options(id)).body.boards).toEqual([]);
        expect(await traces()).toEqual(NOTHING);
    });

    it("a midnight game posted later meets each tournament's midnight box, judged on the device's own times", async () => {
        // W123.2 (ADR 0050): the box keeps it off that board; one without the box takes it, marked.
        await seedCatalogueGames('Congo');
        const boxed = await game({ name: 'Congo', tournament: 'Boxed' });
        const open = await game({ name: 'Congo', tournament: 'Open' });
        const db = await getDatabase();
        await db.run('UPDATE tournaments SET refuse_midnight = 1 WHERE id = ?', boxed.tournamentId);
        await nowhere();
        // A 20-minute game whose middle is local midnight on the device.
        const ended = nowSec() - 120;
        const started = ended - 1200;
        let offset = -Math.round(((started + 600) % 86400) / 60);
        if (offset < -720) offset += 1440;
        const midnight = { table: 'Congo', rom: 'congo_21', slug: '', started, ended, utc_offset: offset };

        // Only the boxed board chosen: refused, no trace, still private, and never turned into a Global post.
        const id = await held(midnight);
        const refused = await post(id, { gameIds: [boxed.gameId] });
        expect(refused.status).toBe(409);
        expect(refused.body.code).toBe('REFUSED');
        expect(await traces()).toEqual(NOTHING);
        expect((await plays())[0]!.privatePlay!.id).toBe(id);

        // Both chosen: the open board takes it, marked; the boxed one is named as not taking it.
        const res = await post(id, { gameIds: [boxed.gameId, open.gameId] });
        expect(res.status).toBe(200);
        expect(res.body.notPosted).toEqual([{ gameId: boxed.gameId, reason: expect.any(String) }]);
        expect((await db.all<Array<{ game_id: string }>>('SELECT game_id FROM score_history')).map(r => r.game_id)).toEqual([open.gameId]);
        expect(await db.all('SELECT outcome, game_id, midnight_result, utc_offset, device_started_ts FROM witness_evidence'))
            .toEqual([{ outcome: 'ingested', game_id: open.gameId, midnight_result: 'clock', utc_offset: offset, device_started_ts: started }]);
    });
    it('a post that cannot land says why, leaves no trace, and keeps the game private', async () => {
        await nowhere();
        const id = await held({ table: 'Some Homebrew (Original 2026)', rom: '', slug: '' });
        const res = await post(id, { global: true });
        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({ code: 'REFUSED', error: expect.stringMatching(/not in the Arcaid catalogue/) });
        expect(await traces()).toEqual(NOTHING);
        expect((await plays())[0]!.privatePlay!.id).toBe(id);
    });

    it('needs an explicit choice: nothing, both, or a malformed one is refused', async () => {
        const { gameId } = await game();
        await nowhere();
        const id = await held();
        for (const body of [{}, { gameIds: [] }, { global: false }, { global: true, gameIds: [gameId] }, { gameIds: [5] }, { gameIds: gameId }]) {
            expect((await post(id, body)).status, JSON.stringify(body)).toBe(400);
        }
        expect(await traces()).toEqual(NOTHING);
    });

    it('a banned player cannot post; in a members-only room, only to rooms they are still in', async () => {
        const closed = await createTestRoom('closed', 'Closed Room');
        await join(closed);
        const { gameId } = await game({ room: closed });
        await nowhere();
        const id = await held();
        const db = await getDatabase();
        await db.run('DELETE FROM room_members WHERE room_id = ? AND user_id = ?', closed, USER);
        expect((await options(id)).body.boards).toEqual([]);
        expect((await post(id, { gameIds: [gameId] })).body.code).toBe('NOT_OPEN');

        const { BanService } = await import('../services/BanService.js');
        const real = BanService.isIdentityBanned;
        try {
            BanService.isIdentityBanned = (async () => ({ banned: true })) as typeof real;
            expect((await post(id, { global: true })).status).toBe(403);
        } finally {
            BanService.isIdentityBanned = real;
        }
        expect(await traces()).toEqual(NOTHING);
    });
});

describe('deleting and expiry', () => {
    it('Delete wipes the game, and a re-send does not bring it back', async () => {
        await nowhere();
        const ended = nowSec() - 60;
        const id = await held({ ended });
        expect((await remove(id)).status).toBe(200);
        expect((await remove(id)).status).toBe(404);
        expect((await post(id, { global: true })).status).toBe(404);
        await report({ ended });
        expect(await plays()).toEqual([]);
        const db = await getDatabase();
        expect(await db.get('SELECT table_name, score, played_at, payload FROM witness_private_plays'))
            .toEqual({ table_name: '', score: 0, played_at: '', payload: '{}' });
        expect(await traces()).toEqual(NOTHING);
    });

    it('is gone after the retention period, for reading at once and from the database with the daily prune', async () => {
        await nowhere();
        const id = await held();
        const db = await getDatabase();
        await db.run('UPDATE witness_private_plays SET created_ts = ?', nowSec() - PRIVATE_PLAY_DAYS * 86_400 - 1);
        expect(await plays()).toEqual([]);
        expect((await post(id, { global: true })).status).toBe(404);
        expect(await WitnessPrivatePlayService.prune()).toBe(1);
        expect(await db.all('SELECT id FROM witness_private_plays')).toEqual([]);
    });

    it('deleting the account deletes them', async () => {
        await nowhere();
        await held();
        const { AccountDeletionService } = await import('../services/AccountDeletionService.js');
        const db = await getDatabase();
        await AccountDeletionService.anonymizeUser(USER, { actor: 'self' });
        expect(await db.all('SELECT id FROM witness_private_plays')).toEqual([]);
    });
});
