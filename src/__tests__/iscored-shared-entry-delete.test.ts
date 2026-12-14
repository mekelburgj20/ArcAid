import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import { setupTestDb, createTestRoom, createTestTournament } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { signToken } from '../api/auth.js';
import { GameRoomSettingsService } from '../services/GameRoomSettingsService.js';
import { IScoredSessionRegistry } from '../engine/IScoredSessionRegistry.js';
import { TournamentEngine } from '../engine/TournamentEngine.js';
import { unpinGameFromScoreboard } from '../engine/gameCreation.js';
import type { IScoredClient } from '../engine/IScoredClient.js';

/** F15: one iScored entry can carry two Arcaid games; no delete path may take it from the one still in play. */

let deleteGame: ReturnType<typeof vi.fn>;
let roomId: string;
let finished: string;
let other: string;

async function addGame(tournamentId: string | null, iscoredId: string, status: string) {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    await (await getDatabase()).run(
        `INSERT INTO games (id, tournament_id, name, status, iscored_id, start_date, end_date, game_room_id) VALUES (?, ?, 'Firepower', ?, ?, ?, ?, ?)`,
        id, tournamentId, status, iscoredId, now, status === 'COMPLETED' ? now : null, roomId,
    );
    return id;
}
const row = async (id: string) => (await getDatabase()).get('SELECT status, iscored_id FROM games WHERE id = ?', id);

async function app() {
    const a = express();
    a.use(express.json());
    const { default: roomsRouter } = await import('../api/routes/rooms.js');
    a.use('/api/rooms', roomsRouter);
    return a;
}
const auth = () => `Bearer ${signToken({ role: 'room_admin', gameRoomIds: [roomId] })}`;

beforeEach(async () => {
    await setupTestDb();
    deleteGame = vi.fn(async () => true);
    const client = {
        connect: async () => {}, disconnect: async () => {}, deleteGame, setGameStatus: async () => {},
        getGamesOnIScored: async () => [], repositionLineup: async () => {},
    } as unknown as IScoredClient;
    IScoredSessionRegistry.getInstance().setClientFactoryForTests(() => client);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ scores: [] }) })));
    roomId = await createTestRoom('f15', 'F15');
    for (const [k, v] of [['ISCORED_USERNAME', 'f15acct'], ['ISCORED_PASSWORD', 'pw'], ['ISCORED_PUBLIC_URL', 'https://iscored.info/f15acct']] as const) {
        await GameRoomSettingsService.set(roomId, k, v);
    }
    finished = await createTestTournament(roomId, { name: 'Finished' });
    other = await createTestTournament(roomId, { name: 'Other' });
});

afterEach(async () => {
    const reg = IScoredSessionRegistry.getInstance();
    reg.setClientFactoryForTests(null);
    await reg.shutdown();
    vi.unstubAllGlobals();
});

describe('an iScored entry another game still uses', () => {
    it.each(['ACTIVE', 'QUEUED', 'SCHEDULED'])('cleanup archives the finished game and keeps the entry (%s)', async (status) => {
        const done = await addGame(finished, '501', 'COMPLETED');
        const live = await addGame(other, '501', status);
        await TournamentEngine.getInstance().runCleanup(finished, { mode: 'immediate' });
        expect(deleteGame).not.toHaveBeenCalled();
        expect((await row(done)).status).toBe('ARCHIVED');
        expect(await row(live)).toEqual({ status, iscored_id: '501' });
    });

    it('cleanup deletes the entry once nothing else uses it', async () => {
        await addGame(finished, '501', 'ARCHIVED');
        const last = await addGame(other, '501', 'COMPLETED');
        await TournamentEngine.getInstance().runCleanup(other, { mode: 'immediate' });
        expect(deleteGame).toHaveBeenCalledWith('501', 'Firepower');
        expect((await row(last)).status).toBe('ARCHIVED');
    });

    it('unpin removes the pin and keeps the entry', async () => {
        const pin = await addGame(null, '501', 'ACTIVE');
        await addGame(other, '501', 'ACTIVE');
        await unpinGameFromScoreboard({ gameId: pin, roomId, deleteOnIScored: true });
        expect(deleteGame).not.toHaveBeenCalled();
        expect(await row(pin)).toBeUndefined();
    });

    it('both admin removals keep the entry and say so', async () => {
        await addGame(other, '501', 'ACTIVE');
        const a = await app();
        for (const path of ['game-states', 'games']) {
            const done = await addGame(finished, '501', 'COMPLETED');
            const res = await request(a).delete(`/api/rooms/${roomId}/admin/${path}/${done}`)
                .set('Authorization', auth()).send({ confirm: true, deleteFromIScored: true });
            expect(res.status).toBe(200);
            expect(res.body.iscoredStatus).toBe('shared');
            expect(res.body.message).toMatch(/still uses this iScored entry/);
            expect(await row(done)).toBeUndefined();
        }
        expect(deleteGame).not.toHaveBeenCalled();
    });

    it('the Game States delete action is refused', async () => {
        await addGame(other, '501', 'ACTIVE');
        const done = await addGame(finished, '501', 'COMPLETED');
        const res = await request(await app()).post(`/api/rooms/${roomId}/admin/game-states/${done}/sync-iscored`)
            .set('Authorization', auth()).send({ action: 'delete' });
        expect(res.status).toBe(409);
        expect(deleteGame).not.toHaveBeenCalled();
        expect((await row(done)).iscored_id).toBe('501');
    });
});
