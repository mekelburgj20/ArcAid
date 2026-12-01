import { describe, it, expect, beforeEach } from 'vitest';
import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import { setupTestDb, createTestRoom, seedCatalogueGames } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { signToken } from '../api/auth.js';
import { AttemptService } from '../services/AttemptService.js';
import { WitnessEvidenceService } from '../services/WitnessEvidenceService.js';
import { MIDNIGHT_REFUSAL_TEXT } from '../utils/midnightRule.js';

/**
 * W123.2 (ADR 0050) — the tournament's midnight box. On: a midnight game is
 * kept off THAT board, in Open play and Sanctioned play, from a desktop or a
 * cabinet; it goes to the player's Global record and its attempt stays used.
 * Off, or not checked: exactly W123.1 (it lands, marked).
 */

const USER = '123456789012345678';
const OTHER = '223456789012345678';
const DESKTOP = 'castcade-install-uuid-midnight-box';
const CABINET = 'cabinet-uuid-midnight-box';

const at = (iso: string) => Date.parse(iso) / 1000;
/** A Congo game across 08:00Z, midnight in Los Angeles in winter. */
const PLAY = {
    table: 'Congo', rom: 'congo_21', reason: 'game_over', utc_offset: -480,
    started: at('2026-12-01T07:50:00Z'), ended: at('2026-12-01T08:10:00Z'),
};
const PASSING = {
    vps_game: '0-GeiE03', table_sha256: 'a'.repeat(64),
    ini: JSON.stringify({ set: 0, stock: true, flippers: false, difficulty: 0.5, accel: false }),
    build: JSON.stringify({
        vpx: { sha256: 'b'.repeat(64), version: '10.8.0', family: 'official' },
        vpinmame: { sha256: 'c'.repeat(64), version: '3.6.0', family: 'official' }, cheat: false,
    }),
};
const RAN = '{"ran":true}';

let app: express.Express;
let roomId: string;

const bearer = (id: string) => `Bearer ${signToken({ role: 'player', gameRoomIds: [], discordId: id, username: id })}`;

async function pair(device: string, type?: 'desktop'): Promise<string> {
    const code = await request(app).post('/api/me/witness/pairing-code').set('Authorization', bearer(USER)).send({});
    const res = await request(app).get('/api/witness/pair')
        .query({ code: code.body.code, device, username: 'Owner', ...(type ? { type } : {}) });
    const { WitnessService } = await import('../services/WitnessService.js');
    await WitnessService.setDeviceTarget(USER, device, { roomId, tournamentId: null });
    return res.body.token as string;
}

async function board(over: { box?: boolean; mode?: 'open' | 'sanctioned'; max?: number; name?: string; game?: string } = {}) {
    const db = await getDatabase();
    const tournamentId = crypto.randomUUID();
    await db.run(
        `INSERT INTO tournaments (id, name, type, mode, cadence, is_active, game_room_id, format, integrity_mode, max_attempts)
         VALUES (?, ?, 'WG', 'pinball', '{}', 1, ?, 'rotation', ?, ?)`,
        tournamentId, over.name ?? 'Weekly', roomId, over.mode ?? 'open', over.max ?? null,
    );
    if (over.box) await db.run('UPDATE tournaments SET refuse_midnight = 1 WHERE id = ?', tournamentId);
    const gameId = crypto.randomUUID();
    await db.run(
        `INSERT INTO games (id, tournament_id, name, status, game_room_id, start_date)
         VALUES (?, ?, ?, 'ACTIVE', ?, '2026-11-01T00:00:00Z')`,
        gameId, tournamentId, over.game ?? 'Congo', roomId,
    );
    return { tournamentId, gameId };
}

const send = async (device: string, token: string, query: Record<string, unknown>) =>
    (await request(app).get('/api/witness/score').query({ device, token, ...query })).body;

const onBoard = async (gameId: string) =>
    (await (await getDatabase()).all<Array<{ score: number }>>(
        'SELECT score FROM score_history WHERE game_id = ? ORDER BY score', gameId)).map(r => r.score);

const onGlobal = async (player = USER) =>
    (await (await getDatabase()).all<Array<{ score: number }>>(
        'SELECT score FROM global_scores WHERE player_id = ? AND deleted_at IS NULL ORDER BY score', player)).map(r => r.score);

