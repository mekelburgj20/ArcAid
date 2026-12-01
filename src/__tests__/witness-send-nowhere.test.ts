import { describe, it, expect, beforeEach } from 'vitest';
import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import { setupTestDb, createTestRoom, seedCatalogueGames } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { signToken } from '../api/auth.js';
import { drainBackgroundTasks } from '../utils/backgroundTasks.js';
import { deviceRoutesTo, targetMode } from '../utils/witnessRouting.js';
import { SENDS_NOWHERE_TEXT, playStartOnServer } from '../services/WitnessNowhereService.js';

/**
 * W136 (ADR 0048) - "Send scores to: Nowhere". A play is not recorded when its
 * game STARTED while the player's Nowhere was on, whenever the report arrives;
 * a game already running at the switch still goes where it was going.
 */
const USER = '123456789012345678';
const OTHER = '222222222222222222';
const CABINET = 'fp-device-uuid-nowhere';
const DESKTOP = 'castcade-install-uuid-nowhere';
const MINUTE = 60;

const bearer = (id: string) => `Bearer ${signToken({ role: 'player', gameRoomIds: [], discordId: id, username: id })}`;
const nowSec = () => Math.floor(Date.now() / 1000);

let app: express.Express;
let token: string;
let roomId: string;

async function pair(device: string, type?: 'desktop'): Promise<string> {
    const { WitnessService } = await import('../services/WitnessService.js');
    const { code } = await WitnessService.createPairingCode(USER);
    return (await WitnessService.redeemPairingCode(code, device, null, type ?? 'atgames')).token;
}

async function join(room: string, user = USER) {
    const db = await getDatabase();
    await db.run(`INSERT OR IGNORE INTO room_members (user_id, room_id, source) VALUES (?, ?, 'submission')`, user, room);
}

async function game(room: string, maxAttempts: number | null = null) {
    const db = await getDatabase();
    const tournamentId = crypto.randomUUID();
    await db.run(
        `INSERT INTO tournaments (id, name, type, mode, cadence, is_active, game_room_id, format, max_attempts)
         VALUES (?, 'Weekly', 'WG', 'pinball', '{}', 1, ?, 'rotation', ?)`,
        tournamentId, room, maxAttempts,
    );
    const gameId = crypto.randomUUID();
    await db.run(
        `INSERT INTO games (id, tournament_id, name, status, game_room_id, start_date) VALUES (?, ?, 'Bad Cats', 'ACTIVE', ?, ?)`,
        gameId, tournamentId, room, new Date(Date.now() - 24 * 3_600_000).toISOString(),
    );
    return { tournamentId, gameId };
}

const point = (body: Record<string, unknown>, device = CABINET, user = USER) =>
    request(app).patch(`/api/me/witness/devices/${device}`).set('Authorization', bearer(user)).send(body);

/** Move the (one) period to explicit server times. */
async function period(startedTs: number, endedTs: number | null, device = CABINET) {
    const db = await getDatabase();
    const res = await db.run(
        'UPDATE witness_nowhere_periods SET started_ts = ?, ended_ts = ? WHERE device_id = ?', startedTs, endedTs, device,
    );
    expect(res.changes).toBe(1);
}

const score = (started: number, ended: number, extra: Record<string, unknown> = {}) =>
    request(app).get('/api/witness/score').query({
        device: CABINET, token, table: 'Bad Cats (Williams 1989)', rom: 'bcats_l5', slug: 'vpx-badcats',
        score: 8_366_650, started, ended, dur: ended - started, reason: 'game_over', ...extra,
    });

/** Every table a play could leave something in. */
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
        activity: await count(`SELECT COUNT(*) AS n FROM activity_log WHERE table_name IS NOT NULL OR score IS NOT NULL`),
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
    token = await pair(CABINET);
    await seedCatalogueGames('Bad Cats');
}, 30_000);

