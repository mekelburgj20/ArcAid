import { describe, it, expect, beforeEach } from 'vitest';
import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import { setupTestDb, createTestRoom } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { signToken } from '../api/auth.js';
import { ATTEMPTS_WITNESS_ONLY_MESSAGE, SANCTIONED_TYPED_REFUSED_MESSAGE } from '../services/EventSubmissionGate.js';
import { NOT_ON_ROSTER_MESSAGE } from '../services/TournamentEntryService.js';
import { GameRoomSettingsService } from '../services/GameRoomSettingsService.js';
import { RoomMembershipService } from '../services/RoomMembershipService.js';
import type { SubmitTargets } from '../services/SubmitTargetsService.js';

/**
 * B19 - `GET /api/rooms/:roomId/submit-targets`, the tables `/share` offers.
 *
 * The list must agree with what the submit routes do (a table it offers takes
 * the score, a table it refuses would have been refused), and it must say
 * nothing about a room the player may not see.
 */

const USER = '223456789012345678';
const MINUTE = 60_000;

const token = (discordId = USER) =>
    signToken({ role: 'player', gameRoomIds: [], discordId, username: 'Player' });

async function createTestApp() {
    await setupTestDb();
    const app = express();
    app.use(express.json());
    const { default: roomsRouter } = await import('../api/routes/rooms.js');
    app.use('/api/rooms', roomsRouter);
    return app;
}

async function addTable(roomId: string, name: string, tournament: Record<string, unknown> = {}, game: Record<string, unknown> = {}) {
    const db = await getDatabase();
    const insert = async (table: string, row: Record<string, unknown>) => {
        const keys = Object.keys(row);
        await db.run(
            `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`,
            ...Object.values(row) as never[],
        );
    };
    const tournamentId = crypto.randomUUID();
    const gameId = crypto.randomUUID();
    await insert('tournaments', {
        id: tournamentId, name: `${name} Cup`, type: 'WG', mode: 'pinball', cadence: '{}',
        is_active: 1, game_room_id: roomId, format: 'rotation', ...tournament,
    });
    await insert('games', {
        id: gameId, tournament_id: tournamentId, name, status: 'ACTIVE', game_room_id: roomId,
        start_date: new Date(Date.now() - 60 * MINUTE).toISOString(), ...game,
    });
    return { tournamentId, gameId };
}

