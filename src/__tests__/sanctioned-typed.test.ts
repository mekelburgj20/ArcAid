import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import express from 'express';
import request from 'supertest';
import { setupTestDb, createTestRoom } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { drainBackgroundTasks } from '../utils/backgroundTasks.js';
import { signToken } from '../api/auth.js';
import {
    checkSanctionedTypedSubmission, SANCTIONED_TYPED_REFUSED_MESSAGE,
} from '../services/EventSubmissionGate.js';
import { ThrowdownService } from '../services/ThrowdownService.js';
import { SubmissionDraftService } from '../services/SubmissionDraftService.js';
import { SCORE_PHOTOS_ROOT } from '../utils/scorePhotoCleanup.js';
import type { SubmitTargets } from '../services/SubmitTargetsService.js';

/**
 * W146 (owner ruling 2026-12-14; ADR 0027 decision 4 amended) - a Sanctioned
 * tournament refuses typed scores. Its board holds only what a machine reported
 * (Arcaid Witness / Castcade, an AtGames pull).
 *
 * Pinned here, path by path: every typed path refuses a Sanctioned card with
 * 409 `SANCTIONED_TYPED_REFUSED` and writes nothing (no board row, no Global
 * copy, as the Limited-attempts refusal); the same paths still take an Open-play
 * card and a free-play table; the room's activity log gets a `problem` row; the
 * Witness ingest on the same Sanctioned table still lands; `/share`'s list and
 * the score sheet's resolver say why before a score is typed.
 */

const USER = '123456789012345678';
const DESKTOP = '7f0c1a9e-3b2d-4c5e-9f6a-1b2c3d4e5f60';
const MINUTE = 60_000;
const SHA = 'a'.repeat(64);
const TABLE = 'Tales from the Crypt (Data East 1993)';
const FREE = 'Fish Tales';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);

const playerToken = (discordId = USER) =>
    signToken({ role: 'player', gameRoomIds: [], discordId, username: 'Player' });

let app: express.Express;
let roomId: string;
let tableGg: string;
let freeGg: string;

async function createTestApp() {
    await setupTestDb();
    const a = express();
    a.use(express.json());
    const { default: globalRouter } = await import('../api/routes/global.js');
    const { default: roomsRouter } = await import('../api/routes/rooms.js');
    a.use('/api', globalRouter);
    a.use('/api/rooms', roomsRouter);
    return a;
}

async function addTable(name: string, mode: 'open' | 'sanctioned') {
    const db = await getDatabase();
    const tournamentId = crypto.randomUUID();
    await db.run(
        `INSERT INTO tournaments (id, name, type, mode, cadence, is_active, game_room_id, format, integrity_mode)
         VALUES (?, ?, 'WG', 'pinball', '{}', 1, ?, 'rotation', ?)`,
        tournamentId, `${mode} weekly`, roomId, mode,
    );
    const gameId = crypto.randomUUID();
    await db.run(
        `INSERT INTO games (id, tournament_id, name, status, game_room_id, start_date) VALUES (?, ?, ?, 'ACTIVE', ?, ?)`,
        gameId, tournamentId, name, roomId, new Date(Date.now() - 60 * MINUTE).toISOString(),
    );
    return { tournamentId, gameId };
}

async function seedCatalogue(name: string, vpsId: string | null) {
    const id = crypto.randomUUID();
    await (await getDatabase()).run(
        `INSERT INTO global_games (id, name, type, manufacturer, year, platforms, status, vps_id)
         VALUES (?, ?, 'pinball', 'Data East', 1993, '["real","vpx"]', 'approved', ?)`,
        id, name, vpsId,
    );
    return id;
}

async function counts() {
    const db = await getDatabase();
    const n = async (t: string) => ((await db.get(`SELECT COUNT(*) AS n FROM ${t}`)) as { n: number }).n;
    return {
        history: await n('score_history'), submissions: await n('submissions'),
        community: await n('community_scores'), global: await n('global_scores'),
    };
}
const NOTHING = { history: 0, submissions: 0, community: 0, global: 0 };

