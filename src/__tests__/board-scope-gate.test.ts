import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import { setupTestDb, createTestRoom } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { signToken } from '../api/auth.js';
import { GameRoomSettingsService } from '../services/GameRoomSettingsService.js';
import { RoomMembershipService } from '../services/RoomMembershipService.js';

/**
 * `?scope=<roomId>` on the three Global Scoreboard reads (v2.313.1). They live
 * outside `/rooms/:roomId`, so nothing checked who asked: anyone holding an
 * approval room's id could read its scores, the ones kept off Global included.
 */
const MEMBER = '100000000000000001';
const STRANGER = '100000000000000002';
const token = (discordId: string) => signToken({ role: 'player', discordId, username: 'Tester', gameRoomIds: [] });

describe('a Global board narrowed to one room', () => {
    let app: express.Express;
    let roomId: string;
    let gameId: string;

    beforeAll(async () => { await import('../api/routes/global.js'); }, 60_000);
    beforeEach(async () => {
        await setupTestDb();
        app = express();
        const { default: globalRouter } = await import('../api/routes/global.js');
        app.use('/api', globalRouter);

        const db = await getDatabase();
        roomId = await createTestRoom('private-room', 'Private Room');
        await RoomMembershipService.addMember(MEMBER, roomId, 'self_join');
        gameId = crypto.randomUUID();
        await db.run(
            `INSERT INTO global_games (id, name, type, status, global_leaderboard, platforms) VALUES (?, 'Taxi', 'pinball', 'approved', 1, '["vpx"]')`, gameId);
        // Kept off Global by its player: only the room's own board shows it.
        await db.run(
            `INSERT INTO global_scores (id, global_game_id, player_id, submitted_by_user_id, iscored_username, score, submitted_at,
                origin_type, origin_game_room_id, exclude_from_global, engine, device)
             VALUES (?, ?, ?, ?, 'alice', 4321, '2026-12-01T00:00:00.000Z', 'room', ?, 1, 'vpx', 'pc')`,
            crypto.randomUUID(), gameId, MEMBER, MEMBER, roomId);
    });

    const paths = (scope: string) => [
        `/api/global/scoreboard?scope=${scope}`,
        `/api/global/scoreboard/${gameId}?scope=${scope}`,
        `/api/global/scoreboard/${gameId}/players/${MEMBER}/scores?scope=${scope}`,
    ];

    it('an approval room answers its members and nobody else', async () => {
        await GameRoomSettingsService.set(roomId, 'JOIN_POLICY', 'approval');
        for (const path of paths(roomId)) {
            for (const req of [request(app).get(path), request(app).get(path).set('Authorization', `Bearer ${token(STRANGER)}`)]) {
                const res = await req;
                expect(res.status, path).toBe(403);
                expect(res.body.code).toBe('APPROVAL_REQUIRED');
                expect(res.text).not.toContain('4321');
            }
            const mine = await request(app).get(path).set('Authorization', `Bearer ${token(MEMBER)}`);
            expect(mine.status, path).toBe(200);
            expect(mine.text).toContain('4321');
        }
    });

    it('a list cached while the room was open is not served once it is private', async () => {
        const path = `/api/global/scoreboard?scope=${roomId}`;
        expect((await request(app).get(path)).text).toContain('4321');
        await GameRoomSettingsService.set(roomId, 'JOIN_POLICY', 'approval');
        expect((await request(app).get(path)).status).toBe(403);
    });

    it('an open room and the whole board still answer a guest', async () => {
        for (const path of paths(roomId)) {
            const res = await request(app).get(path);
            expect(res.status, path).toBe(200);
            expect(res.text).toContain('4321');
        }
        for (const path of [...paths('global'), ...paths('')]) {
            const res = await request(app).get(path);
            expect(res.status, path).toBe(200);
            expect(res.text).not.toContain('4321');
        }
    });

    it('a repeated scope is refused, not passed on', async () => {
        await GameRoomSettingsService.set(roomId, 'JOIN_POLICY', 'approval');
        for (const path of paths(`global&scope=${roomId}`)) {
            expect((await request(app).get(path)).status, path).toBe(400);
        }
    });
});