describe('the rule (pure)', () => {
    it('Nowhere reaches no board of any kind, whatever else the target says', () => {
        const target = { roomId: 'r', tournamentId: 't', nowhere: true };
        expect(deviceRoutesTo(target, { roomId: 'r', tournamentId: 't', isRound: false, isParticipant: true, isMember: true })).toBe(false);
        // A joined Throwdown, which even "Global Scoreboard only" lets through.
        expect(deviceRoutesTo({ roomId: null, tournamentId: null, nowhere: true },
            { roomId: null, tournamentId: 'td', isRound: true, isParticipant: true })).toBe(false);
        expect(targetMode(target)).toBe('nowhere');
    });

    it('a start moves onto the server clock with the offset; garbage is no time', () => {
        expect(playStartOnServer(1000, '144000')).toBe(145_000);
        expect(playStartOnServer(1000, undefined)).toBe(1000);
        expect(playStartOnServer(1000, 'soon')).toBe(1000);
        expect(playStartOnServer(Number.NaN, '5')).toBeNull();
        expect(playStartOnServer(0, '5')).toBeNull();
    });
});

describe('while it is on', () => {
    it('a game leaves nothing anywhere: no score, Global row, trail, attempt, session or activity row', async () => {
        await game(roomId);
        await game(roomId, 5);
        expect((await point({ nowhere: true })).status).toBe(200);
        await period(nowSec() - 60 * MINUTE, null);

        const launch = nowSec() - 10 * MINUTE;
        expect((await request(app).get('/api/witness/report').query({ device: CABINET, token, table: 'Bad Cats', launch })).body).toEqual({ ok: true });
        const attempt = await request(app).get('/api/witness/attempt').query({
            device: CABINET, token, table: 'Bad Cats (Williams 1989)', started: launch + 5, ended: launch + 15,
            key: `cab:${launch + 5}`, reason: 'short_game',
        });
        expect(attempt.body).toMatchObject({ ok: true, status: 'no_match', attempt: null, reason: SENDS_NOWHERE_TEXT });
        const res = await score(launch + 20, launch + 300, { restarts: 2 });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ ok: true, status: 'no_match', notCounted: SENDS_NOWHERE_TEXT });
        // A table the catalogue knows but no room runs would otherwise go to Global.
        await score(launch + 301, launch + 400, { table: 'Some Other Table', rom: '', slug: '' });
        expect((await request(app).get('/api/witness/report').query({
            device: CABINET, token, table: 'Bad Cats', launch, exit: launch + 500,
        })).body).toEqual({ ok: true });

        expect(await traces()).toEqual(NOTHING);
    });

    it('the same calls DO leave traces without it (the test above can fail)', async () => {
        await game(roomId, 5);
        const launch = nowSec() - 10 * MINUTE;
        await request(app).get('/api/witness/report').query({ device: CABINET, token, table: 'Bad Cats', launch });
        await score(launch + 20, launch + 300);
        const left = await traces();
        for (const [where, n] of Object.entries(left)) expect(n, where).toBeGreaterThan(0);
    });

    it('a bad token is still a bare 401', async () => {
        await point({ nowhere: true });
        expect((await score(nowSec() - 60, nowSec(), { token: 'wrong' })).status).toBe(401);
    });

    it('every place that says where scores go says Nowhere, and offers nothing to play for', async () => {
        await game(roomId, 5);
        await point({ roomId });
        const saved = await point({ nowhere: true });
        expect(saved.body.device).toMatchObject({ nowhere: true, targetRoomId: null, globalOnly: false });

        const routing = await request(app).get('/api/me/witness/routing').query({ roomId }).set('Authorization', bearer(USER));
        expect(routing.body).toEqual([expect.objectContaining({ sendsHere: 'no', why: 'nowhere', targetRoomName: null })]);
        const beat = await request(app).get('/api/witness/heartbeat').query({ device: CABINET, token });
        expect(beat.body.sendingTo).toBe('Nowhere (scores are off)');
        const tile = await request(app).get('/api/witness/tile').query({ device: CABINET, token });
        expect(tile.body.openCount).toBe('0');
        const press = await request(app).get('/api/witness/attempt-start').query({ device: CABINET, token });
        expect(press.body.status).toBe('nothing_to_start');
        const { ActivityLogService } = await import('../services/ActivityLogService.js');
        expect(await ActivityLogService.roomsForDevice(CABINET, USER)).toEqual([]);
        const { EventLobbyService } = await import('../services/EventLobbyService.js');
        expect(await EventLobbyService.eventIdsForDevice(CABINET, USER)).toEqual([]);
    });

    it('opening the tile does not check the player in to an event, and the lobby says the device sends elsewhere', async () => {
        const db = await getDatabase();
        const eventId = crypto.randomUUID();
        await db.run(
            `INSERT INTO tournaments (id, name, type, mode, cadence, is_active, game_room_id, format, checkin_opens_at)
             VALUES (?, 'Friday Night', 'EV', 'pinball', '{}', 1, ?, 'event', ?)`,
            eventId, roomId, new Date(Date.now() - 600_000).toISOString(),
        );
        await db.run(
            `INSERT INTO games (id, tournament_id, name, status, game_room_id, round_no, scheduled_start_at, scheduled_end_at)
             VALUES (?, ?, 'Bad Cats', 'SCHEDULED', ?, 1, ?, ?)`,
            crypto.randomUUID(), eventId, roomId,
            new Date(Date.now() + 600_000).toISOString(), new Date(Date.now() + 1_800_000).toISOString(),
        );
        await point({ nowhere: true });
        await request(app).get('/api/witness/checkin').query({ device: CABINET, token });
        const participants = () => db.all('SELECT user_id FROM tournament_participants WHERE tournament_id = ?', eventId);
        expect(await participants()).toEqual([]);

        // Checked in some other way, the lobby does not grade a device that records nothing.
        await db.run(
            `INSERT INTO tournament_participants (tournament_id, user_id, source, checked_in_at) VALUES (?, ?, 'admin', datetime('now'))`,
            eventId, USER,
        );
        const { EventLobbyService } = await import('../services/EventLobbyService.js');
        const { EventService } = await import('../services/EventService.js');
        const grade = async () => (await EventLobbyService.roster(
            (await EventService.getEvent(eventId))!, await EventService.getRounds(eventId),
        ))[0]!.status;
        expect(await grade()).toBe('not_routed');
        await point({});
        expect(await grade()).toBe('ready');
    });
});

