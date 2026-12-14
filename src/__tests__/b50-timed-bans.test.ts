import { describe, it, expect, vi, beforeEach } from 'vitest';
import crypto from 'crypto';
import express from 'express';
import request from 'supertest';

vi.mock('../utils/discord.js', async (orig) => ({ ...(await orig<object>()), sendDirectMessage: vi.fn(async () => true) }));

import { setupTestDb, createTestRoom, createTestTournament } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { signToken } from '../api/auth.js';
import { activityAdminLog } from '../api/activityAdminMiddleware.js';
import { drainBackgroundTasks } from '../utils/backgroundTasks.js';
import { ActivityLogService } from '../services/ActivityLogService.js';
import { LeaderboardService } from '../services/LeaderboardService.js';
import { RotationAuditService } from '../services/RotationAuditService.js';
import { ScoreReportService } from '../services/ScoreReportService.js';

/** B50 - bans that run out, the wipe's tombstones, and one activity row per action. */

const NAME = 'Medieval Madness';
const ANN = '444444444444444444';
const GOOGLE = 'google:ann';

let app: express.Express;
let room: string;
let other: string;
let daily: string;

const db = () => getDatabase();
const all = async (sql: string, ...args: unknown[]) => (await db()).all<any[]>(sql, ...args);
const one = async (sql: string, ...args: unknown[]) => (await db()).get<any>(sql, ...args);
const as = (r: request.Test, role: 'room_admin' | 'super_admin' = 'room_admin') =>
    r.set('Authorization', `Bearer ${signToken({ role, discordId: 'admin-1', username: 'Boss', gameRoomIds: [room] })}`);

async function addGame(status = 'ACTIVE', name = NAME): Promise<string> {
    const id = crypto.randomUUID();
    await (await db()).run(
        `INSERT INTO games (id, tournament_id, name, status, start_date, game_room_id) VALUES (?, ?, ?, ?, '2026-11-01T00:00:00.000Z', ?)`,
        id, daily, name, status, room);
    return id;
}
async function addScore(opts: { score?: number; source?: string; gameId?: string | null; roomId?: string; by?: string } = {}): Promise<number> {
    const r = await (await db()).run(
        `INSERT INTO score_history (game_name, game_room_id, game_id, iscored_username, discord_user_id, score, source, submitted_by_user_id, submitted_during_tournament_id, created_at)
         VALUES (?, ?, ?, 'Ann', ?, ?, ?, ?, ?, '2026-11-02 12:00:00')`,
        NAME, opts.roomId ?? room, opts.gameId ?? null, opts.by ?? ANN, opts.score ?? 900, opts.source ?? 'tournament', opts.by ?? ANN,
        opts.gameId ? daily : null);
    return r.lastID!;
}
async function addComment(roomId = room): Promise<number> {
    return (await (await db()).run(
        `INSERT INTO game_comments (game_name, game_room_id, user_id, display_name, type, body) VALUES (?, ?, ?, 'Ann', 'comment', 'hi')`,
        NAME, roomId, ANN)).lastID!;
}
const hidden = async (id: number) => (await one('SELECT orphaned_at FROM score_history WHERE id = ?', id))?.orphaned_at != null;
const commentHidden = async (id: number) => (await one('SELECT hidden_at FROM game_comments WHERE id = ?', id))?.hidden_at != null;
const ban = (opts: { days?: number | null; roomId?: string | null; action?: 'hide' | 'delete' | 'leave'; who?: string } = {}) =>
    ScoreReportService.ban(opts.who ?? ANN, 'admin-1', opts.days === undefined ? 7 : opts.days, undefined,
        opts.roomId === undefined ? room : opts.roomId, opts.action ?? 'hide');
/** Move a ban's end into the past. */
const passed = async (id: string, ago = 60_000) =>
    (await db()).run('UPDATE user_bans SET expires_at = ? WHERE id = ?', new Date(Date.now() - ago).toISOString(), id);
const sweep = async () => { const n = await ScoreReportService.endRunOutBans(); await drainBackgroundTasks(); return n; };
const rows = () => all(`SELECT * FROM activity_log WHERE event_type = 'ban_ran_out' ORDER BY id`);

