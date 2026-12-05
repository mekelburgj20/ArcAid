import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import { setupTestDb, createTestRoom } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { signToken } from '../api/auth.js';

/**
 * B39 + B40.1 (v2.310.0) — the room game page's reads:
 *  - `/stats/game/:name/ladder`: per engine, over each player's best;
 *  - `/stats/game/:name/me`: the signed-in player's own row, by account id;
 *  - `/community-scores/:name/leaders`: from `score_history`, every source;
 *  - `/stats/game/:name/players` ships each row's `player_key`.
 */
async function createTestApp() {
    await setupTestDb();
    const app = express();
    app.use(express.json());
    const { default: roomsRouter } = await import('../api/routes/rooms.js');
    app.use('/api/rooms', roomsRouter);
    return app;
}

async function row(opts: {
    roomId: string; game?: string; name: string; score: number;
    userId?: string | null; engine?: string | null; source?: string;
    orphaned?: boolean; at?: string;
}) {
    const db = await getDatabase();
    await db.run(
        `INSERT INTO score_history (
            game_name, game_room_id, game_id, iscored_username, discord_user_id, score, source,
            submitted_from_room_id, submitted_during_tournament_id, submitted_by_user_id, orphaned_at, created_at, engine
         ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
        opts.game ?? 'Spider-Man', opts.roomId, opts.name, opts.userId ?? 'SYSTEM', opts.score,
        opts.source ?? 'community', opts.roomId, opts.userId ?? null,
        opts.orphaned ? new Date().toISOString() : null,
        opts.at ?? new Date().toISOString(), opts.engine ?? null,
    );
}

const playerToken = (roomId: string, discordId: string) =>
    signToken({ role: 'player', gameRoomIds: [roomId], discordId, username: discordId });

describe('GET /stats/game/:name/ladder', () => {
    it('ranks each player once per engine, never pools engines, and skips other rooms and orphans', async () => {
        const app = await createTestApp();
        const roomId = await createTestRoom();
        const other = await createTestRoom('other-room', 'Other Room');

        // vpx: ten players, bests 100..1000; player 1 also has a low second play.
        for (let i = 1; i <= 10; i++) {
            await row({ roomId, name: `P${i}`, userId: `u${i}`, score: i * 100, engine: 'vpx', source: 'vpx' });
        }
        await row({ roomId, name: 'P1', userId: 'u1', score: 5, engine: 'vpx', source: 'vpx' });
        // A synced score with no engine is its own set.
        await row({ roomId, name: 'Synced', score: 7_000, source: 'sync' });
        // Never counted: another room, an orphaned row.
        await row({ roomId: other, name: 'Far', userId: 'u99', score: 9_999_999, engine: 'vpx' });
        await row({ roomId, name: 'Gone', userId: 'u98', score: 8_888_888, engine: 'vpx', orphaned: true });

        const res = await request(app).get(`/api/rooms/${roomId}/stats/game/Spider-Man/ladder`);
        expect(res.status).toBe(200);
        expect(res.body).toEqual([
            { engine: 'vpx', players: 10, median: 500, top25: 800, top10: 900, record: 1000 },
            { engine: 'unknown', players: 1, median: 7000, top25: 7000, top10: 7000, record: 7000 },
        ]);
    });

    it('answers an empty list for a game with no scores', async () => {
        const app = await createTestApp();
        const roomId = await createTestRoom();
        const res = await request(app).get(`/api/rooms/${roomId}/stats/game/Nothing%20Here/ladder`);
        expect(res.status).toBe(200);
        expect(res.body).toEqual([]);
    });
});

describe('GET /stats/game/:name/me', () => {
    it('needs a signed-in player', async () => {
        const app = await createTestApp();
        const roomId = await createTestRoom();
        const res = await request(app).get(`/api/rooms/${roomId}/stats/game/Spider-Man/me`);
        expect(res.status).toBe(401);
    });

    it("finds the viewer's row by account id, whatever name they played under", async () => {
        const app = await createTestApp();
        const roomId = await createTestRoom();
        await row({ roomId, name: 'Top', userId: 'u-top', score: 900 });
        // The viewer played under two names; both are theirs.
        await row({ roomId, name: 'mekel', userId: 'u-me', score: 300, at: '2026-12-01T10:00:00.000Z' });
        await row({ roomId, name: 'Mox', userId: 'u-me', score: 500, at: '2026-12-02T10:00:00.000Z' });
        await row({ roomId, name: 'mekel', userId: 'u-me', score: 400, at: '2026-12-03T10:00:00.000Z' });
        await row({ roomId, name: 'Low', userId: 'u-low', score: 100 });

        const res = await request(app)
            .get(`/api/rooms/${roomId}/stats/game/Spider-Man/me`)
            .set('Authorization', `Bearer ${playerToken(roomId, 'u-me')}`);
        expect(res.status).toBe(200);
        expect(res.body.stats).toMatchObject({ rank: 2, players: 3, best: 500, plays: 3 });
        expect(res.body.stats.trend.map((t: { score: number }) => t.score)).toEqual([300, 500, 400]);
    });

    it('answers null stats for a viewer with no score on the game', async () => {
        const app = await createTestApp();
        const roomId = await createTestRoom();
        await row({ roomId, name: 'Top', userId: 'u-top', score: 900 });
        const res = await request(app)
            .get(`/api/rooms/${roomId}/stats/game/Spider-Man/me`)
            .set('Authorization', `Bearer ${playerToken(roomId, 'u-new')}`);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ stats: null });
    });
});

describe('B39 — the Freeplay leaders read every score source', () => {
    it('lists a Witness score that never reached community_scores', async () => {
        const app = await createTestApp();
        const roomId = await createTestRoom();
        await row({ roomId, name: 'Cab', userId: 'u-cab', score: 1234, engine: 'vpx', source: 'vpx' });
        await row({ roomId, name: 'Sync', score: 99, source: 'sync' });

        const res = await request(app).get(`/api/rooms/${roomId}/community-scores/Spider-Man/leaders?limit=1`);
        expect(res.status).toBe(200);
        expect(res.body).toHaveLength(1);
        expect(res.body[0]).toMatchObject({ rank: 1, iscored_username: 'Cab', best_score: 1234 });
    });
});

describe('GET /stats/game/:name/players', () => {
    it("ships each row's player key", async () => {
        const app = await createTestApp();
        const roomId = await createTestRoom();
        await row({ roomId, name: 'Linked', userId: 'u-1', score: 200 });
        await row({ roomId, name: 'Loose', score: 100, source: 'sync' });
        const res = await request(app).get(`/api/rooms/${roomId}/stats/game/Spider-Man/players`);
        expect(res.body.map((r: { player_key: string }) => r.player_key)).toEqual(['u-1', 'iscored:loose']);
    });
});
