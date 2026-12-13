import { describe, it, expect, beforeEach, vi } from 'vitest';
import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import { setupTestDb, createTestRoom, seedCatalogueGames } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { signToken } from '../api/auth.js';
import { drainBackgroundTasks } from '../utils/backgroundTasks.js';
import * as websocket from '../api/websocket.js';

/**
 * W107 (owner 2026-12-13) - a Witness play that falls through to Global from a
 * player who turned sharing off is saved privately: only they see it, and they
 * can post it later. Posting a Nowhere game to Global by hand is their choice
 * for that score and wins.
 */
const USER = '123456789012345678';
const CABINET = 'fp-device-uuid-w107';
const DESKTOP = 'castcade-w107';
const auth = `Bearer ${signToken({ role: 'player', gameRoomIds: [], discordId: USER, username: USER })}`;
const nowSec = () => Math.floor(Date.now() / 1000);

let app: express.Express;
let roomId: string;
const tokens: Record<string, string> = {};

async function share(on: boolean) {
    const { PreferencesService } = await import('../services/PreferencesService.js');
    await PreferencesService.setShareToGlobal(USER, on);
}

const report = (score: number, extra: Record<string, unknown> = {}, device = CABINET) => {
    const ended = (extra.ended as number | undefined) ?? nowSec() - 60;
    return request(app).get('/api/witness/score').query({
        device, token: tokens[device], table: 'Bad Cats (Williams 1989)', rom: 'bcats_l5', slug: 'vpx-badcats',
        score, started: ended - 300, ended, dur: 300, reason: 'game_over', ...extra,
    });
};
const rows = async (score: number) => (await getDatabase()).all<Array<{ id: string; exclude_from_global: number; global_game_id: string }>>(
    'SELECT id, exclude_from_global, global_game_id FROM global_scores WHERE score = ? ORDER BY rowid', score);
const plays = async () => (await request(app).get('/api/me/witness/plays').set('Authorization', auth)).body as Array<{
    score: number; destinations: Array<{ status: string; keptPrivate?: boolean }>; privatePlay?: { id: number };
}>;
const publicBoard = async (globalGameId: string) => {
    const { GlobalLeaderboardService } = await import('../services/GlobalLeaderboardService.js');
    return (await GlobalLeaderboardService.getForGame(globalGameId)).map(r => r.score);
};
/** Every stored Global row is old, so a resend is told apart only by its play time. */
const ageGlobalRows = async () =>
    (await getDatabase()).run(`UPDATE global_scores SET submitted_at = '2020-01-01T00:00:00.000Z'`);

async function limitedTable() {
    const db = await getDatabase();
    const tournamentId = crypto.randomUUID();
    await db.run(
        `INSERT INTO tournaments (id, name, type, mode, cadence, is_active, game_room_id, format, max_attempts)
         VALUES (?, 'Limited', 'WG', 'pinball', '{}', 1, ?, 'rotation', 1)`, tournamentId, roomId);
    await db.run(
        `INSERT INTO games (id, tournament_id, name, status, game_room_id, start_date) VALUES (?, ?, 'Bad Cats', 'ACTIVE', ?, ?)`,
        crypto.randomUUID(), tournamentId, roomId, new Date(Date.now() - 24 * 3_600_000).toISOString());
}

beforeEach(async () => {
    await setupTestDb();
    app = express();
    app.use(express.json());
    const { default: globalRouter } = await import('../api/routes/global.js');
    app.use('/api', globalRouter);
    roomId = await createTestRoom();
    const db = await getDatabase();
    await db.run(`INSERT INTO room_members (user_id, room_id, source) VALUES (?, ?, 'submission')`, USER, roomId);
    const { WitnessService } = await import('../services/WitnessService.js');
    for (const [device, type] of [[CABINET, 'atgames'], [DESKTOP, 'desktop']] as const) {
        const { code } = await WitnessService.createPairingCode(USER);
        tokens[device] = (await WitnessService.redeemPairingCode(code, device, null, type)).token;
    }
    await seedCatalogueGames('Bad Cats');
}, 30_000);