beforeEach(async () => {
    await setupTestDb();
    room = await createTestRoom('b50', 'B50 Room');
    other = await createTestRoom('b50-other', 'Other Room');
    daily = await createTestTournament(room, { name: 'Daily Grind' });
    await (await db()).run(`INSERT INTO user_profiles (discord_user_id, username) VALUES (?, 'Ann'), ('admin-1', 'Boss')`, ANN);
    app = express();
    app.use(express.json());
    const { default: roomsRouter } = await import('../api/routes/rooms.js');
    app.use('/api/rooms/:roomId', activityAdminLog);
    app.use('/api/rooms', roomsRouter);
});

describe('1. a ban that runs out', () => {
    it('gives its hidden scores and comments back once, with the board and one activity row', async () => {
        const game = await addGame();
        const score = await addScore({ gameId: game });
        const comment = await addComment();
        const b = await ban();
        expect(await LeaderboardService.getForGame(game)).toHaveLength(0);

        expect(await sweep()).toBe(0);
        expect(await hidden(score)).toBe(true);

        await passed(b.id);
        expect(await sweep()).toBe(1);
        expect([await hidden(score), await commentHidden(comment)]).toEqual([false, false]);
        expect(await LeaderboardService.getForGame(game)).toHaveLength(1);

        // Again, and after something else hid the score: nothing more happens.
        await (await db()).run(`UPDATE score_history SET orphaned_at = datetime('now') WHERE id = ?`, score);
        expect(await sweep()).toBe(0);
        expect(await hidden(score)).toBe(true);

        const log = await rows();
        expect(log).toHaveLength(1);
        expect(log[0]).toMatchObject({ game_room_id: room, actor_user_id: null, canonical_user_id: ANN,
            summary: 'Room ban ran out; their hidden scores and comments are shown again' });
        expect(log[0].summary + log[0].details).not.toContain(ANN);
        const read = (await ActivityLogService.query({ roomId: room }, { superAdmin: false })).rows.find(r => r.event_type === 'ban_ran_out')!;
        expect([read.player, read.actor, read.summary]).toEqual(['Ann', null, log[0].summary]);
        // Not a lift: no admin ended it, and none can any more.
        expect(await one('SELECT lifted_at, lifted_by FROM user_bans WHERE id = ?', b.id)).toEqual({ lifted_at: null, lifted_by: null });
        expect(await ScoreReportService.lift(b.id, 'admin-1')).toMatchObject({ lifted: false });
    });

    it('ends a ban that ran out long before this shipped, and finishes one cut off half way', async () => {
        const a = await addScore({ score: 1 });
        const c = await addScore({ score: 2 });
        const b = await ban();
        await passed(b.id, 90 * 86_400_000);
        // Cut off: the first row is already back, the ban not yet marked.
        await (await db()).run('UPDATE score_history SET orphaned_at = NULL WHERE id = ?', a);
        await (await db()).run('DELETE FROM ban_content_actions WHERE row_id = ?', String(a));
        expect(await sweep()).toBe(1);
        expect([await hidden(a), await hidden(c)]).toEqual([false, false]);
        expect(await rows()).toHaveLength(1);
    });

    it('leaves a permanent ban and a lifted one alone', async () => {
        await ban({ days: null });
        const lifted = await ban({ roomId: other });
        await ScoreReportService.lift(lifted.id, 'admin-1');
        await passed(lifted.id);
        expect(await sweep()).toBe(0);
        expect(await rows()).toEqual([]);
    });

    it('a global ban is a row with no room', async () => {
        const b = await ban({ roomId: null });
        await passed(b.id);
        await sweep();
        expect((await rows()).map(r => [r.game_room_id, r.summary])).toEqual([[null, 'Ban from all of Arcaid ran out']]);
    });

    it('never brings back what something else hid or removed', async () => {
        const orphan = await addScore({ score: 5 });
        await (await db()).run(`UPDATE score_history SET orphaned_at = '2026-01-01' WHERE id = ?`, orphan);
        const own = await addComment();
        await (await db()).run(`UPDATE game_comments SET deleted_at = '2026-01-01' WHERE id = ?`, own);
        const b = await ban();
        await passed(b.id);
        await sweep();
        expect(await hidden(orphan)).toBe(true);
        expect((await one('SELECT deleted_at FROM game_comments WHERE id = ?', own)).deleted_at).toBe('2026-01-01');
    });
});