describe('judged by when the game started, never by when the report arrives', () => {
    it('games played while it was on stay unrecorded when a cabinet sends them after it is off', async () => {
        const { gameId } = await game(roomId);
        await point({ nowhere: true });
        await point({});
        const from = nowSec() - 5 * 3600;
        await period(from, from + 3600);

        // The 7-day catch-up after a restart: before, at the switch on, inside, across the end, after.
        await score(from - 900, from - 600, { score: 1_000 });
        expect((await score(from, from + 300, { score: 2_000 })).body.status).toBe('no_match');
        expect((await score(from + 600, from + 900, { score: 3_000 })).body.status).toBe('no_match');
        expect((await score(from + 3500, from + 4000, { score: 4_000 })).body.status).toBe('no_match');
        await score(from + 3600, from + 4100, { score: 5_000 });

        const db = await getDatabase();
        expect((await db.all<Array<{ score: number }>>('SELECT score FROM score_history WHERE game_id = ? ORDER BY score', gameId))
            .map(r => r.score)).toEqual([1_000, 5_000]);
    });

    it('a game already running at the switch still lands, on the saved target rather than on every room', async () => {
        const otherRoom = await createTestRoom('other', 'Other Room');
        await join(otherRoom);
        const here = await game(roomId);
        const there = await game(otherRoom);
        await point({ roomId });
        await point({ nowhere: true });

        // Started five minutes before the switch, finished after it.
        const res = await score(nowSec() - 5 * MINUTE, nowSec() + 1);
        expect(res.body).toMatchObject({ status: 'ingested', game: 'Bad Cats' });
        const db = await getDatabase();
        expect((await db.all<Array<{ game_id: string }>>(`SELECT game_id FROM score_history WHERE source = 'vpx'`)).map(r => r.game_id))
            .toEqual([here.gameId]);
        expect(there.gameId).not.toBe(here.gameId);
    });

    it('Limited attempts: a bad game cannot be dropped by switching on, nor a good one kept by switching off', async () => {
        const { gameId } = await game(roomId, 5);
        const desk = await pair(DESKTOP, 'desktop');
        const db = await getDatabase();
        const start = (key: string, started: number) => request(app).get('/api/witness/attempt')
            .query({ device: DESKTOP, token: desk, table: 'Bad Cats', started, key });
        const send = (key: string, started: number, value: number) => request(app).get('/api/witness/score')
            .query({ device: DESKTOP, token: desk, table: 'Bad Cats', score: value, started, ended: nowSec(), attempt: key });

        // Going badly: Nowhere is switched on mid-game. It is still an attempt, and it counts.
        const bad = nowSec() - 30;
        expect((await start('bad', bad)).body).toMatchObject({ status: 'counted', attempt: 1 });
        await point({ nowhere: true }, DESKTOP);
        expect((await send('bad', bad, 1_000)).body.status).toBe('ingested');

        // Going well: started on Nowhere, switched off before the end. It never counts.
        await period(nowSec() - 20, null, DESKTOP);
        const good = nowSec() - 10;
        expect((await start('good', good)).body).toMatchObject({ status: 'no_match', reason: SENDS_NOWHERE_TEXT });
        await point({}, DESKTOP);
        expect((await send('good', good, 9_000_000)).body.status).toBe('no_match');

        expect(await db.all('SELECT attempt_key, status, score FROM attempts WHERE game_id = ?', gameId))
            .toEqual([{ attempt_key: 'bad', status: 'scored', score: 1_000 }]);
        expect(await db.all('SELECT score FROM score_history WHERE game_id = ?', gameId)).toEqual([{ score: 1_000 }]);
    });

    it('a cabinet with a wrong clock is judged on the server clock', async () => {
        await game(roomId);
        await point({ nowhere: true });
        await period(nowSec() - 3600, null);
        // 40 hours behind: the raw start reads as long before the switch.
        const offset = 144_000;
        const started = nowSec() - 600 - offset;
        expect((await score(started, started + 300, { clock_offset: String(offset) })).body.notCounted).toBe(SENDS_NOWHERE_TEXT);
        expect((await traces()).trail).toBe(0);
    });

    it('a table session follows its launch: both reports are kept, or neither is', async () => {
        const db = await getDatabase();
        const report = (launch: number, exit?: number) => request(app).get('/api/witness/report')
            .query({ device: CABINET, token, table: 'Bad Cats', launch, ...(exit ? { exit } : {}) });
        await point({ nowhere: true });
        const at = nowSec() - 3600;
        await period(at, at + 1200);
        await report(at - 60);
        await report(at - 60, at + 600);        // opened before, closed inside
        await report(at + 900);
        await report(at + 900, at + 1500);      // opened inside, closed after
        expect(await db.all('SELECT launch_ts, exit_ts FROM witness_observations')).toEqual([{ launch_ts: at - 60, exit_ts: at + 600 }]);

        // The kept session sent no score because none was meant to arrive: not a problem row.
        const { ActivityLogService } = await import('../services/ActivityLogService.js');
        expect((await ActivityLogService.sweepDevices()).noScore).toBe(0);
    });
});