const trail = async (score: number) =>
    (await getDatabase()).all<Array<{
        outcome: string; tournament_id: string | null; verdict: string | null; reasons: string;
        midnight_result: string | null; integrity_mode: string | null; global_score_id: string | null;
    }>>(
        `SELECT outcome, tournament_id, verdict, reasons, midnight_result, integrity_mode, global_score_id
           FROM witness_evidence WHERE score = ? ORDER BY id`, score,
    );

const activity = async (score: number) => {
    // `record` is fire-and-forget: wait for the row.
    const db = await getDatabase();
    for (let i = 0; i < 50; i++) {
        const row = await db.get<{ event_type: string; severity: string; summary: string; game_room_id: string | null }>(
            `SELECT event_type, severity, summary, game_room_id FROM activity_log WHERE score = ? ORDER BY id DESC LIMIT 1`, score);
        if (row) return row;
        await new Promise(r => setTimeout(r, 20));
    }
    throw new Error('no activity row');
};

beforeEach(async () => {
    await setupTestDb();
    app = express();
    app.use(express.json());
    const { default: globalRouter } = await import('../api/routes/global.js');
    const { default: integrityRouter } = await import('../api/routes/integrity.js');
    const { default: roomsRouter } = await import('../api/routes/rooms.js');
    app.use('/api', globalRouter);
    app.use('/api', integrityRouter);
    app.use('/api/rooms', roomsRouter);
    roomId = await createTestRoom();
    const db = await getDatabase();
    for (const user of [USER, OTHER]) {
        await db.run(`INSERT INTO room_members (user_id, room_id, source) VALUES (?, ?, 'submission')`, user, roomId);
    }
    await seedCatalogueGames('Congo', 'Junk Yard');
}, 30_000);

describe('box on/off x Open play/Sanctioned play, on a desktop', () => {
    it.each<['open' | 'sanctioned', boolean]>([['open', false], ['open', true], ['sanctioned', false], ['sanctioned', true]])(
        '%s play, box on = %s', async (mode, box) => {
            const { tournamentId, gameId } = await board({ mode, box });
            const token = await pair(DESKTOP, 'desktop');
            const body = await send(DESKTOP, token, { ...PLAY, ...PASSING, score: 1000, midnight: RAN });
            expect(await onGlobal()).toEqual([1000]);
            const [row] = await trail(1000);
            // The verdict is the rules' own either way: this game passed them all.
            expect(row).toMatchObject({ tournament_id: tournamentId, midnight_result: 'counted', verdict: 'pass', integrity_mode: mode });
            if (!box) {
                expect(body.status).toBe('ingested');
                expect(await onBoard(gameId)).toEqual([1000]);
                expect(row).toMatchObject({ outcome: 'ingested', reasons: '[]' });
                return;
            }
            expect(body).toMatchObject({ ok: true, status: 'not_sanctioned', reasons: [MIDNIGHT_REFUSAL_TEXT.counted], fallback: 'global' });
            expect(await onBoard(gameId)).toEqual([]);
            expect(await (await getDatabase()).all('SELECT id FROM submissions WHERE game_id = ?', gameId)).toEqual([]);
            expect(row!.outcome).toBe('not_sanctioned');
            expect(JSON.parse(row!.reasons)).toEqual([MIDNIGHT_REFUSAL_TEXT.counted]);
            expect(row!.global_score_id).toBeTruthy();
        });

    it('the clock alone refuses too, and the player is told why', async () => {
        const { gameId } = await board({ box: true });
        const token = await pair(DESKTOP, 'desktop');
        expect(await send(DESKTOP, token, { ...PLAY, score: 1000 }))
            .toMatchObject({ status: 'not_sanctioned', reasons: [MIDNIGHT_REFUSAL_TEXT.clock] });
        expect(await onBoard(gameId)).toEqual([]);
        // No evidence came, so no verdict is invented for the refusal.
        expect((await trail(1000))[0]).toMatchObject({ verdict: null, midnight_result: 'clock' });

        const [play] = await WitnessEvidenceService.recentPlaysForUser(USER);
        expect(play).toMatchObject({ midnight: 'clock' });
        expect(play!.destinations.map(d => [d.status, d.reason])).toEqual([
            ['not_counted', MIDNIGHT_REFUSAL_TEXT.clock], ['global', null],
        ]);
    });

    it('an Open play verdict that is flagged for something else is not given as a reason', async () => {
        await board({ box: true });
        const token = await pair(DESKTOP, 'desktop');
        const body = await send(DESKTOP, token, { ...PLAY, ...PASSING, build: '{"cheat":true}', score: 1000 });
        expect(body.reasons).toEqual([MIDNIGHT_REFUSAL_TEXT.clock]);
        expect((await trail(1000))[0]).toMatchObject({ verdict: 'flagged', reasons: JSON.stringify([MIDNIGHT_REFUSAL_TEXT.clock]) });
    });

    it('in Sanctioned play a game that fails both gives both reasons; the box off leaves the Sanctioned ones', async () => {
        const { tournamentId } = await board({ mode: 'sanctioned', box: true });
        const token = await pair(DESKTOP, 'desktop');
        const both = await send(DESKTOP, token, { ...PLAY, score: 1000 });
        expect(both.reasons).toHaveLength(2);
        expect(both.reasons[0]).toMatch(/^no evidence came with this score/);
        expect(both.reasons[1]).toBe(MIDNIGHT_REFUSAL_TEXT.clock);
        expect((await trail(1000))[0]).toMatchObject({ verdict: 'flagged', outcome: 'not_sanctioned' });

        await (await getDatabase()).run('UPDATE tournaments SET refuse_midnight = 0 WHERE id = ?', tournamentId);
        const one = await send(DESKTOP, token, { ...PLAY, score: 2000, ended: PLAY.ended + 60 });
        expect(one.reasons).toEqual([both.reasons[0]]);
    });

    it('never says "Sanctioned" in an Open play room\'s activity; a Sanctioned refusal still does', async () => {
        const { tournamentId } = await board({ box: true });
        const token = await pair(DESKTOP, 'desktop');
        await send(DESKTOP, token, { ...PLAY, score: 1000 });
        const open = await activity(1000);
        expect(open).toMatchObject({ event_type: 'witness_midnight_refused', severity: 'problem', game_room_id: roomId });
        expect(open.summary).toBe(`Score 1,000 on Congo kept off the board: ${MIDNIGHT_REFUSAL_TEXT.clock}`);

        await (await getDatabase()).run(`UPDATE tournaments SET integrity_mode = 'sanctioned' WHERE id = ?`, tournamentId);
        await send(DESKTOP, token, { ...PLAY, score: 2000, ended: PLAY.ended + 60 });
        const sanctioned = await activity(2000);
        expect(sanctioned.event_type).toBe('witness_not_sanctioned');
        expect(sanctioned.summary).toMatch(/refused by Sanctioned play/);
    });
});

