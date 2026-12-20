import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import crypto from 'crypto';
import { setupTestDb, createTestRoom } from './helpers.js';

vi.mock('../utils/discord.js', () => ({ sendDirectMessage: vi.fn(async () => true) }));

import { getDatabase } from '../database/database.js';
import { signToken } from '../api/auth.js';
import { CommentService } from '../services/CommentService.js';
import { GlobalCommentService } from '../services/GlobalCommentService.js';
import { CommentReportService } from '../services/CommentReportService.js';
import { GameRoomSettingsService } from '../services/GameRoomSettingsService.js';
import { copySharedTips } from '../database/migrations/sharedTips.js';

/**
 * C3 - a room tip shared to the Global page: one tip in two stores, linked
 * (`global_game_comments.origin_comment_id`). Its author edits and deletes it
 * in both; a room admin removes both; a super admin removing the Global copy
 * leaves the room's. The room page lists each tip once, tagged by origin; the
 * Global page names the room, never an approval room. Migration 274 copies
 * the old ones once.
 */

async function createTestApp() {
    const app = express();
    app.set('trust proxy', 1);
    app.use(express.json());
    const { default: roomsRouter } = await import('../api/routes/rooms.js');
    const { default: globalRouter } = await import('../api/routes/global.js');
    app.use('/api/rooms', roomsRouter);
    app.use('/api', globalRouter);
    return app;
}

let ipCounter = 1;
const freshIp = () => `10.7.${(ipCounter >> 8) & 0xff}.${ipCounter++ & 0xff}`;
const bearer = (discordId: string, role: 'player' | 'room_admin' | 'super_admin' = 'player', rooms: string[] = []) =>
    `Bearer ${signToken({ role, gameRoomIds: rooms, discordId, username: 'Tester' })}`;

const AUTHOR = '100000000000000011';
const OTHER = '100000000000000012';
const GOOGLE = 'google:c3-player';
const GAME = 'C3 Table';
const GAME_PATH = 'C3%20Table';

let app: express.Express;
let roomId: string;
let gameId: string;

async function linkRoomGame(room: string, name: string, globalGameId: string) {
    await (await getDatabase()).run(
        `INSERT INTO game_room_game_library (game_room_id, game_name, global_game_id) VALUES (?, ?, ?)`,
        room, name, globalGameId,
    );
}

beforeEach(async () => {
    await setupTestDb();
    app = await createTestApp();
    roomId = await createTestRoom('c3-room', 'Tip Room');
    gameId = crypto.randomUUID();
    const db = await getDatabase();
    await db.run(
        `INSERT INTO global_games (id, name, type, status, imported_from) VALUES (?, ?, 'pinball', 'approved', 'test')`,
        gameId, GAME,
    );
    await linkRoomGame(roomId, GAME, gameId);
    await db.run(`INSERT INTO user_profiles (discord_user_id, display_name) VALUES (?, 'Ann Profile')`, AUTHOR);
});

const post = (auth: string | null, body: Record<string, unknown>, room = roomId, game = GAME_PATH) => {
    const r = request(app).post(`/api/rooms/${room}/games/${game}/comments`).set('X-Forwarded-For', freshIp());
    return (auth ? r.set('Authorization', auth) : r).send({ display_name: 'Ann', type: 'tip', body: 'hit the ramp', ...body });
};
const roomList = async (scope?: string, auth?: string, room = roomId) => {
    const r = request(app).get(`/api/rooms/${room}/games/${GAME_PATH}/comments${scope ? `?scope=${scope}` : ''}`);
    return (await (auth ? r.set('Authorization', auth) : r));
};
const globalList = async (auth?: string) => {
    const r = request(app).get(`/api/global/games/${gameId}/comments`);
    return (await (auth ? r.set('Authorization', auth) : r)).body as Array<Record<string, unknown>>;
};
const globalRows = async () => (await getDatabase()).all<Array<Record<string, unknown>>>(
    'SELECT * FROM global_game_comments ORDER BY id');
const roomRow = async (id: number) => (await getDatabase()).get<Record<string, unknown>>('SELECT * FROM game_comments WHERE id = ?', id);

