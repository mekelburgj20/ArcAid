import { describe, it, expect, beforeEach } from 'vitest';
import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import { setupTestDb, createTestRoom, seedCatalogueGames } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { signToken } from '../api/auth.js';

/**
 * W131.4 (ADR 0045, docs/shared-device-plan.md §6) - moving a play on a shared
 * Witness device to the player who really played it. Either side asks, the
 * other agrees; the play lands for the receiver through the ingest and leaves
 * the giver through the delete path (tombstoned for the giver); refused in a
 * Limited-attempts or Sanctioned tournament and once the card has closed.
 */
const WIFE = '111111111111111111';
const HUSBAND = '222222222222222222';
const STRANGER = '333333333333333333';
const CAB = 'cab-family-moves';
const MINUTE = 60_000;

let app: express.Express;
let token: string;
let roomId: string;
let gameId: string;
let tournamentId: string;

const bearer = (id: string) => `Bearer ${signToken({ role: 'player', gameRoomIds: [], discordId: id, username: id })}`;

async function svc() {
    const { WitnessService } = await import('../services/WitnessService.js');
    const { WitnessDevicePlayersService } = await import('../services/WitnessDevicePlayersService.js');
    const { VpxScoreIngestService } = await import('../services/VpxScoreIngestService.js');
    const { WitnessPlayMoveService } = await import('../services/WitnessPlayMoveService.js');
    return { W: WitnessService, P: WitnessDevicePlayersService, V: VpxScoreIngestService, M: WitnessPlayMoveService };
}

beforeEach(async () => {
    await setupTestDb();
    app = express();
    app.use(express.json());
    const { default: globalRouter } = await import('../api/routes/global.js');
    app.use('/api', globalRouter);
    const { W, P } = await svc();
    const { code } = await W.createPairingCode(WIFE);
    token = (await W.redeemPairingCode(code, CAB, null, 'atgames')).token;
    await request(app).get('/api/witness/heartbeat').query({ device: CAB, token, clock_offset: '0' });
    const invite = await P.createInvite(WIFE, CAB);
    await P.acceptInvite(HUSBAND, invite.code);
    const db = await getDatabase();
    await db.run(
        `UPDATE witness_device_players SET added_at = datetime('now', '-1 day') WHERE device_id = ?`, CAB,
    );
    roomId = await createTestRoom();
    for (const u of [WIFE, HUSBAND]) {
        await db.run(`INSERT OR IGNORE INTO room_members (user_id, room_id, source) VALUES (?, ?, 'submission')`, u, roomId);
    }
    tournamentId = crypto.randomUUID();
    await db.run(
        `INSERT INTO tournaments (id, name, type, mode, cadence, is_active, game_room_id, format)
         VALUES (?, 'Weekly', 'WG', 'pinball', '{}', 1, ?, 'rotation')`,
        tournamentId, roomId,
    );
    gameId = crypto.randomUUID();
    await db.run(
        `INSERT INTO games (id, tournament_id, name, status, game_room_id, start_date) VALUES (?, ?, 'Bad Cats', 'ACTIVE', ?, ?)`,
        gameId, tournamentId, roomId, new Date(Date.now() - 60 * MINUTE).toISOString(),
    );
    await seedCatalogueGames('Bad Cats', 'Medieval Madness');
});

/** A play the cabinet credited to `userId`; returns one of its trail row ids. */
async function play(userId: string, score: number, table = 'Bad Cats (Williams 1989)', endedAgoSec = 120): Promise<number> {
    const { W, V } = await svc();
    const endedTs = Math.floor(Date.now() / 1000) - endedAgoSec;
    const result = await V.ingest({
        canonicalUserId: userId, tableName: table, rom: null, slug: null, score,
        startedTs: endedTs - 300, endedTs, durationSec: 300, reason: 'game_over',
        target: await W.getDeviceTarget(CAB, userId), deviceId: CAB, deviceType: 'atgames',
    });
    expect(['ingested', 'global']).toContain(result.status);
    const db = await getDatabase();
    return (await db.get<{ id: number }>(
        'SELECT MAX(id) AS id FROM witness_evidence WHERE device_id = ? AND canonical_user_id = ? AND score = ?', CAB, userId, score,
    ))!.id;
}