describe('what the box does not refuse', () => {
    const BOX_ON = { box: true };

    it.each<[string, Record<string, unknown>, string]>([
        ['ran false across midnight', { midnight: '{"ran":false}' }, 'cleared'],
        ['not checked: no utc_offset', { utc_offset: undefined }, 'not_checked'],
        ['not checked: a start after the end', { started: PLAY.ended + 60 }, 'not_checked'],
        ['not checked: malformed params', { utc_offset: 'PST', midnight: '{nope' }, 'not_checked'],
        ['not checked: ran_span alone', { utc_offset: undefined, midnight: '{"ran_span":true}' }, 'not_checked'],
        ['a game that missed midnight', { started: PLAY.ended + 60, ended: PLAY.ended + 600 }, 'outside'],
    ])('%s', async (_name, over, result) => {
        const { gameId } = await board(BOX_ON);
        const token = await pair(DESKTOP, 'desktop');
        const query = Object.fromEntries(Object.entries({ ...PLAY, score: 1000, ...over }).filter(([, v]) => v !== undefined));
        expect((await send(DESKTOP, token, query)).status).toBe('ingested');
        expect(await onBoard(gameId)).toEqual([1000]);
        expect((await trail(1000))[0]!.midnight_result).toBe(result);
    });

    it('another title; but Junk Yard is refused by the clock even with ran false', async () => {
        const tom = await board({ ...BOX_ON, game: 'Theatre of Magic' });
        const junk = await board({ ...BOX_ON, game: 'Junk Yard' });
        const token = await pair(DESKTOP, 'desktop');
        expect((await send(DESKTOP, token, { ...PLAY, table: 'Theatre of Magic', rom: 'tom_13', score: 1000, midnight: RAN })).status).toBe('ingested');
        expect(await onBoard(tom.gameId)).toEqual([1000]);
        expect((await send(DESKTOP, token, { ...PLAY, table: 'Junk Yard', rom: 'jy_12', score: 2000, midnight: '{"ran":false}' })).status).toBe('not_sanctioned');
        expect(await onBoard(junk.gameId)).toEqual([]);
    });

    it('setting off permits nothing yet', async () => {
        await board(BOX_ON);
        const token = await pair(DESKTOP, 'desktop');
        expect((await send(DESKTOP, token, { ...PLAY, score: 1000, midnight: '{"setting":"off"}' })).status).toBe('not_sanctioned');
    });
});