describe('writing a shared tip', () => {
    it('writes both rows, linked, with the same words and time', async () => {
        const res = await post(bearer(AUTHOR), { share_globally: true });
        expect(res.status).toBe(201);
        expect(res.body.shared).toBe(true);
        const copies = await globalRows();
        expect(copies).toHaveLength(1);
        const room = await roomRow(res.body.id);
        expect(copies[0]).toMatchObject({
            global_game_id: gameId, discord_user_id: AUTHOR, type: 'tip', body: 'hit the ramp',
            origin_comment_id: res.body.id, created_at: room!.created_at,
        });
    });

    it('stays in the room when the box is not ticked', async () => {
        const res = await post(bearer(AUTHOR), { share_globally: false });
        expect(res.body.shared).toBe(false);
        expect(await post(bearer(AUTHOR), {}).then(r => r.body.shared)).toBe(false);
        expect(await globalRows()).toEqual([]);
    });

    it('a Google login shares too', async () => {
        expect((await post(bearer(GOOGLE), { share_globally: true })).body.shared).toBe(true);
        expect((await globalRows())[0]).toMatchObject({ discord_user_id: GOOGLE });
    });

    it('a room game with no catalogue link stays in the room', async () => {
        const res = await post(bearer(AUTHOR), { share_globally: true }, roomId, 'Homebrew%20Thing');
        expect(res.status).toBe(201);
        expect(res.body.shared).toBe(false);
        expect(await globalRows()).toEqual([]);
    });

    it('a guest never reaches the Global page: no login, no tip; an old guest row is never shared', async () => {
        expect((await post(null, { share_globally: true })).status).toBe(401);
        const old = await CommentService.addComment(roomId, GAME, 'anon-7f3c2b', 'Guest', 'tip', 'old words', { shareGlobally: true });
        expect(old.global_comment_id).toBeNull();
        expect(await CommentService.shareTarget(roomId, GAME, 'anon')).toBeNull();
        expect(await globalRows()).toEqual([]);
    });
});

describe('the author edits or deletes it in both places', () => {
    it('an edit on the room page changes the Global copy', async () => {
        const { body } = await post(bearer(AUTHOR), { share_globally: true });
        const r = await request(app).patch(`/api/rooms/${roomId}/games/${GAME_PATH}/comments/${body.id}`)
            .set('X-Forwarded-For', freshIp()).set('Authorization', bearer(AUTHOR)).send({ body: 'hold the left flipper' });
        expect(r.status).toBe(200);
        const [copy] = await globalRows();
        expect(copy).toMatchObject({ body: 'hold the left flipper' });
        expect(copy!.edited_at).toBeTruthy();
    });

    it('an edit on the Global page changes the room tip', async () => {
        const { body } = await post(bearer(AUTHOR), { share_globally: true });
        const [copy] = await globalRows();
        const r = await request(app).patch(`/api/global/games/${gameId}/comments/${copy!.id}`)
            .set('X-Forwarded-For', freshIp()).set('Authorization', bearer(AUTHOR)).send({ body: 'trap and aim' });
        expect(r.status).toBe(200);
        expect(await roomRow(body.id)).toMatchObject({ body: 'trap and aim' });
    });

    it('a delete on either page deletes both', async () => {
        const first = (await post(bearer(AUTHOR), { share_globally: true })).body;
        const del = await request(app).delete(`/api/rooms/${roomId}/games/${GAME_PATH}/comments/${first.id}`)
            .set('X-Forwarded-For', freshIp()).set('Authorization', bearer(AUTHOR));
        expect(del.status).toBe(200);
        expect((await roomRow(first.id))!.deleted_at).toBeTruthy();
        expect((await globalRows())[0]!.deleted_at).toBeTruthy();

        const second = (await post(bearer(AUTHOR), { share_globally: true, body: 'second' })).body;
        const copy = (await globalRows()).find(g => g.origin_comment_id === second.id)!;
        const del2 = await request(app).delete(`/api/global/games/${gameId}/comments/${copy.id}`)
            .set('X-Forwarded-For', freshIp()).set('Authorization', bearer(AUTHOR));
        expect(del2.status).toBe(200);
        expect((await roomRow(second.id))!.deleted_at).toBeTruthy();
        expect(await globalList()).toEqual([]);
        expect((await roomList('both')).body).toEqual([]);
    });
});

