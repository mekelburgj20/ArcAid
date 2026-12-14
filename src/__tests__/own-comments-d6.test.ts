import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { setupTestDb, createTestRoom } from './helpers.js';

// A ban sends its player a Discord message.
vi.mock('../utils/discord.js', () => ({ sendDirectMessage: vi.fn(async () => true) }));

import { getDatabase, _resetForTesting } from '../database/database.js';
import { signToken } from '../api/auth.js';
import { AccountDeletionService } from '../services/AccountDeletionService.js';
import { CommentService } from '../services/CommentService.js';
import { GlobalCommentService } from '../services/GlobalCommentService.js';
import { CommentReportService } from '../services/CommentReportService.js';
import { GameNameReconcileService } from '../services/GameNameReconcileService.js';
import { ScoreReportService } from '../services/ScoreReportService.js';

/**
 * D6 - a player edits or deletes their own comment or tip, on the room game
 * page and the Global one. Both pages run the same cases through `surfaces`.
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
const freshIp = () => `10.6.${(ipCounter >> 8) & 0xff}.${ipCounter++ & 0xff}`;
const bearer = (discordId: string, role: 'player' | 'room_admin' | 'super_admin' = 'player', rooms: string[] = []) =>
    `Bearer ${signToken({ role, gameRoomIds: rooms, discordId, username: 'Tester' })}`;

const AUTHOR = '100000000000000001';
const OTHER = '100000000000000002';
const GOOGLE = 'google:d6-author';

let app: express.Express;
let roomId: string;
let gameId: string;

/** Ban without touching what they wrote. Through the service: ban checks are cached, across
 *  tests too, so a test that bans lifts it. */
const ban = (userId: string, gameRoomId: string | null = null) =>
    ScoreReportService.ban(userId, 'admin', null, 'test', gameRoomId, 'leave');

beforeEach(async () => {
    await setupTestDb();
    app = await createTestApp();
    roomId = await createTestRoom('d6-room', 'D6 Room');
    gameId = crypto.randomUUID();
    const db = await getDatabase();
    await db.run(
        `INSERT INTO global_games (id, name, type, status, imported_from) VALUES (?, 'D6 Table', 'pinball', 'approved', 'test')`,
        gameId,
    );
});

const surfaces = [
    {
        page: 'room', table: 'game_comments', idColumn: 'user_id', action: 'comment',
        base: () => `/api/rooms/${roomId}/games/D6%20Table/comments`,
        add: async (userId: string, body = 'first words') =>
            (await CommentService.addComment(roomId, 'D6 Table', userId, 'Ann', 'tip', body)).id as number,
    },
    {
        page: 'Global', table: 'global_game_comments', idColumn: 'discord_user_id', action: 'global_comment',
        base: () => `/api/global/games/${gameId}/comments`,
        add: async (userId: string, body = 'first words') =>
            (await GlobalCommentService.addComment(gameId, userId, 'Ann', 'tip', body)).id,
    },
];