describe('the switch', () => {
    it('is audited and shown to the runners of the rooms it stops feeding, once each way', async () => {
        await point({ roomId });
        await point({ nowhere: true });
        await point({ nowhere: true });
        await point({ roomId });
        await drainBackgroundTasks();
        const db = await getDatabase();
        expect(await db.all(
            `SELECT event_type, game_room_id, severity FROM activity_log WHERE event_type LIKE 'device_scores_%' ORDER BY id`,
        )).toEqual([
            { event_type: 'device_scores_off', game_room_id: roomId, severity: 'info' },
            { event_type: 'device_scores_on', game_room_id: roomId, severity: 'info' },
        ]);
        const labels = (await db.all<Array<{ details: string }>>(
            `SELECT details FROM audit_log WHERE action = 'witness_target_change' ORDER BY id`,
        )).map(r => { const d = JSON.parse(r.details); return [d.from.label, d.to.label]; });
        expect(labels).toEqual([
            ['All my rooms', `room ${roomId}`],
            [`room ${roomId}`, 'Nowhere'],
            ['Nowhere', `room ${roomId}`],
        ]);
        expect(await db.all('SELECT ended_ts IS NULL AS open FROM witness_nowhere_periods')).toEqual([{ open: 0 }]);
    });

    it('a refused choice leaves it on', async () => {
        const stranger = await createTestRoom('closed', 'Not Mine');
        await point({ nowhere: true });
        expect((await point({ roomId: stranger })).status).toBe(400);
        const { WitnessService } = await import('../services/WitnessService.js');
        expect((await WitnessService.getDeviceTarget(CABINET, USER)).nowhere).toBe(true);
    });

    it('survives unpairing and pairing again, like any other target', async () => {
        await point({ nowhere: true });
        const { WitnessService } = await import('../services/WitnessService.js');
        await WitnessService.revokeDevice(USER, CABINET);
        await pair(CABINET);
        expect((await WitnessService.listDevices(USER))[0]).toMatchObject({ nowhere: true });
        expect((await WitnessService.getDeviceTarget(CABINET)).nowhere).toBe(true);
    });
});