describe('moderation', () => {
    it("a room admin deleting it in their room removes the Global copy too", async () => {
        const { body } = await post(bearer(AUTHOR), { share_globally: true });
        const r = await request(app).delete(`/api/rooms/${roomId}/games/${GAME_PATH}/comments/${body.id}`)
            .set('X-Forwarded-For', freshIp()).set('Authorization', bearer(OTHER, 'room_admin', [roomId]));
        expect(r.status).toBe(200);
        expect(await roomRow(body.id)).toBeUndefined();
        expect(await globalRows()).toEqual([]);
    });

    it('a super admin deleting the Global copy leaves the room tip, now room only', async () => {
        const { body } = await post(bearer(AUTHOR), { share_globally: true });
        const [copy] = await globalRows();
        const r = await request(app).delete(`/api/global/games/${gameId}/comments/${copy!.id}`)
            .set('X-Forwarded-For', freshIp()).set('Authorization', bearer(OTHER, 'super_admin'));
        expect(r.status).toBe(200);
        expect(await globalRows()).toEqual([]);
        expect(await roomRow(body.id)).toMatchObject({ deleted_at: null, body: 'hit the ramp' });
        expect((await roomList('both')).body).toMatchObject([{ id: body.id, origin: 'room' }]);
    });

    it('removing a reported room tip removes its Global copy too', async () => {
        const { body } = await post(bearer(AUTHOR), { share_globally: true });
        const { id } = await CommentReportService.create({ commentId: body.id, reporterDiscordId: OTHER, reason: 'spam' });
        expect(await CommentReportService.remove(id, 'admin')).toBe(true);
        expect(await globalRows()).toEqual([]);
    });
});

describe('the room game page', () => {
    it('lists room and Global tips together, each shared tip once, tagged by origin, with names from the label chain', async () => {
        const roomOnly = (await post(bearer(AUTHOR), { body: 'room only' })).body;
        const shared = (await post(bearer(AUTHOR), { body: 'shared', share_globally: true })).body;
        const fromGlobal = await GlobalCommentService.addComment(gameId, OTHER, 'Bo', 'tip', 'written on Global');

        const both = (await roomList('both')).body as Array<Record<string, unknown>>;
        expect(both.map(c => [c.id, c.origin])).toEqual(expect.arrayContaining([
            [roomOnly.id, 'room'], [shared.id, 'shared'], [fromGlobal.id, 'global'],
        ]));
        expect(both).toHaveLength(3);
        expect(both.find(c => c.id === shared.id)).toMatchObject({ display_name: 'Ann Profile' });
        expect(both.find(c => c.origin === 'global')).toMatchObject({ display_name: 'Bo', global_game_id: gameId, user_id: null });

        const room = (await roomList('room')).body as Array<Record<string, unknown>>;
        expect(room.map(c => c.origin).sort()).toEqual(['room', 'shared']);
        const global = (await roomList('global')).body as Array<Record<string, unknown>>;
        expect(global.map(c => c.origin).sort()).toEqual(['global', 'shared']);
        // The default is the room's own, as before.
        expect(((await roomList()).body as unknown[]).length).toBe(2);
    });

    it("a room ban hiding the room tip keeps its Global copy off the room page", async () => {
        const { body } = await post(bearer(AUTHOR), { share_globally: true });
        await (await getDatabase()).run(`UPDATE game_comments SET hidden_at = datetime('now') WHERE id = ?`, body.id);
        expect((await roomList('both')).body).toEqual([]);
        expect(await globalList()).toHaveLength(1);
    });

    it("the viewer's own Global tip comes back as theirs, so they can edit it", async () => {
        await GlobalCommentService.addComment(gameId, AUTHOR, 'Ann', 'tip', 'mine on Global');
        const [row] = (await roomList('both', bearer(AUTHOR))).body as Array<Record<string, unknown>>;
        expect(row).toMatchObject({ origin: 'global', user_id: AUTHOR });
    });

    it("an approval room's tips never reach a non-member", async () => {
        await GameRoomSettingsService.set(roomId, 'JOIN_POLICY', 'approval');
        await CommentService.addComment(roomId, GAME, AUTHOR, 'Ann', 'tip', 'members only');
        expect((await roomList('both')).status).toBe(403);
        expect((await roomList('both', bearer(OTHER))).status).toBe(403);
    });
});

describe('the Global game page', () => {
    it('names the room a shared tip came from', async () => {
        await post(bearer(AUTHOR), { share_globally: true });
        await GlobalCommentService.addComment(gameId, OTHER, 'Bo', 'tip', 'written on Global');
        const rows = await globalList();
        expect(rows.find(r => r.body === 'hit the ramp')).toMatchObject({
            origin: { room: { name: 'Tip Room', slug: 'c3-room' } }, display_name: 'Ann Profile',
        });
        expect(rows.find(r => r.body === 'written on Global')).toMatchObject({ origin: null });
        for (const r of rows) {
            expect(r).not.toHaveProperty('origin_comment_id');
            expect(JSON.stringify(r)).not.toContain(roomId);
        }
    });

    it("never names an approval room: a member's own shared tip shows as from a room", async () => {
        const secret = await createTestRoom('c3-secret', 'Secret Club');
        await GameRoomSettingsService.set(secret, 'JOIN_POLICY', 'approval');
        await linkRoomGame(secret, GAME, gameId);
        await (await getDatabase()).run(
            `INSERT INTO room_members (user_id, room_id, source) VALUES (?, ?, 'claim')`, AUTHOR, secret);
        const res = await post(bearer(AUTHOR), { share_globally: true, body: 'from the club' }, secret);
        expect(res.status).toBe(201);
        expect(res.body.shared).toBe(true);
        const [row] = await globalList();
        expect(row).toMatchObject({ body: 'from the club', origin: { room: null } });
        const text = JSON.stringify(await globalList());
        expect(text).not.toContain('Secret Club');
        expect(text).not.toContain('c3-secret');
        expect(text).not.toContain(secret);
    });
});

