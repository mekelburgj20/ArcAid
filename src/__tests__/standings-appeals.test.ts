import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import request from 'supertest';
import { setupTestDb, createTestRoom } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { signToken } from '../api/auth.js';
import { AccountDeletionService } from '../services/AccountDeletionService.js';
import { GlobalGameService } from '../services/GlobalGameService.js';
import { GlobalScoreService } from '../services/GlobalScoreService.js';
import { IdentityLinkService } from '../services/IdentityLinkService.js';
import { NotificationService } from '../services/NotificationService.js';
import { OpsAlertService } from '../services/OpsAlertService.js';
import { StandingsAppealService } from '../services/StandingsAppealService.js';
import { WitnessDevicePlayersService } from '../services/WitnessDevicePlayersService.js';
import { WitnessLogService } from '../services/WitnessLogService.js';
import { drainBackgroundTasks } from '../utils/backgroundTasks.js';
import { evaluateSanctioned, normalizeSanctionedRules, standardWords } from '../utils/sanctionedRules.js';

vi.mock('../api/rateLimit.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../api/rateLimit.js')>();
    return { ...actual, writeLimiter: (_req: unknown, _res: unknown, next: () => void) => next() };
});

/**
 * B32.3 (ADR 0044 decision 5, `.claude/rules/standings.md`) - a score the Arcaid
 * standard leaves out of Witness only. Pinned, worst-bug-first:
 *   1. Only the score's own player reads its reasons, its note or its bundle.
 *   2. The alert is for a score that has just landed, once per play, never for
 *      an old one: not after a recompute, a restart or a changed rule.
 *   3. An appeal: own score, failing the standard, within 7 days of the PLAY,
 *      one per score, with a bundle of the player's own from that device.
 *   4. A decision changes Witness only, never the score, and is final.
 */

const ME = '100000000000000001';
const LEON = '100000000000000002';
const ADMIN = '100000000000000009';
const DESKTOP = '7f0c1a9e-3b2d-4c5e-9f6a-1b2c3d4e5f60';
const GAME = 'Tales from the Crypt (Data East 1993)';
const DAY = 86_400_000;

let app: express.Express;
let token: string;
let gameId: string;
let tmpRoot: string;
let notify: ReturnType<typeof vi.spyOn>;
let operator: ReturnType<typeof vi.spyOn>;

const auth = (id: string, role: 'player' | 'super_admin' = 'player') => ({
    Authorization: `Bearer ${signToken({ role, discordId: id, username: 'Tester', gameRoomIds: [] })}`,
});

async function pair(user: string, device = DESKTOP): Promise<string> {
    const { body } = await request(app).post('/api/me/witness/pairing-code').set(auth(user)).send({});
    return (await request(app).get('/api/witness/pair').query({ code: body.code, device, type: 'desktop' })).body.token;
}

const STOCK = {
    set: 0, set_name: null, flippers: false, stock: true, difficulty: 0.56, difficulty_override: null,
    slope: 6.2, nudge: 0.0008, legacy_nudge: false, nudge_filter: false, nudge_sensitivity: null,
    accel: true, accel_gain_x: 115, accel_gain_y: 115, accel_max_x: 100, accel_max_y: 100, accel_velocity: false,
    tilt_sens: 500, tilt_sens_set: true, options: {}, overrides: [], table_ini: true,
};
const OWN_PHYSICS = { ...STOCK, set: 3, set_name: 'Mine', stock: false };

/** A finished game, the way the desktop Witness reports it. */
async function play(score: number, over: { ini?: object; endedMs?: number } = {}) {
    const ended = Math.floor((over.endedMs ?? Date.now()) / 1000);
    const res = await request(app).get('/api/witness/score').query({
        device: DESKTOP, token, table: GAME, rom: 'tftc_400', slug: 'vpx-talesfromthecrypt',
        score, started: ended - 300, ended, dur: 300, reason: 'game_over',
        vps_game: 'fXaQ33KC', vps_table: 'uVgZUZdK', table_sha256: 'a'.repeat(64),
        ini: JSON.stringify(over.ini ?? OWN_PHYSICS),
        build: JSON.stringify({
            vpx: { sha256: null, version: '10.8.0.2078', known: null, family: 'official' },
            vpinmame: { sha256: null, version: '3, 7, 0, 222', known: null, family: 'official' }, cheat: false,
        }),
    });
    await drainBackgroundTasks();
    expect(res.status).toBe(200);
    const db = await getDatabase();
    const row = await db.get<{ id: string }>('SELECT id FROM global_scores WHERE score = ? ORDER BY rowid DESC', score);
    return { status: res.body.status as string, id: row?.id ?? '' };
}