describe('1. two bans over the same scores', () => {
    const end = {
        'running out': async (id: string) => { await passed(id); await sweep(); },
        'a lift': async (id: string) => { await ScoreReportService.lift(id, 'admin-1'); },
    };
    for (const [how, finish] of Object.entries(end)) {
        for (const order of ['first', 'second'] as const) {
            it(`${how} of the ${order} one keeps them hidden until the other ends too`, async () => {
                const here = await addScore();
                const there = await addScore({ roomId: other });
                const roomBan = await ban();
                const globalBan = await ban({ roomId: null });
                const [a, b] = order === 'first' ? [roomBan, globalBan] : [globalBan, roomBan];
                await finish(a.id);
                expect(await hidden(here)).toBe(true);
                // The room ban never reached the other room.
                expect(await hidden(there)).toBe(a === roomBan);
                await finish(b.id);
                expect([await hidden(here), await hidden(there)]).toEqual([false, false]);
            });
        }
    }

    it('a second ban that left their scores visible holds nothing back', async () => {
        const s = await addScore();
        const a = await ban();
        await ban({ roomId: null, action: 'leave' });
        expect(await ScoreReportService.lift(a.id, 'admin-1')).toEqual({ lifted: true, restoredCount: 1, stillHiddenCount: 0 });
        expect(await hidden(s)).toBe(false);
    });

    it('a ban from before this shipped that may have hidden them does, on either linked login', async () => {
        await (await db()).run('INSERT INTO user_identity_links (provider_user_id, canonical_user_id) VALUES (?, ?)', GOOGLE, ANN);
        const s = await addScore();
        const old = await ban();
        const now = await ban({ roomId: null, days: null, who: GOOGLE });
        await (await db()).run('UPDATE user_bans SET content_action = NULL');
        await passed(old.id);
        await sweep();
        expect(await hidden(s)).toBe(true);
        expect((await rows())[0].summary).toBe('Room ban ran out; their hidden scores and comments stay hidden, another ban is in force');
        await ScoreReportService.lift(now.id, 'admin-1');
        expect(await hidden(s)).toBe(false);
    });

    it('a later ban that deletes takes what the first one hid, and it stays gone', async () => {
        const game = await addGame();
        const s = await addScore({ gameId: game });
        await (await db()).run(
            `INSERT INTO submissions (id, game_id, discord_user_id, iscored_username, score, timestamp, submitted_by_user_id, submitted_from_room_id)
             VALUES (?, ?, 'COMMUNITY', 'Ann', 900, 'then', ?, ?)`, `${game}-ann`, game, ANN, room);
        const c = await addComment();
        const orphan = await addScore({ score: 5 });
        await (await db()).run(`UPDATE score_history SET orphaned_at = '2026-01-01' WHERE id = ?`, orphan);
        const a = await ban();
        const b = await ban({ roomId: null, action: 'delete' });
        await passed(a.id);
        await passed(b.id);
        await sweep();
        expect(await all('SELECT id FROM score_history')).toEqual([{ id: orphan }]);
        expect(await hidden(orphan)).toBe(true);
        expect([await one('SELECT id FROM submissions'), await one('SELECT id FROM game_comments WHERE id = ?', c), await hidden(s)]).toEqual([undefined, undefined, false]);
        expect(await all(`SELECT * FROM ban_content_actions WHERE action = 'hide'`)).toEqual([]);
    });
});