async function boardRows() {
    const db = await getDatabase();
    return db.all<Array<{ submitted_by_user_id: string; score: number }>>(
        `SELECT submitted_by_user_id, score FROM score_history WHERE game_id = ? AND source = 'vpx' ORDER BY id`, gameId,
    );
}

describe('W131.4 moving plays between players on a shared device', () => {
    it('"That was me": he asks, she agrees, the play leaves her board and lands on his', async () => {
        const id = await play(WIFE, 8_000_000);
        expect(await boardRows()).toEqual([{ submitted_by_user_id: WIFE, score: 8_000_000 }]);

        const asked = await request(app).post(`/api/me/witness/devices/${CAB}/moves`)
            .set('Authorization', bearer(HUSBAND)).send({ plays: [id] });
        expect(asked.status).toBe(200);
        const moveId = asked.body.move.id as number;
        expect(asked.body.move).toMatchObject({ status: 'pending', byYou: true, answerByYou: false, toYou: true });

        // The play stays where it is until she agrees.
        expect(await boardRows()).toHaveLength(1);
        const list = await request(app).get('/api/me/witness/moves').set('Authorization', bearer(WIFE));
        expect(list.body.incoming).toHaveLength(1);
        expect(list.body.incoming[0].plays[0].preview.counts[0]).toMatchObject({ gameName: 'Bad Cats', tournamentName: 'Weekly' });
        const devicePlays = await request(app).get(`/api/me/witness/devices/${CAB}/plays`).set('Authorization', bearer(WIFE));
        expect(devicePlays.body.sittings[0].plays[0].pending).toMatchObject({ moveId, waitingForYou: true, byYou: false });
        expect(devicePlays.body.people.map((p: { userId: string }) => p.userId).sort()).toEqual([WIFE, HUSBAND].sort());

        // He cannot agree to his own request.
        const self = await request(app).post(`/api/me/witness/moves/${moveId}/accept`).set('Authorization', bearer(HUSBAND));
        expect(self.status).toBe(403);
        const stranger = await request(app).post(`/api/me/witness/moves/${moveId}/accept`).set('Authorization', bearer(STRANGER));
        expect(stranger.status).toBe(404);

        const ok = await request(app).post(`/api/me/witness/moves/${moveId}/accept`).set('Authorization', bearer(WIFE));
        expect(ok.status).toBe(200);
        expect(ok.body.move.status).toBe('accepted');

        expect(await boardRows()).toEqual([{ submitted_by_user_id: HUSBAND, score: 8_000_000 }]);
        const db = await getDatabase();
        const subs = await db.all<Array<{ submitted_by_user_id: string }>>('SELECT submitted_by_user_id FROM submissions WHERE game_id = ?', gameId);
        expect(subs.map(s => s.submitted_by_user_id)).toEqual([HUSBAND]);
        const globals = await db.all<Array<{ player_id: string; deleted_at: string | null }>>(
            'SELECT player_id, deleted_at FROM global_scores WHERE score = 8000000 ORDER BY submitted_at',
        );
        expect(globals.filter(g => !g.deleted_at).map(g => g.player_id)).toEqual([HUSBAND]);
        const trail = await db.all<Array<{ canonical_user_id: string; moved_to_move_id: number | null; moved_from_move_id: number | null }>>(
            'SELECT canonical_user_id, moved_to_move_id, moved_from_move_id FROM witness_evidence WHERE score = 8000000 ORDER BY id',
        );
        expect(trail.filter(t => t.canonical_user_id === WIFE).every(t => t.moved_to_move_id === moveId)).toBe(true);
        expect(trail.filter(t => t.canonical_user_id === HUSBAND).every(t => t.moved_from_move_id === moveId)).toBe(true);

        // Her list says where it went; his says where it came from.
        const hers = await request(app).get('/api/me/witness/plays').set('Authorization', bearer(WIFE));
        expect(hers.body[0].destinations).toEqual([expect.objectContaining({ status: 'moved' })]);
        expect(hers.body[0].moved).toMatchObject({ direction: 'out' });
        const after = await request(app).get(`/api/me/witness/devices/${CAB}/plays`).set('Authorization', bearer(WIFE));
        const all = after.body.sittings.flatMap((s: { plays: unknown[] }) => s.plays) as Array<{ userId: string; moved: { direction: string } | null }>;
        expect(all).toHaveLength(1);
        expect(all[0]).toMatchObject({ userId: HUSBAND, moved: { direction: 'in' } });

        // A cabinet replay of the play cannot bring it back to her.
        const { W, V } = await svc();
        const row = (await db.get<{ played_at: string }>('SELECT played_at FROM witness_evidence WHERE id = ?', id))!;
        const endedTs = Math.floor(Date.parse(`${row.played_at.replace(' ', 'T')}Z`) / 1000);
        const replay = await V.ingest({
            canonicalUserId: WIFE, tableName: 'Bad Cats (Williams 1989)', rom: null, slug: null, score: 8_000_000,
            startedTs: endedTs - 300, endedTs, durationSec: 300, reason: 'game_over',
            target: await W.getDeviceTarget(CAB, WIFE), deviceId: CAB, deviceType: 'atgames',
        });
        expect(replay.status).toBe('suppressed');
        expect(await boardRows()).toEqual([{ submitted_by_user_id: HUSBAND, score: 8_000_000 }]);

        // Moved once is final.
        const hisId = (await db.get<{ id: number }>(
            'SELECT MAX(id) AS id FROM witness_evidence WHERE canonical_user_id = ? AND score = 8000000', HUSBAND,
        ))!.id;
        const back = await request(app).post(`/api/me/witness/devices/${CAB}/moves`)
            .set('Authorization', bearer(HUSBAND)).send({ plays: [hisId], toUserId: WIFE });
        expect(back.status).toBe(409);
        expect(back.body.error).toMatch(/already moved once/);
    });

    it('"Not me": she gives a play away, he declines, it stays hers; she can ask again', async () => {
        const id = await play(WIFE, 5_000_000);
        const noTarget = await request(app).post(`/api/me/witness/devices/${CAB}/moves`)
            .set('Authorization', bearer(WIFE)).send({ plays: [id] });
        expect(noTarget.status).toBe(400);

        const asked = await request(app).post(`/api/me/witness/devices/${CAB}/moves`)
            .set('Authorization', bearer(WIFE)).send({ plays: [id], toUserId: HUSBAND });
        expect(asked.status).toBe(200);
        // A pending request holds the play.
        const again = await request(app).post(`/api/me/witness/devices/${CAB}/moves`)
            .set('Authorization', bearer(HUSBAND)).send({ plays: [id] });
        expect(again.status).toBe(409);
        expect(again.body.error).toMatch(/already holds/);

        const no = await request(app).post(`/api/me/witness/moves/${asked.body.move.id}/decline`).set('Authorization', bearer(HUSBAND));
        expect(no.status).toBe(200);
        expect(no.body.move.status).toBe('declined');
        expect(await boardRows()).toEqual([{ submitted_by_user_id: WIFE, score: 5_000_000 }]);

        const retry = await request(app).post(`/api/me/witness/devices/${CAB}/moves`)
            .set('Authorization', bearer(WIFE)).send({ plays: [id], toUserId: HUSBAND });
        expect(retry.status).toBe(200);
        const cancel = await request(app).post(`/api/me/witness/moves/${retry.body.move.id}/cancel`).set('Authorization', bearer(HUSBAND));
        expect(cancel.status).toBe(403);
        const cancelled = await request(app).post(`/api/me/witness/moves/${retry.body.move.id}/cancel`).set('Authorization', bearer(WIFE));
        expect(cancelled.body.move.status).toBe('cancelled');
    });

    it('a run of plays moves as a whole; a Global-only play moves too', async () => {
        const a = await play(WIFE, 1_000_000);
        const b = await play(WIFE, 2_000_000, 'Medieval Madness', 60);
        const asked = await request(app).post(`/api/me/witness/devices/${CAB}/moves`)
            .set('Authorization', bearer(HUSBAND)).send({ plays: [a, b] });
        expect(asked.status).toBe(200);
        expect(asked.body.move.plays).toHaveLength(2);
        const ok = await request(app).post(`/api/me/witness/moves/${asked.body.move.id}/accept`).set('Authorization', bearer(WIFE));
        expect(ok.body.move.status).toBe('accepted');
        const db = await getDatabase();
        const live = await db.all<Array<{ player_id: string; score: number }>>(
            'SELECT player_id, score FROM global_scores WHERE deleted_at IS NULL ORDER BY score',
        );
        expect(live).toEqual([{ player_id: HUSBAND, score: 1_000_000 }, { player_id: HUSBAND, score: 2_000_000 }]);
    });

    it('W107: moving a repeat leaves the Global row an earlier play wrote', async () => {
        const db = await getDatabase();
        await play(WIFE, 2_000_000, 'Medieval Madness', 3000);
        await db.run(`UPDATE global_scores SET submitted_at = '2020-01-01T00:00:00.000Z'`);
        const { W, V } = await svc();
        const endedTs = Math.floor(Date.now() / 1000) - 60;
        const again = await V.ingest({
            canonicalUserId: WIFE, tableName: 'Medieval Madness', rom: null, slug: null, score: 2_000_000,
            startedTs: endedTs - 300, endedTs, durationSec: 300, reason: 'game_over',
            target: await W.getDeviceTarget(CAB, WIFE), deviceId: CAB, deviceType: 'atgames',
        });
        expect(again.status).toBe('global_duplicate');
        const repeat = await db.get<{ id: number }>(`SELECT id FROM witness_evidence WHERE outcome = 'global_duplicate'`);
        const asked = await request(app).post(`/api/me/witness/devices/${CAB}/moves`)
            .set('Authorization', bearer(HUSBAND)).send({ plays: [repeat!.id] });
        const ok = await request(app).post(`/api/me/witness/moves/${asked.body.move.id}/accept`).set('Authorization', bearer(WIFE));
        expect(ok.body.move.status).toBe('accepted');
        const live = await db.all<Array<{ player_id: string }>>('SELECT player_id FROM global_scores WHERE deleted_at IS NULL');
        expect(live.map(r => r.player_id).sort()).toEqual([WIFE, HUSBAND].sort());
    });

    it('refused in a Limited-attempts or Sanctioned tournament, and once the card has closed', async () => {
        const id = await play(WIFE, 3_000_000);
        const db = await getDatabase();
        await db.run('UPDATE tournaments SET max_attempts = 3 WHERE id = ?', tournamentId);
        const limited = await request(app).post(`/api/me/witness/devices/${CAB}/moves`)
            .set('Authorization', bearer(HUSBAND)).send({ plays: [id] });
        expect(limited.status).toBe(409);
        expect(limited.body.error).toMatch(/Limited-attempts/);

        await db.run(`UPDATE tournaments SET max_attempts = NULL, integrity_mode = 'sanctioned' WHERE id = ?`, tournamentId);
        const sanctioned = await request(app).post(`/api/me/witness/devices/${CAB}/moves`)
            .set('Authorization', bearer(HUSBAND)).send({ plays: [id] });
        expect(sanctioned.status).toBe(409);

        await db.run(`UPDATE tournaments SET integrity_mode = 'open' WHERE id = ?`, tournamentId);
        const asked = await request(app).post(`/api/me/witness/devices/${CAB}/moves`)
            .set('Authorization', bearer(HUSBAND)).send({ plays: [id] });
        expect(asked.status).toBe(200);
        // The card closes before she answers: the request expires.
        await db.run(`UPDATE games SET status = 'COMPLETED' WHERE id = ?`, gameId);
        const late = await request(app).post(`/api/me/witness/moves/${asked.body.move.id}/accept`).set('Authorization', bearer(WIFE));
        expect(late.status).toBe(409);
        const row = await db.get<{ status: string }>('SELECT status FROM witness_play_moves WHERE id = ?', asked.body.move.id);
        expect(row!.status).toBe('expired');
        expect(await boardRows()).toEqual([{ submitted_by_user_id: WIFE, score: 3_000_000 }]);
    });

    it('a request nobody answers expires after 7 days', async () => {
        const id = await play(WIFE, 4_000_000);
        const asked = await request(app).post(`/api/me/witness/devices/${CAB}/moves`)
            .set('Authorization', bearer(HUSBAND)).send({ plays: [id] });
        const db = await getDatabase();
        await db.run(`UPDATE witness_play_moves SET created_at = datetime('now', '-8 days') WHERE id = ?`, asked.body.move.id);
        const { M } = await svc();
        expect(await M.expireDue()).toBe(1);
        const list = await request(app).get('/api/me/witness/moves').set('Authorization', bearer(HUSBAND));
        expect(list.body.outgoing).toHaveLength(0);
        expect(list.body.recent[0]).toMatchObject({ status: 'expired' });
        const activity = await db.all<Array<{ event_type: string }>>(
            `SELECT event_type FROM activity_log WHERE event_type LIKE 'play_move_%' ORDER BY id`,
        );
        expect(activity.map(a => a.event_type)).toEqual(['play_move_requested', 'play_move_expired']);
    });

    it('a player who joined after the game cannot be given it; a stranger cannot ask', async () => {
        const id = await play(WIFE, 6_000_000);
        const db = await getDatabase();
        await db.run(
            `UPDATE witness_device_players SET added_at = datetime('now', '+1 minute') WHERE device_id = ? AND canonical_user_id = ?`,
            CAB, HUSBAND,
        );
        const late = await request(app).post(`/api/me/witness/devices/${CAB}/moves`)
            .set('Authorization', bearer(HUSBAND)).send({ plays: [id] });
        expect(late.status).toBe(409);
        expect(late.body.error).toMatch(/before the player it would go to joined/);
        const stranger = await request(app).post(`/api/me/witness/devices/${CAB}/moves`)
            .set('Authorization', bearer(STRANGER)).send({ plays: [id] });
        expect(stranger.status).toBe(404);
    });
});