const REFUSED = { error: SANCTIONED_TYPED_REFUSED_MESSAGE, code: 'SANCTIONED_TYPED_REFUSED' };

const submitScore = (name: string, gameId?: string) => {
    const r = request(app).post(`/api/rooms/${roomId}/submit-score/${encodeURIComponent(name)}`)
        .set('Authorization', `Bearer ${playerToken()}`)
        .field('score', '5000').field('engine', 'real').field('device', 'real_cabinet');
    return gameId ? r.field('gameId', gameId) : r;
};
const communityScore = (name: string) =>
    request(app).post(`/api/rooms/${roomId}/community-scores/${encodeURIComponent(name)}`)
        .set('Authorization', `Bearer ${playerToken()}`)
        .send({ score: 5000, engine: 'real', device: 'real_cabinet' });
const freeplayScore = (globalGameId: string) =>
    request(app).post(`/api/rooms/${roomId}/freeplay-score`)
        .set('Authorization', `Bearer ${playerToken()}`)
        .field('globalGameId', globalGameId).field('score', '5000').field('engine', 'real').field('device', 'real_cabinet')
        .attach('photo', PNG, { filename: 's.png', contentType: 'image/png' });

beforeEach(async () => {
    app = await createTestApp();
    roomId = await createTestRoom('sanctioned-typed', 'Sanctioned Room');
    await (await getDatabase()).run(
        `INSERT OR IGNORE INTO room_members (user_id, room_id, source) VALUES (?, ?, 'submission')`, USER, roomId);
    tableGg = await seedCatalogue(TABLE, 'fXaQ33KC');
    freeGg = await seedCatalogue(FREE, null);
});
afterEach(async () => {
    await drainBackgroundTasks();
    fs.rmSync(path.join(SCORE_PHOTOS_ROOT, roomId), { recursive: true, force: true });
});

describe('checkSanctionedTypedSubmission', () => {
    it('refuses a Sanctioned tournament; passes Open play, no tournament and an unknown id', async () => {
        const sanctioned = await addTable(TABLE, 'sanctioned');
        const open = await addTable(FREE, 'open');
        expect(await checkSanctionedTypedSubmission(sanctioned.tournamentId)).toEqual({
            ok: false, code: 'SANCTIONED_TYPED_REFUSED', message: SANCTIONED_TYPED_REFUSED_MESSAGE,
        });
        expect(await checkSanctionedTypedSubmission(open.tournamentId)).toEqual({ ok: true });
        expect(await checkSanctionedTypedSubmission(null)).toEqual({ ok: true });
        expect(await checkSanctionedTypedSubmission('no-such-tournament')).toEqual({ ok: true });
    });

    it('reads the mode through the parser: anything but "sanctioned" is Open play', async () => {
        const t = await addTable(TABLE, 'open');
        await (await getDatabase()).run(`UPDATE tournaments SET integrity_mode = 'Strict' WHERE id = ?`, t.tournamentId);
        expect(await checkSanctionedTypedSubmission(t.tournamentId)).toEqual({ ok: true });
    });
});