const form = (scoreId: string, user = ME) => request(app).get(`/api/me/standings/appeals/${scoreId}`).set(auth(user));
const send = (scoreId: string, body: object, user = ME) =>
    request(app).post(`/api/me/standings/appeals/${scoreId}`).set(auth(user)).send(body);

/** Ask the device for its logs and let it send them: the bundle's id. */
async function getLogs(user = ME): Promise<string> {
    const asked = await request(app).post(`/api/me/witness/devices/${DESKTOP}/log-requests`).set(auth(user)).send({});
    expect(asked.status).toBe(201);
    const id = asked.body.request.id as string;
    const tar = Buffer.alloc(2048, 0);
    tar.write('manifest.txt', 0, 'latin1');
    tar.write('0000000\0', 124, 'latin1');
    tar.write('        ', 148, 'latin1');
    tar.write('0', 156, 'latin1');
    tar.write('ustar\0', 257, 'latin1');
    tar.write(`${tar.reduce((sum, b) => sum + b, 0).toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
    const up = await request(app).post('/api/witness/logs').query({ device: DESKTOP, token, request: id, v: '0.5.0' })
        .set('Content-Type', 'application/x-tar').send(tar);
    expect(up.body).toMatchObject({ ok: true });
    return id;
}
async function appealed(scoreId: string, note?: string): Promise<number> {
    const res = await send(scoreId, { log_request_id: await getLogs(), ...(note ? { note } : {}) });
    expect(res.status).toBe(201);
    const db = await getDatabase();
    return (await db.get<{ id: number }>('SELECT id FROM standings_appeals WHERE global_score_id = ?', scoreId))!.id;
}
const decide = (id: number, decision: string, reason = 'The logs show the table’s own settings.') =>
    request(app).post(`/api/admin/standings/appeals/${id}/decision`).set(auth(ADMIN, 'super_admin')).send({ decision, reason });
const queue = async () => (await request(app).get('/api/admin/standings/appeals').set(auth(ADMIN, 'super_admin'))).body;

const witnessOnly = async (): Promise<Array<[string, number]>> =>
    (await request(app).get('/api/global/standings?view=witness')).body.data.map((r: any) => [r.user_id, r.points]);
const breakdown = async (viewer: string) =>
    (await request(app).get(`/api/global/standings/players/${ME}?view=witness`).set(auth(viewer))).body;
const myPlays = async (user = ME) => (await request(app).get('/api/me/witness/plays').set(auth(user))).body;
const alerts = () => notify.mock.calls.map((c: any) => c[0]).filter((p: any) => p.type === 'standingsFlag');
const moment = () => new Promise(resolve => setTimeout(resolve, 30));

beforeEach(async () => {
    await setupTestDb();
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-appeals-'));
    WitnessLogService.setRootForTests(tmpRoot);
    app = express();
    app.use(express.json());
    const { default: globalRouter } = await import('../api/routes/global.js');
    const { default: appealsRouter } = await import('../api/routes/appeals.js');
    const { default: adminRouter } = await import('../api/routes/admin.js');
    // The server's own order: the super-admin router stands in front.
    app.use('/api/admin', adminRouter);
    app.use('/api', globalRouter);
    app.use('/api', appealsRouter);
    const db = await getDatabase();
    gameId = crypto.randomUUID();
    await db.run(
        `INSERT INTO global_games (id, name, type, manufacturer, year, status, global_leaderboard, vps_id)
         VALUES (?, ?, 'pinball', 'Data East', 1993, 'approved', 1, 'fXaQ33KC')`, gameId, GAME,
    );
    for (const [id, name] of [[ME, 'Justina'], [LEON, 'Leon'], [ADMIN, 'Operator']]) {
        await db.run('INSERT INTO user_profiles (discord_user_id, username, display_name) VALUES (?, ?, ?)', id, name, name);
    }
    token = await pair(ME);
    await request(app).get('/api/witness/heartbeat').query({ device: DESKTOP, token, v: '0.5.0', clock_offset: '0' });
    notify = vi.spyOn(NotificationService, 'notify').mockResolvedValue(true);
    operator = vi.spyOn(OpsAlertService, 'sendOperatorAlert').mockResolvedValue(undefined as never);
});
afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    WitnessLogService.setRootForTests(null);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('the alert', () => {
    it('tells the player once, with the reasons, when a score that fails the standard lands', async () => {
        const { status, id } = await play(5_000_000);
        expect(status).toBe('global');
        expect(alerts()).toHaveLength(1);
        const sent = alerts()[0];
        expect(sent.userId).toBe(ME);
        expect(sent.message).toContain(`**${GAME}** score of 5,000,000 was not verified`);
        expect(sent.message).toContain('It still counts in All scores');
        expect(sent.message).toContain('appeal within 7 days');
        const reasons = (await form(id)).body.reasons;
        expect(reasons.length).toBeGreaterThan(0);
        for (const r of reasons) expect(sent.message).toContain(r);
        expect(sent.message).not.toMatch(/cheat|runner|tournament/i);
    });

    it('says nothing for a score that passes, nor for a game the device sends again', async () => {
        await play(4_000_000, { ini: STOCK });
        expect(alerts()).toHaveLength(0);
        const endedMs = Date.now() - 60_000;
        await play(5_000_000, { endedMs });
        await play(5_000_000, { endedMs });
        await play(5_000_000, { endedMs: endedMs + 1000 });
        expect(alerts()).toHaveLength(1);
    });

    it('never fires for a score that was already there, whatever recomputes it', async () => {
        const { id } = await play(5_000_000);
        const db = await getDatabase();
        // As if it had landed before this shipped: on the board, no mark.
        await db.run('DELETE FROM standings_flag_alerts');
        await db.run('UPDATE global_scores SET submitted_at = ? WHERE id = ?', new Date(Date.now() - DAY).toISOString(), id);
        notify.mockClear();
        await db.run('DELETE FROM global_standings_cache');
        await witnessOnly();
        await breakdown(ME);
        await myPlays();
        await drainBackgroundTasks();
        expect(alerts()).toHaveLength(0);
        expect(await StandingsAppealService.onScoreArrived(id)).toBe(false);
        expect(alerts()).toHaveLength(0);
        expect(await db.all('SELECT * FROM standings_flag_alerts')).toEqual([]);
    });

    it('does not offer an appeal for a game that is already over 7 days old', async () => {
        await play(5_000_000, { endedMs: Date.now() - 8 * DAY });
        expect(alerts()).toHaveLength(1);
        expect(alerts()[0].message).not.toContain('appeal');
    });
});

describe('the reasons', () => {
    it('the player reads them on the play and in their own breakdown; nobody else does', async () => {
        const { id } = await play(5_000_000);
        const [mine] = await myPlays();
        expect(mine.standings).toMatchObject({ score_id: id, appeal: null });
        expect(mine.standings.reasons.join(' ')).toMatch(/physics/i);
        expect(Date.parse(mine.standings.appeal_until)).toBeGreaterThan(Date.now());

        const own = await breakdown(ME);
        expect(own.not_verified).toEqual([expect.objectContaining({ score_id: id, reasons: mine.standings.reasons, appeal: null })]);
        for (const body of [await breakdown(LEON), (await request(app).get(`/api/global/standings/players/${ME}?view=witness`)).body]) {
            expect(JSON.stringify(body)).not.toContain(mine.standings.reasons[0]);
            expect(body.not_verified).toBeUndefined();
        }
        expect(await myPlays(LEON)).toEqual([]);
    });

    it('a shared device’s list of plays never carries them to the other players', async () => {
        const { id } = await play(5_000_000);
        const invite = await WitnessDevicePlayersService.createInvite(ME, DESKTOP);
        await WitnessDevicePlayersService.acceptInvite(LEON, invite.code);
        const res = await request(app).get(`/api/me/witness/devices/${DESKTOP}/plays`).set(auth(LEON));
        expect(JSON.stringify(res.body)).not.toContain('"standings"');
        expect((await form(id, LEON)).status).toBe(404);
    });

    it('the standard never speaks of a tournament’s runner', () => {
        const rules = normalizeSanctionedRules(null);
        for (const version of ['10.7.0.1', null]) {
            const { reasons } = evaluateSanctioned({
                rules, rom: null, requirements: { requiredVpsTableId: null, requiredRom: null, requiredFingerprint: null },
                evidence: {
                    vpsGame: 'g', vpsTable: 't', tableSha256: null, ini: STOCK, adjustments: null,
                    build: { vpx: { sha256: null, version, known: null, family: 'unknown' }, vpinmame: null, cheat: null },
                } as never,
            });
            expect(reasons.length).toBeGreaterThan(0);
            expect(reasons.map(standardWords).join(' ')).not.toMatch(/runner|tournament|blessed/);
        }
    });
});

describe('who may appeal, and when', () => {
    it('only the score’s own player: for anyone else, and for no score at all, the same 404', async () => {
        const { id } = await play(5_000_000);
        const bundle = await getLogs();
        const other = await form(id, LEON);
        expect(other.status).toBe(404);
        expect(other.body).toEqual((await form('no-such-score', LEON)).body);
        expect((await send(id, { log_request_id: bundle }, LEON)).status).toBe(404);
        expect((await request(app).get(`/api/me/standings/appeals/${id}`)).status).toBe(401);
        const db = await getDatabase();
        expect((await db.get('SELECT shared_at FROM witness_log_requests WHERE id = ?', bundle)).shared_at).toBeNull();
    });

    it('only a score that fails the standard', async () => {
        const { id } = await play(4_000_000, { ini: STOCK });
        const res = await form(id);
        expect([res.status, res.body.code]).toEqual([409, 'PASSES']);
    });

    it('until 7 days after the game, to the second', async () => {
        const endedMs = Math.floor(Date.now() / 1000) * 1000 - 60_000;
        const { id } = await play(5_000_000, { endedMs });
        const bundle = await getLogs();
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(endedMs + 7 * DAY + 1000);
        expect((await form(id)).body.appeal_until).toBeNull();
        expect((await send(id, { log_request_id: bundle })).body.code).toBe('CLOSED');
        vi.setSystemTime(endedMs + 7 * DAY);
        expect((await form(id)).body.appeal_until).toBe(new Date(endedMs + 7 * DAY).toISOString());
        expect((await send(id, { log_request_id: bundle })).status).toBe(201);
    });

    it('counts the days from the game, not from a late arrival', async () => {
        const { id } = await play(5_000_000, { endedMs: Date.now() - 6 * DAY });
        const until = Date.parse((await form(id)).body.appeal_until);
        expect(until - Date.now()).toBeLessThan(DAY + 5000);
    });

    it('once: a second appeal is refused, after the decision too', async () => {
        const { id } = await play(5_000_000);
        const appealId = await appealed(id);
        const bundle = (await form(id)).body.bundle.id;
        expect((await send(id, { log_request_id: bundle })).body.code).toBe('ALREADY_APPEALED');
        expect((await decide(appealId, 'deny')).status).toBe(200);
        expect((await send(id, { log_request_id: bundle })).body.code).toBe('ALREADY_APPEALED');
        expect((await queue()).pending).toEqual([]);
    });

    it('a game that counted on two boards is one appeal', async () => {
        const { id } = await play(5_000_000);
        const db = await getDatabase();
        const copy = crypto.randomUUID();
        const columns = (await db.all<any[]>('PRAGMA table_info(global_scores)')).map(c => c.name).filter(n => n !== 'id').join(', ');
        await db.run(`INSERT INTO global_scores (id, ${columns}) SELECT ?, ${columns} FROM global_scores WHERE id = ?`, copy, id);
        await db.run('UPDATE global_scores SET origin_type = ? WHERE id = ?', 'game_room', copy);
        const ev = (await db.all<any[]>('PRAGMA table_info(witness_evidence)')).map(c => c.name).filter(n => n !== 'id' && n !== 'global_score_id').join(', ');
        await db.run(`INSERT INTO witness_evidence (global_score_id, ${ev}) SELECT ?, ${ev} FROM witness_evidence WHERE global_score_id = ?`, copy, id);
        await appealed(id);
        expect((await form(copy)).body.appeal).toMatchObject({ status: 'pending' });
        expect((await send(copy, { log_request_id: (await form(copy)).body.bundle.id })).body.code).toBe('ALREADY_APPEALED');
    });
});

describe('the log bundle', () => {
    it('is needed, and sending the appeal sends it to support with one message to the operator', async () => {
        const { id } = await play(5_000_000);
        let body = (await form(id)).body;
        expect(body).toMatchObject({ request: null, bundle: null, device: { id: DESKTOP, kind: 'pc', state: 'ok' } });
        expect((await send(id, { log_request_id: 'f'.repeat(32) })).body.code).toBe('LOGS_NEEDED');
        expect((await send(id, {})).status).toBe(400);

        const bundle = await getLogs();
        body = (await form(id)).body;
        expect(body.bundle).toMatchObject({ id: bundle, sharedAt: null });
        const res = await send(id, { log_request_id: bundle, note: '  New PC, default settings.  ' });
        expect(res.status).toBe(201);
        expect(res.body).toMatchObject({ score_id: id, appeal: { status: 'pending', reason: null }, appeal_until: null });
        await moment();
        expect(operator).toHaveBeenCalledTimes(1);
        expect(operator.mock.calls[0]![0]).toContain('Justina appealed');
        const db = await getDatabase();
        expect((await db.get('SELECT shared_at, shared_note FROM witness_log_requests WHERE id = ?', bundle)))
            .toMatchObject({ shared_at: expect.any(String), shared_note: 'New PC, default settings.' });
        expect((await db.get<any>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'witness_log_share'")).n).toBe(1);
        expect(await db.get("SELECT game_room_id, summary FROM activity_log WHERE event_type = 'standings_appeal'"))
            .toMatchObject({ game_room_id: null, summary: expect.not.stringContaining('Justina') });
    });

    it('already with support: the appeal uses it and keeps the note it was sent with', async () => {
        const { id } = await play(5_000_000);
        const bundle = await getLogs();
        await request(app).post(`/api/me/witness/log-requests/${bundle}/share`).set(auth(ME)).send({ note: 'first note' });
        expect((await send(id, { log_request_id: bundle, note: 'about the score' })).status).toBe(201);
        const db = await getDatabase();
        expect((await db.get('SELECT shared_note FROM witness_log_requests WHERE id = ?', bundle)).shared_note).toBe('first note');
        expect((await db.get<any>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'witness_log_share'")).n).toBe(1);
        expect((await queue()).pending[0]).toMatchObject({ note: 'about the score', logs: { id: bundle } });
    });

    it('one from before the game does not count', async () => {
        const bundle = await getLogs();
        const db = await getDatabase();
        const { id } = await play(5_000_000);
        await db.run("UPDATE witness_log_requests SET ready_at = datetime('now', '-1 hour') WHERE id = ?", bundle);
        const body = (await form(id)).body;
        expect(body.bundle).toBeNull();
        expect(body.request).toMatchObject({ id: bundle });
        expect((await send(id, { log_request_id: bundle })).body.code).toBe('LOGS_NEEDED');
    });

    it('another player’s bundle from the same device is neither shown nor accepted', async () => {
        const invite = await WitnessDevicePlayersService.createInvite(ME, DESKTOP);
        await WitnessDevicePlayersService.acceptInvite(LEON, invite.code);
        const { id } = await play(5_000_000);
        const db = await getDatabase();
        await db.run('UPDATE global_scores SET player_id = ?, submitted_by_user_id = ? WHERE id = ?', LEON, LEON, id);
        await db.run('UPDATE witness_evidence SET canonical_user_id = ? WHERE global_score_id = ?', LEON, id);
        const bundle = await getLogs(ME);
        const body = (await form(id, LEON)).body;
        expect(body).toMatchObject({ bundle: null, request: null, device: { state: 'not_owner', owners: ['Justina'] } });
        expect((await send(id, { log_request_id: bundle }, LEON)).body.code).toBe('LOGS_NEEDED');
        // ... and the device's owner, whose bundle it is, cannot appeal somebody else's score.
        expect((await send(id, { log_request_id: bundle }, ME)).status).toBe(404);
        expect((await db.get('SELECT shared_at FROM witness_log_requests WHERE id = ?', bundle)).shared_at).toBeNull();
    });

    it('a device unpaired since, and a score deleted since, are said plainly', async () => {
        const { id } = await play(5_000_000);
        await request(app).delete(`/api/me/witness/devices/${DESKTOP}`).set(auth(ME));
        expect((await form(id)).body.device).toMatchObject({ state: 'unpaired' });
        expect((await form(id)).body.bundle).toBeNull();
        await GlobalScoreService.softDelete(id, ME, 'test');
        expect((await form(id)).status).toBe(404);
    });

    it('a note over 500 characters is refused, not cut', async () => {
        const { id } = await play(5_000_000);
        const bundle = await getLogs();
        expect((await send(id, { log_request_id: bundle, note: 'x'.repeat(501) })).status).toBe(400);
        expect((await send(id, { log_request_id: bundle, note: 'x'.repeat(500) })).status).toBe(201);
    });
});

describe('the decision', () => {
    it('upheld: the score counts in Witness only, in the list and the breakdown, and the player is told why', async () => {
        const { id } = await play(5_000_000);
        const appealId = await appealed(id);
        expect(await witnessOnly()).toEqual([]);
        const db = await getDatabase();
        const before = await db.get('SELECT * FROM global_scores WHERE id = ?', id);
        notify.mockClear();

        expect((await decide(appealId, 'uphold')).status).toBe(200);
        expect(await witnessOnly()).toEqual([[ME, 10]]);
        const own = await breakdown(ME);
        expect(own.tables).toEqual([expect.objectContaining({ points: 10 })]);
        expect(own.not_verified).toEqual([]);
        expect((await myPlays())[0].standings.appeal).toMatchObject({ status: 'upheld', reason: 'The logs show the table’s own settings.' });
        expect(await db.get('SELECT * FROM global_scores WHERE id = ?', id)).toEqual(before);

        await moment();
        expect(notify).toHaveBeenCalledWith(expect.objectContaining({
            userId: ME, type: 'appealDecision', message: expect.stringContaining('The logs show the table’s own settings.'),
        }));
        expect((await db.get("SELECT actor, target_id FROM audit_log WHERE action = 'standings_appeal.decide'")))
            .toEqual({ actor: ADMIN, target_id: id });
        expect(await db.get("SELECT game_room_id FROM activity_log WHERE event_type = 'standings_appeal_decided'")).toEqual({ game_room_id: null });
    });

    it('denied: nothing changes but what the player reads', async () => {
        const { id } = await play(5_000_000);
        const appealId = await appealed(id);
        expect((await decide(appealId, 'deny', 'The physics were changed.')).status).toBe(200);
        expect(await witnessOnly()).toEqual([]);
        expect((await breakdown(ME)).not_verified[0]).toMatchObject({ appeal: { status: 'denied', reason: 'The physics were changed.' }, appeal_until: null });
    });

    it('is final, needs a reason, and is the operator’s alone', async () => {
        const { id } = await play(5_000_000);
        const appealId = await appealed(id);
        expect((await decide(appealId, 'uphold', '  ')).status).toBe(400);
        expect((await decide(appealId, 'maybe')).status).toBe(400);
        expect((await request(app).post(`/api/admin/standings/appeals/${appealId}/decision`).set(auth(ME)).send({ decision: 'uphold', reason: 'me' })).status).toBe(403);
        expect((await request(app).get('/api/admin/standings/appeals').set(auth(ME))).status).toBe(403);
        expect((await request(app).get('/api/admin/standings/appeals/pending-count').set(auth(ME))).status).toBe(403);
        expect((await request(app).get('/api/admin/standings/appeals')).status).toBe(401);
        expect((await decide(appealId, 'deny')).status).toBe(200);
        expect((await decide(appealId, 'uphold')).body.code).toBe('DECIDED');
        expect(await witnessOnly()).toEqual([]);
        expect((await decide(9999, 'deny')).status).toBe(404);
    });

    it('the queue names the player, the game, the checks and the bundle, and never a raw id', async () => {
        const { id } = await play(5_000_000);
        const appealId = await appealed(id, 'Please look');
        const { pending, decided } = await queue();
        expect(decided).toEqual([]);
        expect(pending).toEqual([expect.objectContaining({
            id: appealId, player: 'Justina', game: GAME, score: 5_000_000, note: 'Please look', passes_now: false, score_gone: false,
            logs: expect.objectContaining({ size_bytes: expect.any(Number) }),
        })]);
        expect(pending[0].evidence.checks.some((c: any) => c.rule === 'stock_physics' && c.status === 'fail')).toBe(true);
        expect(JSON.stringify(pending)).not.toContain(ME);
        expect((await request(app).get('/api/admin/standings/appeals/pending-count').set(auth(ADMIN, 'super_admin'))).body).toEqual({ count: 1 });
    });

    it('a score hidden meanwhile takes its appeal out of the queue, and restoring it brings it back', async () => {
        const { id } = await play(5_000_000);
        const appealId = await appealed(id);
        await GlobalScoreService.softDelete(id, ADMIN, 'test');
        expect((await queue()).pending).toEqual([]);
        expect((await decide(appealId, 'uphold')).body.code).toBe('SCORE_GONE');
        await GlobalScoreService.restore(id, ADMIN);
        expect((await queue()).pending).toHaveLength(1);
    });
});

describe('the appeal follows the score', () => {
    it('a really deleted score, or game, takes its appeal with it and clears the standings', async () => {
        const { id } = await play(5_000_000);
        expect((await decide(await appealed(id), 'uphold')).status).toBe(200);
        expect(await witnessOnly()).toHaveLength(1);
        await GlobalGameService.delete(gameId);
        const db = await getDatabase();
        expect(await db.all('SELECT * FROM standings_appeals')).toEqual([]);
        expect(await witnessOnly()).toEqual([]);
    });

    it('a login linked afterwards keeps the appeal with the player', async () => {
        const google = 'google:123';
        const { id } = await play(5_000_000);
        const db = await getDatabase();
        await appealed(id);
        await db.run('UPDATE global_scores SET player_id = ?, submitted_by_user_id = ? WHERE id = ?', google, google, id);
        await IdentityLinkService.createLink(google, ME, 'google');
        expect((await form(id)).body.appeal).toMatchObject({ status: 'pending' });
    });

    it('deleting the account ends a waiting appeal and takes the words out of a decided one', async () => {
        const first = await play(5_000_000);
        const second = await play(6_000_000, { endedMs: Date.now() - 600_000 });
        await decide(await appealed(first.id, 'my note'), 'uphold', 'about this player');
        await appealed(second.id, 'another note');
        await AccountDeletionService.anonymizeUser(ME, { actorUserId: ME } as never);
        const db = await getDatabase();
        expect(await db.all('SELECT global_score_id, status, note, decision_reason, log_request_id FROM standings_appeals')).toEqual([
            { global_score_id: first.id, status: 'upheld', note: null, decision_reason: null, log_request_id: null },
        ]);
        expect(await db.all('SELECT * FROM standings_flag_alerts')).toEqual([]);
        const shown = await queue();
        expect(shown.pending).toEqual([]);
        expect(JSON.stringify(shown)).not.toContain(ME);
    });
});

it('a tournament’s own verdict on the same play is not the standard’s', async () => {
    const roomId = await createTestRoom();
    const { id } = await play(5_000_000, { ini: STOCK });
    const db = await getDatabase();
    await db.run("UPDATE witness_evidence SET verdict = 'flagged', reasons = '[\"tournament says no\"]', game_room_id = ? WHERE global_score_id = ?", roomId, id);
    expect((await myPlays())[0].standings).toBeUndefined();
    expect((await form(id)).body.code).toBe('PASSES');
});