describe('a shared device', () => {
    async function household() {
        await request(app).get('/api/witness/heartbeat').query({ device: CABINET, token, clock_offset: '0' });
        const { WitnessDevicePlayersService } = await import('../services/WitnessDevicePlayersService.js');
        const { code } = await WitnessDevicePlayersService.createInvite(USER, CABINET);
        await WitnessDevicePlayersService.acceptInvite(OTHER, code);
        await join(roomId, OTHER);
        const db = await getDatabase();
        await db.run(`UPDATE witness_device_players SET added_at = datetime('now', '-1 day') WHERE device_id = ?`, CABINET);
    }

    it('is each player\'s own choice', async () => {
        await game(roomId);
        await household();
        await point({ nowhere: true }, CABINET, OTHER);
        await period(nowSec() - 3600, null);
        const { WitnessService } = await import('../services/WitnessService.js');
        expect((await WitnessService.getDeviceTarget(CABINET, OTHER)).nowhere).toBe(true);
        expect((await WitnessService.getDeviceTarget(CABINET, USER)).nowhere).toBe(false);
        // Nobody chose who is playing, so the owner's game is recorded as before.
        expect((await score(nowSec() - 300, nowSec(), { clock_offset: '0' })).body.status).toBe('ingested');
    });

    it('a play cannot be moved to a player on Nowhere: it would be gone for both', async () => {
        const { gameId } = await game(roomId);
        await household();
        await score(nowSec() - 300, nowSec(), { clock_offset: '0' });
        const db = await getDatabase();
        const id = (await db.get<{ id: number }>('SELECT MAX(id) AS id FROM witness_evidence'))!.id;
        const ask = () => request(app).post(`/api/me/witness/devices/${CABINET}/moves`)
            .set('Authorization', bearer(USER)).send({ plays: [id], toUserId: OTHER });

        await point({ nowhere: true }, CABINET, OTHER);
        const refused = await ask();
        expect(refused.status).toBe(409);
        expect(refused.body.error).toMatch(/send scores nowhere/);

        // Asked while it was off, answered while it is on: still refused, still the giver's.
        await point({}, CABINET, OTHER);
        const asked = await ask();
        expect(asked.status).toBe(200);
        await point({ nowhere: true }, CABINET, OTHER);
        const accept = await request(app).post(`/api/me/witness/moves/${asked.body.move.id}/accept`).set('Authorization', bearer(OTHER));
        expect(accept.status).toBe(409);
        expect(await db.all('SELECT submitted_by_user_id FROM score_history WHERE game_id = ?', gameId))
            .toEqual([{ submitted_by_user_id: USER }]);
        expect((await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM global_scores WHERE deleted_at IS NULL'))!.n).toBe(1);
    });
});