describe('the web submit routes', () => {
    it('POST submit-score refuses a Sanctioned card, writes nothing, and logs a problem row', async () => {
        const { gameId, tournamentId } = await addTable(TABLE, 'sanctioned');
        const res = await submitScore(TABLE, gameId);
        expect(res.status).toBe(409);
        expect(res.body).toEqual(REFUSED);
        await drainBackgroundTasks();
        expect(await counts()).toEqual(NOTHING);
        const row = await (await getDatabase()).get<{ severity: string; tournament_id: string; details: string }>(
            `SELECT severity, tournament_id, details FROM activity_log WHERE event_type = 'score_refused'`);
        expect(row).toMatchObject({ severity: 'problem', tournament_id: tournamentId });
        expect(JSON.parse(row!.details)).toMatchObject({ gate: 'sanctioned', code: 'SANCTIONED_TYPED_REFUSED' });
    });

    it('POST submit-score by name alone (no card id) is refused the same', async () => {
        await addTable(TABLE, 'sanctioned');
        const res = await submitScore(TABLE);
        expect(res.status).toBe(409);
        expect(res.body).toEqual(REFUSED);
    });

    it('POST community-scores refuses a Sanctioned card', async () => {
        await addTable(TABLE, 'sanctioned');
        const res = await communityScore(TABLE);
        expect(res.status).toBe(409);
        expect(res.body).toEqual(REFUSED);
        expect(await counts()).toEqual(NOTHING);
    });

    it('POST freeplay-score (the Global game page\'s room form) refuses a table a Sanctioned card has open', async () => {
        await addTable(TABLE, 'sanctioned');
        const res = await freeplayScore(tableGg);
        expect(res.status).toBe(409);
        expect(res.body).toEqual(REFUSED);
        expect(await counts()).toEqual(NOTHING);
    });

    it('all three still take an Open-play card', async () => {
        const { gameId } = await addTable(TABLE, 'open');
        expect((await submitScore(TABLE, gameId)).status).toBe(201);
        expect((await communityScore(TABLE)).status).toBe(201);
        expect((await freeplayScore(tableGg)).status).toBe(201);
    });

    it('free play on a table no tournament has open is untouched', async () => {
        await addTable(TABLE, 'sanctioned');
        expect((await freeplayScore(freeGg)).status).toBe(201);
    });
});

describe('the OAuth draft commit', () => {
    it('refuses a draft aimed at a Sanctioned card and writes nothing; an Open-play draft lands', async () => {
        const sanctioned = await addTable(TABLE, 'sanctioned');
        await SubmissionDraftService.create('w146-draft', { kind: 'tournament', roomId, gameName: TABLE, gameId: sanctioned.gameId },
            { playerName: 'Player', score: 900, excludeFromGlobal: false, platform: null, engine: 'real', device: 'real_cabinet' });
        const res = await request(app).post('/api/submission-drafts/w146-draft/commit')
            .set('Authorization', `Bearer ${playerToken()}`);
        expect(res.status).toBe(409);
        expect(res.body).toEqual(REFUSED);
        expect(await counts()).toEqual(NOTHING);

        const open = await addTable(FREE, 'open');
        await SubmissionDraftService.create('w146-open', { kind: 'tournament', roomId, gameName: FREE, gameId: open.gameId },
            { playerName: 'Player', score: 900, excludeFromGlobal: false, platform: null, engine: 'real', device: 'real_cabinet' });
        expect((await request(app).post('/api/submission-drafts/w146-open/commit')
            .set('Authorization', `Bearer ${playerToken()}`)).status).toBe(200);
    });
});

describe('a Throwdown', () => {
    it('in Sanctioned play refuses a typed score; in Open play takes it', async () => {
        const td = await ThrowdownService.create('u-1', { gameName: 'Medieval Madness', durationMinutes: 60 });
        await (await getDatabase()).run(`UPDATE tournaments SET integrity_mode = 'sanctioned' WHERE id = ?`, td.tournamentId);
        const refused = await request(app).post(`/api/throwdowns/${td.code}/scores`)
            .set('Authorization', `Bearer ${playerToken()}`).send({ score: 5000, engine: 'vpx', device: 'pc' });
        expect(refused.status).toBe(409);
        expect(refused.body).toEqual(REFUSED);
        expect(await counts()).toEqual(NOTHING);

        await (await getDatabase()).run(`UPDATE tournaments SET integrity_mode = 'open' WHERE id = ?`, td.tournamentId);
        expect((await request(app).post(`/api/throwdowns/${td.code}/scores`)
            .set('Authorization', `Bearer ${playerToken()}`).send({ score: 5000, engine: 'vpx', device: 'pc' })).status).toBe(201);
    });
});