describe('migration 274', () => {
    const migrate = async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        try {
            await copySharedTips(await getDatabase() as never);
            return String(log.mock.calls.find(c => String(c[0]).includes('[migration] 274'))?.[0]);
        } finally {
            log.mockRestore();
        }
    };

    it('copies signed-in players\' tips on linked games once, never an approval room\'s, a guest\'s or an unlinked game\'s', async () => {
        const db = await getDatabase();
        const secret = await createTestRoom('c3-secret', 'Secret Club');
        await GameRoomSettingsService.set(secret, 'JOIN_POLICY', 'approval');
        await linkRoomGame(secret, GAME, gameId);

        const a = await CommentService.addComment(roomId, GAME, AUTHOR, 'Ann', 'tip', 'old tip');
        const g = await CommentService.addComment(roomId, GAME, GOOGLE, 'Gee', 'comment', 'old comment');
        await CommentService.addComment(roomId, GAME, 'anon-1234', 'Guest', 'tip', 'guest words');
        await CommentService.addComment(roomId, 'Homebrew Thing', AUTHOR, 'Ann', 'tip', 'no link');
        await CommentService.addComment(secret, GAME, AUTHOR, 'Ann', 'tip', 'private');
        const gone = await CommentService.addComment(roomId, GAME, AUTHOR, 'Ann', 'tip', 'deleted');
        await CommentService.softDeleteComment(gone.id, AUTHOR);
        // Already on the Global page in the same words: linked, not copied.
        const dup = await CommentService.addComment(roomId, GAME, OTHER, 'Bo', 'tip', 'same words');
        const already = await GlobalCommentService.addComment(gameId, OTHER, 'Bo', 'tip', 'same words');
        await db.run(`UPDATE game_comments SET created_at = '2026-01-02 03:04:05' WHERE id = ?`, a.id);

        expect(await migrate()).toBe('[migration] 274: room tips and comments: 2 copied to the Global page, 1 already there (linked), 1 kept in their approval room, 1 on games with no catalogue link, 1 by guests (room only).');
        const rows = await globalRows();
        expect(rows).toHaveLength(3);
        expect(rows.find(r => r.origin_comment_id === a.id)).toMatchObject({ body: 'old tip', created_at: '2026-01-02 03:04:05' });
        expect(rows.find(r => r.origin_comment_id === g.id)).toMatchObject({ body: 'old comment', type: 'comment' });
        expect(rows.find(r => r.id === already.id)).toMatchObject({ origin_comment_id: dup.id });
        expect(rows.some(r => r.body === 'private' || r.body === 'guest words' || r.body === 'no link')).toBe(false);

        // Run it twice: nothing more.
        expect(await migrate()).toContain('0 copied to the Global page, 0 already there (linked), 1 kept in their approval room');
        expect(await globalRows()).toHaveLength(3);
        // The room page lists each once.
        const both = (await roomList('both')).body as Array<Record<string, unknown>>;
        expect(both.filter(c => c.body === 'same words')).toMatchObject([{ origin: 'shared' }]);
    });

    it('is applied by the real migration run and recorded', async () => {
        const db = await getDatabase();
        const cols = (await db.all<Array<{ name: string }>>(`PRAGMA table_info(global_game_comments)`)).map(c => c.name);
        expect(cols).toContain('origin_comment_id');
        expect(await db.all(`SELECT name FROM schema_migrations WHERE name = '274_shared_tips'`)).toHaveLength(1);
    });

    it("deleting a room keeps its players' shared copies, unlinked", async () => {
        await post(bearer(AUTHOR), { share_globally: true });
        const db = await getDatabase();
        await db.run('PRAGMA foreign_keys = ON');
        await db.run('DELETE FROM game_rooms WHERE id = ?', roomId);
        expect(await globalRows()).toMatchObject([{ body: 'hit the ramp', origin_comment_id: null }]);
        expect((await globalList())[0]).toMatchObject({ origin: null });
    });
});