describe('a cabinet', () => {
    it('is refused in Open play, in the words its contract knows, and the score goes to Global', async () => {
        const { gameId } = await board({ box: true });
        const token = await pair(CABINET);
        const body = await send(CABINET, token, { ...PLAY, slug: 'vpx-congo', score: 1000 });
        expect(body).toMatchObject({ ok: true, status: 'no_match' });
        expect(body.reasons).toBeUndefined();
        expect(await onBoard(gameId)).toEqual([]);
        expect(await onGlobal()).toEqual([1000]);
        expect((await trail(1000))[0]).toMatchObject({ outcome: 'not_sanctioned', verdict: null, midnight_result: 'clock' });

        // The tile shows it as kept on Global, as it does for a Sanctioned refusal.
        const { WitnessTileService } = await import('../services/WitnessTileService.js');
        expect(await WitnessTileService.lastScoreBlock({ deviceId: CABINET, canonicalUserId: USER } as never))
            .toMatchObject({ lastScoreValue: '1,000', lastScoreBoard: 'Global Scoreboard' });
    });

    it('lands in Open play with the box off, and a game that cannot be checked lands with it on', async () => {
        const off = await board({ game: 'Congo' });
        const token = await pair(CABINET);
        expect((await send(CABINET, token, { ...PLAY, score: 1000 })).status).toBe('ingested');
        await (await getDatabase()).run('UPDATE tournaments SET refuse_midnight = 1 WHERE id = ?', off.tournamentId);
        const { utc_offset: _dropped, ...old } = PLAY;
        expect((await send(CABINET, token, { ...old, score: 2000, ended: PLAY.ended + 60 })).status).toBe('ingested');
        expect(await onBoard(off.gameId)).toEqual([1000, 2000]);
    });

    it('in Sanctioned play it is refused for having no evidence, box on or off, and the box adds its reason', async () => {
        const { tournamentId } = await board({ mode: 'sanctioned' });
        const token = await pair(CABINET);
        expect((await send(CABINET, token, { ...PLAY, score: 1000 })).status).toBe('no_match');
        await (await getDatabase()).run('UPDATE tournaments SET refuse_midnight = 1 WHERE id = ?', tournamentId);
        expect((await send(CABINET, token, { ...PLAY, score: 2000, ended: PLAY.ended + 60 })).status).toBe('no_match');
        const before = JSON.parse((await trail(1000))[0]!.reasons) as string[];
        expect(JSON.parse((await trail(2000))[0]!.reasons)).toEqual([...before, MIDNIGHT_REFUSAL_TEXT.clock]);
    });
});