describe('what the screens are told before a score is typed', () => {
    it('/share\'s list gives a Sanctioned table no button, with the reason; an Open one is offered', async () => {
        await addTable(TABLE, 'sanctioned');
        await addTable(FREE, 'open');
        const res = await request(app).get(`/api/rooms/${roomId}/submit-targets`).set('Authorization', `Bearer ${playerToken()}`);
        const tables = new Map((res.body as SubmitTargets).tables.map(t => [t.gameName, t]));
        expect(tables.get(TABLE)).toMatchObject({ takesTyped: false, reason: SANCTIONED_TYPED_REFUSED_MESSAGE });
        expect(tables.get(FREE)).toMatchObject({ takesTyped: true, reason: null });
    });

    it('the score sheet\'s resolver carries typedRefusal for a Sanctioned or Limited card, null otherwise', async () => {
        const sanctioned = await addTable(TABLE, 'sanctioned');
        const open = await addTable(FREE, 'open');
        const read = (gameName: string, gameId?: string) => request(app).get('/api/submit/platforms')
            .query({ roomId, gameName, ...(gameId ? { gameId } : {}) });

        expect((await read(TABLE, sanctioned.gameId)).body.typedRefusal).toEqual({
            code: 'SANCTIONED_TYPED_REFUSED', message: SANCTIONED_TYPED_REFUSED_MESSAGE,
        });
        expect((await read(FREE, open.gameId)).body.typedRefusal).toBeNull();

        await (await getDatabase()).run('UPDATE tournaments SET max_attempts = 3 WHERE id = ?', open.tournamentId);
        expect((await read(FREE, open.gameId)).body.typedRefusal).toMatchObject({ code: 'ATTEMPTS_WITNESS_ONLY' });
        // A table no tournament has open: free play, nothing to refuse.
        expect((await read('Nothing Open')).body.typedRefusal).toBeNull();
    });
});

describe('the Witness ingest is unchanged', () => {
    it('a typed score is refused, and a Castcade score on the same Sanctioned table lands', async () => {
        const { gameId } = await addTable(TABLE, 'sanctioned');
        expect((await submitScore(TABLE, gameId)).status).toBe(409);

        const codeRes = await request(app).post('/api/me/witness/pairing-code')
            .set('Authorization', `Bearer ${playerToken()}`).send({});
        const token = (await request(app).get('/api/witness/pair')
            .query({ code: codeRes.body.code, device: DESKTOP, username: 'Owner', type: 'desktop' })).body.token as string;
        const { WitnessService } = await import('../services/WitnessService.js');
        await WitnessService.setDeviceTarget(USER, DESKTOP, { roomId, tournamentId: null });

        const ini = {
            set: 0, set_name: null, flippers: false, stock: true, difficulty: 0.56, difficulty_override: null,
            slope: 6.2, nudge: 0.0008, legacy_nudge: false, nudge_filter: false, nudge_sensitivity: null,
            accel: true, accel_gain_x: 115, accel_gain_y: 115, accel_max_x: 100, accel_max_y: 100, accel_velocity: false,
            tilt_sens: 500, tilt_sens_set: true, options: {}, overrides: [], table_ini: true,
        };
        const build = {
            vpx: { sha256: SHA, version: '10.8.0.2078.Panasony', known: null, family: 'panasony' },
            vpinmame: { sha256: 'b'.repeat(64), version: '3, 7, 0, 222', known: null, family: 'nightly' },
            cheat: false,
        };
        const endedMs = Date.now();
        const res = await request(app).get('/api/witness/score').query({
            device: DESKTOP, token,
            table: TABLE, rom: 'tftc_400', slug: 'vpx-talesfromthecrypt', score: 107434140,
            started: Math.floor((endedMs - 5 * MINUTE) / 1000), ended: Math.floor(endedMs / 1000), dur: 300, reason: 'game_over',
            vps_game: 'fXaQ33KC', vps_table: 'uVgZUZdK', table_sha256: SHA, table_save_rev: 12,
            ini: JSON.stringify(ini), build: JSON.stringify(build),
        });
        expect(res.body).toMatchObject({ ok: true, status: 'ingested' });
        const landed = await (await getDatabase()).get<{ source: string }>(
            'SELECT source FROM score_history WHERE game_id = ?', gameId);
        expect(landed).toEqual({ source: 'vpx' });
    });
});