describe.each(surfaces)('your own comment on the $page game page', ({ page, table, idColumn, action, base, add }) => {
    const row = async (id: number) => (await getDatabase()).get(`SELECT * FROM ${table} WHERE id = ?`, id);
    const edit = (id: number, auth: string | null, body: unknown = { body: 'better words' }) => {
        const r = request(app).patch(`${base()}/${id}`).set('X-Forwarded-For', freshIp());
        return (auth ? r.set('Authorization', auth) : r).send(body as object);
    };
    const del = (id: number, auth: string) =>
        request(app).delete(`${base()}/${id}`).set('X-Forwarded-For', freshIp()).set('Authorization', auth);
    const list = async (auth?: string) => {
        const r = request(app).get(base());
        return (await (auth ? r.set('Authorization', auth) : r)).body as Array<Record<string, unknown>>;
    };
    const audits = async () => (await getDatabase()).all<Array<{ actor: string; action: string; details: string }>>(
        `SELECT actor, action, details FROM audit_log WHERE target_type = ? ORDER BY id`, action,
    );

    it('the author edits the text: the new words and an edited time show, the kind stays', async () => {
        const id = await add(AUTHOR);
        expect((await list())[0]).toMatchObject({ edited_at: null });
        expect((await edit(id, bearer(AUTHOR), { body: 'better words', type: 'comment', display_name: 'Someone Else' })).status).toBe(200);
        const shown = (await list())[0]!;
        expect(shown).toMatchObject({ body: 'better words', type: 'tip', display_name: 'Ann' });
        expect(shown.edited_at).toBeTruthy();
    });

    it('saving the same words does not mark it edited', async () => {
        const id = await add(AUTHOR);
        expect((await edit(id, bearer(AUTHOR), { body: 'first words' })).status).toBe(200);
        expect((await row(id)).edited_at).toBeNull();
        expect(await audits()).toEqual([]);
    });

    it('nobody else edits it: another player, a super admin, a room admin or a signed-out visitor', async () => {
        const id = await add(AUTHOR);
        expect((await edit(id, bearer(OTHER))).status).toBe(403);
        expect((await edit(id, bearer(OTHER, 'super_admin'))).status).toBe(403);
        expect((await edit(id, bearer(OTHER, 'room_admin', [roomId]))).status).toBe(403);
        expect((await edit(id, null)).status).toBe(401);
        expect((await row(id)).body).toBe('first words');
    });

    it('a banned author cannot edit', async () => {
        const id = await add(AUTHOR);
        const { id: banId } = await ban(AUTHOR);
        expect((await edit(id, bearer(AUTHOR))).status).toBe(403);
        expect((await row(id)).body).toBe('first words');
        await ScoreReportService.lift(banId, 'admin');
        expect((await edit(id, bearer(AUTHOR))).status).toBe(200);
    });

    it('holds the posting length limits', async () => {
        const id = await add(AUTHOR);
        expect((await edit(id, bearer(AUTHOR), { body: '' })).status).toBe(400);
        expect((await edit(id, bearer(AUTHOR), { body: 'x'.repeat(501) })).status).toBe(400);
        expect((await edit(id, bearer(AUTHOR), { body: ' \n\t ' })).status).toBe(400);
        expect((await edit(id, bearer(AUTHOR), {})).status).toBe(400);
        expect((await edit(id, bearer(AUTHOR), { body: 'x'.repeat(500) })).status).toBe(200);
    });

    it('a new comment of only spaces is refused (D22)', async () => {
        const post = (body: string) => request(app).post(base()).set('X-Forwarded-For', freshIp())
            .set('Authorization', bearer(AUTHOR)).send({ display_name: 'Ann', type: 'comment', body });
        expect((await post('   \n ')).status).toBe(400);
        expect((await post(' hi ')).status).toBe(201);
        expect((await list()).map(c => c.body)).toEqual([' hi ']);
    });

    it('editing and posting share one rate limit', async () => {
        const id = await add(AUTHOR);
        const ip = freshIp();
        const statuses: number[] = [];
        for (let i = 0; i < 31; i++) {
            // The last one is an edit; the 30 before it are posts.
            const r = i < 30 ? request(app).post(base()) : request(app).patch(`${base()}/${id}`);
            statuses.push((await r.set('X-Forwarded-For', ip).set('Authorization', bearer(AUTHOR)).send({})).status);
        }
        expect(statuses[30]).toBe(429);
        expect((await edit(id, bearer(AUTHOR))).status).toBe(200);
    });

    it('a comment written with a linked login is the same person\'s', async () => {
        const id = await add(GOOGLE);
        expect((await edit(id, bearer(AUTHOR))).status).toBe(403);
        await (await getDatabase()).run(
            `INSERT INTO user_identity_links (provider_user_id, canonical_user_id) VALUES (?, ?)`, GOOGLE, AUTHOR,
        );
        // The page compares the row with the id the viewer is signed in with.
        expect((await list(bearer(AUTHOR)))[0]![idColumn]).toBe(AUTHOR);
        expect((await list(bearer(OTHER)))[0]![idColumn]).toBeNull();
        expect((await edit(id, bearer(AUTHOR))).status).toBe(200);
        expect((await del(id, bearer(AUTHOR))).status).toBe(200);
        expect(await list()).toEqual([]);
    });

    it('the author\'s delete hides it from everyone but keeps the row and who did it', async () => {
        const id = await add(AUTHOR);
        expect((await del(id, bearer(OTHER))).status).toBe(403);
        expect((await del(id, bearer(AUTHOR))).status).toBe(200);
        expect(await list()).toEqual([]);
        expect(await list(bearer(AUTHOR))).toEqual([]);
        expect(await list(bearer(OTHER, 'super_admin'))).toEqual([]);
        const kept = await row(id);
        expect(kept.deleted_by).toBe(AUTHOR);
        expect(kept.deleted_at).toBeTruthy();
        // Gone for every later action too.
        expect((await edit(id, bearer(AUTHOR))).status).toBe(404);
        expect((await del(id, bearer(AUTHOR))).status).toBe(404);
    });

    it('an admin\'s delete of someone else\'s still removes the row', async () => {
        const id = await add(AUTHOR);
        expect((await del(id, bearer(OTHER, 'super_admin'))).status).toBe(200);
        expect(await row(id)).toBeUndefined();
    });

    it('edits and deletes are audit-logged, without the words', async () => {
        const id = await add(AUTHOR, 'secret words');
        await edit(id, bearer(AUTHOR));
        await del(id, bearer(AUTHOR));
        const second = await add(AUTHOR);
        await del(second, bearer(OTHER, 'super_admin'));
        const rows = await audits();
        expect(rows.map(r => [r.actor, r.action, JSON.parse(r.details).actor])).toEqual([
            [AUTHOR, `${action}.edit`, 'self'],
            [AUTHOR, `${action}.delete`, 'self'],
            [OTHER, `${action}.delete`, 'super_admin'],
        ]);
        expect(JSON.stringify(rows)).not.toContain('words');
    });

    it('account deletion removes it, edited, deleted or live', async () => {
        const deleted = await add(AUTHOR, 'deleted one');
        await del(deleted, bearer(AUTHOR));
        await add(AUTHOR, 'live one');
        const theirs = await add(OTHER, 'not mine');
        await AccountDeletionService.anonymizeUser(AUTHOR, { actor: 'self' });
        const left = await (await getDatabase()).all(`SELECT id FROM ${table}`);
        expect(left).toEqual([{ id: theirs }]);
    });

    it('account deletion takes what its linked logins wrote, and nobody else\'s (D22)', async () => {
        const db = await getDatabase();
        const mine = await add(GOOGLE);
        const theirs = await add('google:someone-else', 'not mine');
        for (const c of [GOOGLE, 'google:someone-else']) {
            await db.run(`INSERT INTO user_identity_links (provider_user_id, canonical_user_id) VALUES (?, ?)`, c, c === GOOGLE ? AUTHOR : OTHER);
        }
        await AccountDeletionService.anonymizeUser(AUTHOR, { actor: 'self' });
        expect(await row(mine)).toBeUndefined();
        expect(await row(theirs)).toBeDefined();
    });

    it('account deletion takes a comment its owner deleted that was written with a linked login', async () => {
        const id = await add(GOOGLE);
        await (await getDatabase()).run(
            `INSERT INTO user_identity_links (provider_user_id, canonical_user_id) VALUES (?, ?)`, GOOGLE, AUTHOR,
        );
        await del(id, bearer(AUTHOR));
        await AccountDeletionService.anonymizeUser(AUTHOR, { actor: 'self' });
        expect(await row(id)).toBeUndefined();
    });

    it('a ban that hides content, then lifts, never brings a deleted comment back', async () => {
        const id = await add(AUTHOR);
        const stays = await add(AUTHOR, 'stays');
        await del(id, bearer(AUTHOR));
        const { id: banId } = await ScoreReportService.ban(AUTHOR, 'admin', null, 'x', null, 'hide');
        expect(await list()).toEqual([]);
        // Hidden by the ban: the author can neither see nor edit it.
        expect((await row(stays)).hidden_at).toBeTruthy();
        const { restoredCount } = await ScoreReportService.lift(banId, 'admin');
        expect(restoredCount).toBe(1);
        expect((await list()).map(c => c.id)).toEqual([stays]);
    });

    if (page === 'room') {
        it('a room the player may not be in stops an edit: banned there, suspended, or approval-only', async () => {
            const db = await getDatabase();
            const id = await add(AUTHOR);
            const { id: banId } = await ban(AUTHOR, roomId);
            expect((await edit(id, bearer(AUTHOR))).status).toBe(403);
            await ScoreReportService.lift(banId, 'admin');
            await db.run(`UPDATE game_rooms SET suspended_at = datetime('now') WHERE id = ?`, roomId);
            expect((await edit(id, bearer(AUTHOR))).body.code).toBe('ROOM_SUSPENDED');
            await db.run(`UPDATE game_rooms SET suspended_at = NULL WHERE id = ?`, roomId);
            const { GameRoomSettingsService } = await import('../services/GameRoomSettingsService.js');
            await GameRoomSettingsService.set(roomId, 'JOIN_POLICY', 'approval');
            expect((await edit(id, bearer(AUTHOR))).body.code).toBe('APPROVAL_REQUIRED');
            expect((await row(id)).body).toBe('first words');
        });

        it('an edit through another room\'s address is refused', async () => {
            const id = await add(AUTHOR);
            const elsewhere = await createTestRoom('d6-other', 'D6 Other');
            const res = await request(app).patch(`/api/rooms/${elsewhere}/games/D6%20Table/comments/${id}`)
                .set('X-Forwarded-For', freshIp()).set('Authorization', bearer(AUTHOR)).send({ body: 'moved' });
            expect(res.status).toBe(404);
        });

        it('an old comment with no account is nobody\'s: no edit, no delete, not marked as anyone\'s', async () => {
            const anon = crypto.randomUUID();
            const id = await add(anon);
            const asAnon = (r: request.Test) => r.set('X-Forwarded-For', freshIp()).set('x-user-id', anon);
            expect((await asAnon(request(app).patch(`${base()}/${id}`)).send({ body: 'mine' })).status).toBe(401);
            expect((await asAnon(request(app).patch(`${base()}/${id}`)).set('Authorization', bearer(AUTHOR)).send({ body: 'mine' })).status).toBe(403);
            expect((await asAnon(request(app).delete(`${base()}/${id}`))).status).toBe(403);
            expect((await asAnon(request(app).get(base()))).body[0].user_id).toBeNull();
            expect((await del(id, bearer(OTHER, 'room_admin', [roomId]))).status).toBe(200);
            expect(await row(id)).toBeUndefined();
        });
    } else {
        it('an edit through another game\'s address is refused', async () => {
            const id = await add(AUTHOR);
            const res = await request(app).patch(`/api/global/games/${crypto.randomUUID()}/comments/${id}`)
                .set('X-Forwarded-For', freshIp()).set('Authorization', bearer(AUTHOR)).send({ body: 'moved' });
            expect(res.status).toBe(404);
        });
    }
});