describe('Limited attempts: a refused midnight game keeps its attempt used', () => {
    it.each<['open' | 'sanctioned']>([['open'], ['sanctioned']])('desktop, %s play', async mode => {
        const { tournamentId, gameId } = await board({ box: true, mode, max: 2 });
        const token = await pair(DESKTOP, 'desktop');
        const now = Math.floor(Date.now() / 1000);
        const start = await request(app).get('/api/witness/attempt')
            .query({ device: DESKTOP, token, table: 'Congo', rom: 'congo_21', started: now - 60, key: 'k1' });
        expect(start.body).toMatchObject({ status: 'counted', attempt: 1 });
        const query = { ...PLAY, ...PASSING, score: 1000, started: now - 60, ended: now, midnight: RAN, attempt: 'k1' };
        const first = await send(DESKTOP, token, query);
        expect(first).toMatchObject({ status: 'not_sanctioned', reasons: [MIDNIGHT_REFUSAL_TEXT.counted] });
        expect((await AttemptService.usedByGame(tournamentId))[gameId]![USER]).toBe(1);

        // A re-post is refused again, uses no second attempt and makes no second Global row.
        expect((await send(DESKTOP, token, query)).status).toBe('not_sanctioned');
        expect((await AttemptService.usedByGame(tournamentId))[gameId]![USER]).toBe(1);
        expect(await onGlobal()).toEqual([1000]);
        expect(await onBoard(gameId)).toEqual([]);

        const next = await request(app).get('/api/witness/attempt')
            .query({ device: DESKTOP, token, table: 'Congo', rom: 'congo_21', started: now, key: 'k2' });
        expect(next.body).toMatchObject({ status: 'counted', attempt: 2, remaining: 0 });
    });

    it('cabinet', async () => {
        const { tournamentId, gameId } = await board({ box: true, max: 2 });
        const token = await pair(CABINET);
        for (let i = 0; i < 2; i++) expect((await send(CABINET, token, { ...PLAY, score: 1000 })).status).toBe('no_match');
        expect((await AttemptService.usedByGame(tournamentId))[gameId]![USER]).toBe(1);
        expect(await onBoard(gameId)).toEqual([]);
        expect(await onGlobal()).toEqual([1000]);
        expect((await trail(1000)).map(r => r.outcome)).toEqual(['not_sanctioned', 'not_sanctioned']);
    });

    it('a host cannot Reinstate it (pinned as it is): its attempt is not over the limit', async () => {
        const { tournamentId, gameId } = await board({ box: true, max: 2 });
        const token = await pair(CABINET);
        await send(CABINET, token, { ...PLAY, score: 1000 });
        const row = await (await getDatabase()).get<{ id: number; status: string }>('SELECT id, status FROM attempts WHERE game_id = ?', gameId);
        expect(row!.status).toBe('scored');
        await expect(AttemptService.reinstateAttempt(row!.id, tournamentId, 'host')).rejects.toMatchObject({ code: 'NOT_REINSTATABLE' });
        expect(await onBoard(gameId)).toEqual([]);
    });

    it('a Reinstate of an over-the-limit midnight game does land it (pinned as it is): Reinstate reads no rule', async () => {
        const { tournamentId, gameId } = await board({ box: true, max: 1 });
        const db = await getDatabase();
        const token = await pair(CABINET);
        await send(CABINET, token, { ...PLAY, score: 1000, started: PLAY.started - 7200, ended: PLAY.ended - 7200 });
        await send(CABINET, token, { ...PLAY, score: 2000 });
        // The attempt limit refused it before the box was asked.
        expect((await trail(2000))[0]).toMatchObject({ outcome: 'attempt_refused', reasons: '["over_limit"]', midnight_result: 'clock' });
        const rows = await db.all<Array<{ id: number; status: string }>>('SELECT id, status FROM attempts WHERE game_id = ?', gameId);
        await AttemptService.void(rows.find(r => r.status === 'scored')!.id, 'host', tournamentId);
        const res = await AttemptService.reinstateAttempt(rows.find(r => r.status === 'over_limit')!.id, tournamentId, 'host');
        expect(await onBoard(gameId)).toEqual([1000, 2000]);
        expect(await WitnessEvidenceService.midnightMap(tournamentId)).toEqual({ [String(res.scoreHistoryId)]: { by: 'clock' } });
    });
});

describe('routing: one tournament\'s box is that tournament\'s', () => {
    it('the same play still lands on every other board that takes it, with ONE Global row', async () => {
        const strict = await board({ box: true, name: 'Strict' });
        const relaxed = await board({ name: 'Relaxed' });
        const token = await pair(DESKTOP, 'desktop');
        const body = await send(DESKTOP, token, { ...PLAY, score: 1000, midnight: RAN });
        expect(body.status).toBe('ingested');
        expect(body.landed.map((l: { status: string }) => l.status).sort()).toEqual(['ingested', 'not_sanctioned']);
        expect(await onBoard(strict.gameId)).toEqual([]);
        expect(await onBoard(relaxed.gameId)).toEqual([1000]);
        expect(await onGlobal()).toEqual([1000]);
        const rows = await trail(1000);
        expect(rows.find(r => r.tournament_id === strict.tournamentId)).toMatchObject({ outcome: 'not_sanctioned', global_score_id: null });
        expect(rows.find(r => r.tournament_id === relaxed.tournamentId)).toMatchObject({ outcome: 'ingested', midnight_result: 'counted' });
    });

    it('a device that sends nothing to Global keeps the refused play off it: the trail still says why', async () => {
        const { gameId } = await board({ box: true });
        const token = await pair(DESKTOP, 'desktop');
        const { WitnessService } = await import('../services/WitnessService.js');
        await WitnessService.setDeviceTarget(USER, DESKTOP, { roomId, tournamentId: null, globalFallback: false });
        expect(await send(DESKTOP, token, { ...PLAY, score: 1000 })).toMatchObject({ status: 'not_sanctioned', fallback: null });
        expect(await onBoard(gameId)).toEqual([]);
        expect(await onGlobal()).toEqual([]);
        expect((await trail(1000))[0]!.outcome).toBe('not_sanctioned');
    });
});