describe('W107: the Global fall-through honours the player\'s sharing setting', () => {
    it('sharing on: public, as before, and no extra field on the wire', async () => {
        const res = await report(1000);
        expect(res.body).toMatchObject({ ok: true, status: 'global' });
        expect(res.body.globalPrivate).toBeUndefined();
        const [row] = await rows(1000);
        expect(row).toMatchObject({ exclude_from_global: 0 });
        expect(await publicBoard(row!.global_game_id)).toEqual([1000]);
        expect((await plays())[0]!.destinations[0]!.keptPrivate).toBeUndefined();
    });

    it('sharing off: saved privately, the same status word, nothing public or announced', async () => {
        const emitted = vi.spyOn(websocket, 'emitScoreNewGlobal');
        await share(false);
        const res = await report(2000);
        expect(res.body).toMatchObject({ ok: true, status: 'global', globalPrivate: true });
        const [row] = await rows(2000);
        expect(row).toMatchObject({ exclude_from_global: 1 });
        expect(await publicBoard(row!.global_game_id)).toEqual([]);

        await drainBackgroundTasks();
        expect(emitted).not.toHaveBeenCalled();
        emitted.mockRestore();
        const db = await getDatabase();
        const activity = await db.all<Array<{ summary: string }>>(`SELECT summary FROM activity_log WHERE score = 2000`);
        expect(activity.length).toBeGreaterThan(0);
        for (const a of activity) expect(a.summary).toMatch(/saved privately/);
    });

    it('the player\'s list says it is private until they post it, read from the same row', async () => {
        await share(false);
        await report(2000);
        expect((await plays())[0]!.destinations).toMatchObject([{ status: 'global', keptPrivate: true }]);

        const { GlobalScoreService } = await import('../services/GlobalScoreService.js');
        const scores = await GlobalScoreService.listPrivateForPlayer(USER);
        expect(scores).toMatchObject([{ score: 2000 }]);
        expect(await GlobalScoreService.setShareToGlobal({ scoreId: scores[0]!.id, viewerId: USER, share: true })).toMatchObject({ ok: true });
        expect((await plays())[0]!.destinations[0]!.keptPrivate).toBeUndefined();
    });

    it('a resend and the same score played again add no row and stay private', async () => {
        await share(false);
        const ended = nowSec() - 60;
        await report(2000, { ended });
        expect((await report(2000, { ended })).body).toMatchObject({ status: 'global', globalPrivate: true });
        await ageGlobalRows();
        expect((await report(2000, { ended: ended - 4000 })).body).toMatchObject({ globalPrivate: true });
        expect(await rows(2000)).toHaveLength(1);
        expect((await plays()).map(p => p.destinations.every(d => d.keptPrivate))).toEqual([true, true]);
    });

    it('a refused play keeps its fallback word, says it is private, and the list shows both', async () => {
        await share(false);
        await limitedTable();
        const res = await report(3000, {}, DESKTOP);
        expect(res.body).toMatchObject({ status: 'not_sanctioned', fallback: 'global', globalPrivate: true });
        expect(await rows(3000)).toMatchObject([{ exclude_from_global: 1 }]);
        expect((await plays())[0]!.destinations).toMatchObject([{ status: 'not_counted' }, { status: 'global', keptPrivate: true }]);
    });
});

describe('W107: posting a Nowhere game to Global by hand wins over the setting', () => {
    /** Play a game on Nowhere and return its private id. */
    async function heldPlay(score: number): Promise<number> {
        await request(app).patch(`/api/me/witness/devices/${CABINET}`).set('Authorization', auth).send({ nowhere: true });
        const db = await getDatabase();
        await db.run('UPDATE witness_nowhere_periods SET started_ts = ?', nowSec() - 7200);
        await report(score);
        return (await plays()).find(p => p.privatePlay)!.privatePlay!.id;
    }
    const post = (id: number) =>
        request(app).post(`/api/me/witness/private-plays/${id}/post`).set('Authorization', auth).send({ global: true });

    it('is public', async () => {
        await share(false);
        expect((await post(await heldPlay(5000))).status).toBe(200);
        const [row] = await rows(5000);
        expect(row).toMatchObject({ exclude_from_global: 0 });
        expect(await publicBoard(row!.global_game_id)).toEqual([5000]);
    });

    it('makes the same score public when it was already saved privately, without a second row', async () => {
        await share(false);
        await report(5000, { ended: nowSec() - 9000 });
        expect(await rows(5000)).toMatchObject([{ exclude_from_global: 1 }]);
        expect((await post(await heldPlay(5000))).status).toBe(200);
        expect(await rows(5000)).toMatchObject([{ exclude_from_global: 0 }]);
    });
});