describe('what else reads comments', () => {
    const del = (id: number) => CommentService.softDeleteComment(id, AUTHOR);
    const add = async (body = 'rude words') =>
        (await CommentService.addComment(roomId, 'Off Catalogue', AUTHOR, 'Ann', 'comment', body)).id as number;
    const reportOf = async (commentId: number) =>
        (await CommentReportService.list({ status: 'pending' })).find(r => r.comment_id === commentId)!;

    it('a report keeps the words it was filed about when the author edits them', async () => {
        const id = await add();
        await CommentReportService.create({ commentId: id, reporterDiscordId: OTHER, reason: 'rude' });
        await CommentService.editComment(id, 'nice words');
        expect(await reportOf(id)).toMatchObject({ reported_body: 'rude words', comment_body: 'nice words' });
        expect((await reportOf(id)).comment_edited_at).toBeTruthy();
    });

    it('a report keeps its words and its author\'s name when the author deletes the comment', async () => {
        const id = await add();
        const { id: reportId } = await CommentReportService.create({ commentId: id, reporterDiscordId: OTHER });
        await del(id);
        const r = await reportOf(id);
        expect(r).toMatchObject({ reported_body: 'rude words', comment_body: null, comment_display_name: 'Ann', game_name: 'Off Catalogue' });
        expect(r.comment_deleted_at).toBeTruthy();
        // Remove still resolves it, and takes the row.
        expect(await CommentReportService.remove(reportId, 'admin')).toBe(true);
        expect(await (await getDatabase()).get('SELECT id FROM game_comments WHERE id = ?', id)).toBeUndefined();
    });

    it('a deleted comment cannot be reported', async () => {
        const id = await add();
        await del(id);
        await expect(CommentReportService.create({ commentId: id, reporterDiscordId: OTHER }))
            .rejects.toMatchObject({ code: 'COMMENT_NOT_FOUND' });
    });

    it('account deletion clears the words a report kept, even once the comment is gone', async () => {
        const db = await getDatabase();
        const kept = await add('author deleted this');
        const removed = await add('an admin removed this');
        for (const c of [kept, removed]) await CommentReportService.create({ commentId: c, reporterDiscordId: OTHER });
        await del(kept);
        await CommentService.deleteComment(removed);
        await AccountDeletionService.anonymizeUser(AUTHOR, { actor: 'self' });
        expect(await db.all('SELECT reported_body, reported_user_id FROM comment_reports')).toEqual([
            { reported_body: null, reported_user_id: null }, { reported_body: null, reported_user_id: null },
        ]);
    });

    it('Game Names does not count a deleted comment, but still renames it', async () => {
        const db = await getDatabase();
        const id = await add();
        await add('still here');
        expect((await GameNameReconcileService.listOrphans())[0]!.counts.comments).toBe(2);
        await del(id);
        expect((await GameNameReconcileService.listOrphans())[0]!.counts.comments).toBe(1);
        expect((await GameNameReconcileService.preview(roomId, 'Off Catalogue', gameId)).counts.comments).toBe(1);
        await GameNameReconcileService.apply(roomId, 'Off Catalogue', gameId, 'admin');
        expect(await db.all('SELECT DISTINCT game_name FROM game_comments')).toEqual([{ game_name: 'D6 Table' }]);
    });

    it('migration 253 gives a report filed before it the comment\'s words', async () => {
        const originalDbPath = process.env.DB_PATH;
        const tmpPath = path.join(os.tmpdir(), `arcaid-253-${crypto.randomUUID()}.db`);
        try {
            process.env.DB_PATH = tmpPath;
            await _resetForTesting();
            let db = await getDatabase();
            // The shape before 253, with a report already in the queue.
            for (const t of ['game_comments', 'global_game_comments']) {
                for (const c of ['edited_at', 'deleted_at', 'deleted_by']) await db.exec(`ALTER TABLE ${t} DROP COLUMN ${c}`);
            }
            for (const c of ['reported_body', 'reported_user_id']) await db.exec(`ALTER TABLE comment_reports DROP COLUMN ${c}`);
            await db.run(`DELETE FROM schema_migrations WHERE name = '253_own_comments'`);
            const room = await createTestRoom('d6-migrate');
            const c = await db.run(
                `INSERT INTO game_comments (game_name, game_room_id, user_id, display_name, body) VALUES ('G', ?, ?, 'Ann', 'as it was')`,
                room, AUTHOR,
            );
            await db.run(`INSERT INTO comment_reports (comment_id, reporter_discord_id) VALUES (?, ?), (999, ?)`, c.lastID, OTHER, OTHER);
            await _resetForTesting();
            db = await getDatabase();
            expect(await db.all('SELECT reported_body, reported_user_id FROM comment_reports ORDER BY id')).toEqual([
                { reported_body: 'as it was', reported_user_id: AUTHOR }, { reported_body: null, reported_user_id: null },
            ]);
            expect((await CommentService.getComments(room, 'G')).map(x => x.body)).toEqual(['as it was']);
        } finally {
            await _resetForTesting();
            process.env.DB_PATH = originalDbPath;
            for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${tmpPath}${suffix}`, { force: true });
        }
    // Two full migration runs against a real file (the in-memory DB cannot be reopened).
    }, 120_000);
});