describe('GET /:roomId/submit-targets', () => {
    let app: express.Express;
    let roomId: string;
    const read = async (auth = token(), room = roomId) =>
        request(app).get(`/api/rooms/${room}/submit-targets`).set('Authorization', `Bearer ${auth}`);
    const byName = async () => {
        const res = await read();
        expect(res.status).toBe(200);
        return new Map((res.body as SubmitTargets).tables.map(t => [t.gameName, t]));
    };

    beforeEach(async () => {
        app = await createTestApp();
        roomId = await createTestRoom('targets-room', 'Targets');
    });

    it('needs a signed-in player', async () => {
        expect((await request(app).get(`/api/rooms/${roomId}/submit-targets`)).status).toBe(401);
    });

    it('offers an open table, with what the page draws', async () => {
        const { gameId, tournamentId } = await addTable(roomId, 'Bad Cats');
        const res = await read();
        expect(res.status).toBe(200);
        expect(res.body.requirePhoto).toBe(false);
        expect(res.body.blocked).toBeNull();
        expect(res.body.tables).toEqual([expect.objectContaining({
            gameId, tournamentId, gameName: 'Bad Cats', tournamentName: 'Bad Cats Cup', takesTyped: true, reason: null,
        })]);
    });

    it('offers a paused tournament (a pause still takes scores) and leaves a closed table out', async () => {
        await addTable(roomId, 'Paused', { is_active: 0 });
        await addTable(roomId, 'Closed', {}, { status: 'COMPLETED', end_date: new Date().toISOString() });
        const tables = await byName();
        expect(tables.get('Paused')?.takesTyped).toBe(true);
        expect(tables.has('Closed')).toBe(false);
    });

    it('says why Limited attempts and invite-only tables take no typed score', async () => {
        await addTable(roomId, 'Limited', { max_attempts: 3 });
        await addTable(roomId, 'Invited', { entry_mode: 'invited' });
        const tables = await byName();
        expect(tables.get('Limited')).toMatchObject({ takesTyped: false, reason: ATTEMPTS_WITNESS_ONLY_MESSAGE });
        expect(tables.get('Invited')).toMatchObject({ takesTyped: false, reason: NOT_ON_ROSTER_MESSAGE });
    });

    it('W146: says why a Sanctioned table takes no typed score, and agrees with the submit route', async () => {
        const { gameId } = await addTable(roomId, 'Sanctioned', { integrity_mode: 'sanctioned' });
        await (await getDatabase()).run(
            `INSERT INTO global_games (id, name, type, platforms, status) VALUES ('gg-s', 'Sanctioned', 'pinball', '["real","vpx"]', 'approved')`);
        expect((await byName()).get('Sanctioned')).toMatchObject({ takesTyped: false, reason: SANCTIONED_TYPED_REFUSED_MESSAGE });
        const res = await request(app).post(`/api/rooms/${roomId}/submit-score/Sanctioned`)
            .set('Authorization', `Bearer ${token()}`)
            .field('score', '100').field('engine', 'real').field('device', 'real_cabinet').field('gameId', gameId);
        expect(res.status).toBe(409);
        expect(res.body).toEqual({ error: SANCTIONED_TYPED_REFUSED_MESSAGE, code: 'SANCTIONED_TYPED_REFUSED' });
    });

    it('agrees with the submit route about a Limited table', async () => {
        const { gameId } = await addTable(roomId, 'Limited', { max_attempts: 3 });
        const reason = (await byName()).get('Limited')!.reason;
        const res = await request(app).post(`/api/rooms/${roomId}/submit-score/Limited`)
            .set('Authorization', `Bearer ${token()}`)
            .field('score', '100').field('engine', 'vpx').field('device', 'pc').field('gameId', gameId);
        expect(res.status).toBe(409);
        expect(res.body.error).toBe(reason);
    });

    it('points away from a card whose name a live event round answers for', async () => {
        await addTable(roomId, 'Twice');
        const round = await addTable(roomId, 'Twice', {
            name: 'Stream Night', format: 'event', checkin_required: 0, cadence: '{"timezone":"UTC"}',
            start_date: new Date(Date.now() - 30 * MINUTE).toISOString(),
            end_date: new Date(Date.now() + 30 * MINUTE).toISOString(),
        }, {
            round_no: 1,
            scheduled_start_at: new Date(Date.now() - 30 * MINUTE).toISOString(),
            scheduled_end_at: new Date(Date.now() + 30 * MINUTE).toISOString(),
        });
        const tables = (await read()).body.tables as SubmitTargets['tables'];
        expect(tables).toHaveLength(2);
        expect(tables.find(t => t.gameId === round.gameId)?.takesTyped).toBe(true);
        expect(tables.find(t => t.gameId !== round.gameId)).toMatchObject({ takesTyped: false });
    });

    it('carries the room photo rule', async () => {
        await GameRoomSettingsService.set(roomId, 'REQUIRE_SCORE_PHOTO', 'true');
        expect((await read()).body.requirePhoto).toBe(true);
    });

    it('answers an approval room to its members only', async () => {
        await addTable(roomId, 'Secret');
        await GameRoomSettingsService.set(roomId, 'JOIN_POLICY', 'approval');
        const outside = await read();
        expect(outside.status).toBe(403);
        expect(JSON.stringify(outside.body)).not.toContain('Secret');

        await RoomMembershipService.addMember(USER, roomId, 'self_join');
        const inside = await read();
        expect(inside.status).toBe(200);
        expect(inside.body.tables).toHaveLength(1);
        expect(inside.body.blocked).toBeNull();
    });

    it('tells a non-member of a Discord-role room to join first', async () => {
        await addTable(roomId, 'Role Table');
        await GameRoomSettingsService.set(roomId, 'JOIN_POLICY', 'discord_role');
        const res = await read();
        expect(res.status).toBe(200);
        expect(res.body.blocked).toContain('Join Targets first');
    });
});