describe('2. wiping a player from a game', () => {
    const wipe = async (game: string, best: number) => {
        await (await db()).run(
            `INSERT INTO submissions (id, game_id, discord_user_id, iscored_username, score, timestamp) VALUES (?, ?, 'COMMUNITY', 'Ann', ?, 'then')`,
            `${game}-ann`, game, best);
        await as(request(app).delete(`/api/rooms/${room}/admin/games/${game}/submissions/${game}-ann`)).expect(200);
        return [
            (await all('SELECT suppressed_score FROM deleted_score_suppressions')).map(r => r.suppressed_score),
            (await all('SELECT score FROM auto_score_suppressions ORDER BY score DESC')).map(r => r.score),
        ];
    };
    it('keeps Witness and AtGames scores out of the iScored list', async () => {
        const game = await addGame();
        await addScore({ gameId: game, score: 900, source: 'vpx' });
        await addScore({ gameId: game, score: 800, source: 'atgames' });
        expect(await wipe(game, 900)).toEqual([[], [900, 800]]);
    });
    it('still lists the best typed or synced one', async () => {
        const game = await addGame();
        await addScore({ gameId: game, score: 900, source: 'vpx' });
        await addScore({ gameId: game, score: 300, source: 'sync' });
        await addScore({ gameId: game, score: 200 });
        expect(await wipe(game, 900)).toEqual([[300], [900]]);
    });
    it('and a best that only the card itself knows', async () => {
        const game = await addGame();
        await addScore({ gameId: game, score: 300 });
        expect(await wipe(game, 700)).toEqual([[700], []]);
    });
});

describe('3. one activity row per action', () => {
    const logged = async (name = NAME) => {
        await new Promise(r => setTimeout(r, 30));
        await drainBackgroundTasks();
        return [
            (await ActivityLogService.query({ roomId: room }, { superAdmin: false })).rows.map(r => [r.event_type, r.summary, r.actor, r.game_name]),
            (await RotationAuditService.list(room)).events.map(e => [e.event_type, e.actor, e.game_name]),
        ].map(list => { for (const r of list) expect(r).toContain(name); return list; });
    };
    it('delete and deactivate on the Tournaments page', async () => {
        const done = await addGame('COMPLETED');
        await as(request(app).delete(`/api/rooms/${room}/games/${done}`)).expect(200);
        expect(await logged()).toEqual([
            [['rotation_game_deleted', `${NAME} deleted`, 'Boss', NAME]], [['game_deleted', 'admin:admin-1', NAME]]]);
        await (await db()).exec('DELETE FROM activity_log; DELETE FROM rotation_events');
        const live = await addGame();
        await as(request(app).delete(`/api/rooms/${room}/games/${live}`)).send({ deactivateActive: true }).expect(200);
        expect(await logged()).toEqual([
            [['rotation_game_deactivated', `${NAME} closed`, 'Boss', NAME]], [['game_deactivated', 'admin:admin-1', NAME]]]);
    });
    it('a forced status', async () => {
        const g = await addGame('COMPLETED');
        const force = (status: string) => as(request(app).patch(`/api/rooms/${room}/admin/game-states/${g}/status`)).send({ status, confirm: true }).expect(200);
        await force('ACTIVE');
        await force('COMPLETED');
        // Not on or off the board: no rotation row, so its own one.
        await force('ARCHIVED');
        const [activity, rotation] = await logged();
        expect(activity).toEqual([
            ['game_state_change', `game state change: ${NAME} -> ARCHIVED`, 'Boss', NAME],
            ['rotation_game_deactivated', `${NAME} closed`, 'Boss', NAME],
            ['rotation_game_activated', `${NAME} went live by an admin`, 'Boss', NAME]]);
        expect(rotation.map(r => r[0])).toEqual(['game_deactivated', 'game_activated']);
    });
    it('Clear Picker, and it names a password admin', async () => {
        const g = await addGame('QUEUED', '[Pending Pick]');
        const token = signToken({ role: 'room_admin', username: 'frontdesk', gameRoomIds: [room] } as Parameters<typeof signToken>[0]);
        await request(app).patch(`/api/rooms/${room}/admin/game-states/${g}/clear-picker`).set('Authorization', `Bearer ${token}`).expect(200);
        expect(await logged('[Pending Pick]')).toEqual([
            [['rotation_pick_window_cleared', 'Pick window cleared', 'frontdesk', '[Pending Pick]']],
            [['pick_window_cleared', 'admin:frontdesk', '[Pending Pick]']]]);
    });
});