/**
 * B1 (ADR 0054) - a play that also counts in another tournament ("Also count",
 * a row with no trail row of its own) moves as one play: its copy leaves the
 * giver too, and the giver's tombstone never stops the play landing for the
 * receiver.
 */
describe('B1: moving a play that counts in two tournaments', () => {
    it('removes the giver\'s copy in the other tournament as well', async () => {
        const db = await getDatabase();
        const id = await play(WIFE, 8_000_000);
        const first = (await db.get<{ id: number; created_at: string }>(
            `SELECT id, created_at FROM score_history WHERE game_id = ? AND source = 'vpx'`, gameId))!;
        // A second tournament running the table, and an "Also count" copy there.
        const monthly = crypto.randomUUID();
        await db.run(
            `INSERT INTO tournaments (id, name, type, mode, cadence, is_active, game_room_id, format)
             VALUES (?, 'Monthly', 'WG', 'pinball', '{}', 1, ?, 'rotation')`, monthly, roomId);
        const monthlyGame = crypto.randomUUID();
        await db.run(
            `INSERT INTO games (id, tournament_id, name, status, game_room_id, start_date) VALUES (?, ?, 'Bad Cats', 'ACTIVE', ?, ?)`,
            monthlyGame, monthly, roomId, new Date(Date.now() - 60 * MINUTE).toISOString(),
        );
        const { V } = await svc();
        const copy = await V.writeBoardRow({
            canonicalUserId: WIFE,
            target: { id: monthlyGame, name: 'Bad Cats', game_room_id: roomId, tournament_id: monthly },
            score: 8_000_000, playedAt: first.created_at, samePlayOf: first.id,
            provenance: { platform: 'vpx', engine: 'vpx', device: 'atgames' },
        });
        expect(copy.id).not.toBeNull();

        const asked = await request(app).post(`/api/me/witness/devices/${CAB}/moves`)
            .set('Authorization', bearer(HUSBAND)).send({ plays: [id] });
        const ok = await request(app).post(`/api/me/witness/moves/${asked.body.move.id}/accept`).set('Authorization', bearer(WIFE));
        expect(ok.status).toBe(200);

        const hers = await db.all(`SELECT id FROM score_history WHERE submitted_by_user_id = ? AND score = 8000000`, WIFE);
        expect(hers).toHaveLength(0);
        // It landed for him (the giver's tombstones are hers, not his).
        const his = await db.all<Array<{ game_id: string }>>(
            `SELECT game_id FROM score_history WHERE submitted_by_user_id = ? AND score = 8000000`, HUSBAND);
        expect(his.map(r => r.game_id)).toContain(gameId);
    });
});