describe('moving a play to the player who made it', () => {
    it('the box still refuses it for the receiver, and the preview says so before they agree', async () => {
        const { gameId } = await board({ box: true });
        const db = await getDatabase();
        const { WitnessDevicePlayersService } = await import('../services/WitnessDevicePlayersService.js');
        const { WitnessPlayMoveService } = await import('../services/WitnessPlayMoveService.js');
        const token = await pair(DESKTOP, 'desktop');
        await request(app).get('/api/witness/heartbeat').query({ device: DESKTOP, token, clock_offset: '0' });
        const invite = await WitnessDevicePlayersService.createInvite(USER, DESKTOP);
        await WitnessDevicePlayersService.acceptInvite(OTHER, invite.code);
        await db.run(`UPDATE witness_device_players SET added_at = datetime('now', '-1 day')`);
        await send(DESKTOP, token, { ...PLAY, score: 1000 });
        const id = (await db.get<{ id: number }>('SELECT id FROM witness_evidence WHERE score = 1000'))!.id;

        const move = await WitnessPlayMoveService.request({ actorId: OTHER, deviceId: DESKTOP, playIds: [id] });
        expect(move.plays[0]!.preview).toEqual({ counts: [], global: true, reason: MIDNIGHT_REFUSAL_TEXT.clock });
        await WitnessPlayMoveService.accept(move.id, USER);
        expect(await onBoard(gameId)).toEqual([]);
        expect(await onGlobal(OTHER)).toEqual([1000]);
        expect(await onGlobal(USER)).toEqual([]);
    });
});

describe('the setting', () => {
    const BASE = {
        name: 'Weekly', type: 'WG', mode: 'pinball',
        cadence: { cron: '0 0 * * *', autoRotate: true, autoLock: true },
    };
    const stored = async (id: string) =>
        (await (await getDatabase()).get<{ refuse_midnight: number }>('SELECT refuse_midnight FROM tournaments WHERE id = ?', id))!.refuse_midnight;

    it('is off for every tournament that does not ask for it', async () => {
        // One written without the column is what every existing tournament looks like after the migration.
        const { tournamentId } = await board();
        expect(await stored(tournamentId)).toBe(0);
        expect((await WitnessEvidenceService.getIntegrity(tournamentId))!.refuseMidnight).toBe(false);
    });

    it('is created, kept by an edit that leaves it out, switched off, and shipped, through the API', async () => {
        const admin = `Bearer ${signToken({ role: 'room_admin', gameRoomIds: [roomId] })}`;
        const id = crypto.randomUUID();
        const created = await request(app).post(`/api/rooms/${roomId}/tournaments`).set('Authorization', admin)
            .send({ ...BASE, id, is_active: true, refuse_midnight: true });
        expect(created.status).toBeLessThan(300);
        expect(await stored(id)).toBe(1);
        // It is not tied to the mode or to the flag mode.
        expect(await (await getDatabase()).get('SELECT integrity_mode, witness_flag_mode FROM tournaments WHERE id = ?', id))
            .toEqual({ integrity_mode: 'open', witness_flag_mode: 'prevent' });

        const url = `/api/rooms/${roomId}/tournaments/${id}`;
        expect((await request(app).put(url).set('Authorization', admin).send({ ...BASE, name: 'Renamed', integrity_mode: 'sanctioned' })).status).toBe(200);
        expect(await stored(id)).toBe(1);
        expect((await request(app).get(`${url}/integrity`)).body).toMatchObject({ mode: 'sanctioned', refuseMidnight: true });
        const list = (await request(app).get(`/api/rooms/${roomId}/tournaments`).set('Authorization', admin)).body as Array<{ id: string; refuse_midnight: number }>;
        expect(list.find(t => t.id === id)!.refuse_midnight).toBe(1);

        expect((await request(app).put(url).set('Authorization', admin).send({ ...BASE, refuse_midnight: 'yes' })).status).toBe(400);
        expect((await request(app).put(url).set('Authorization', admin).send({ ...BASE, refuse_midnight: false })).status).toBe(200);
        expect(await stored(id)).toBe(0);

        const plain = crypto.randomUUID();
        await request(app).post(`/api/rooms/${roomId}/tournaments`).set('Authorization', admin).send({ ...BASE, id: plain, type: 'DG', is_active: true });
        expect(await stored(plain)).toBe(0);
    });
});
