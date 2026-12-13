import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import crypto from 'crypto';
import { setupTestDb, createTestRoom } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { signToken } from '../api/auth.js';
import { __clearGlobalScoreboardCache } from '../api/routes/global.js';
import { FriendsService } from '../services/FriendsService.js';
import { boardSliceSql, boardWindowBounds, competitionRanks, parseBoardSlice, parseBoardWindow } from '../utils/globalBoardSlice.js';

/**
 * B32.1 — the Friends slice and the This year / This month windows on the
 * Global Scoreboard's table boards (`docs/global-standings-plan.md` 1, 3.3, 7).
 *
 * The rule under test: a filter narrows the list, it never re-scores it, and
 * the list, the rows, the ranks, the categories and the drill-in all answer for
 * the same scores.
 */

const ME = '100000000000000001';
const LEON = '100000000000000002';
const PETE = '100000000000000003';
const STRANGER = '100000000000000004';

const auth = (id: string) => ({
    Authorization: `Bearer ${signToken({ role: 'player', discordId: id, username: 'Tester', gameRoomIds: [] })}`,
});

async function createTestApp() {
    const app = express();
    app.use(express.json());
    const { default: globalRouter } = await import('../api/routes/global.js');
    app.use('/api', globalRouter);
    return app;
}

async function makeGame(name: string): Promise<string> {
    const db = await getDatabase();
    const id = crypto.randomUUID();
    await db.run(
        `INSERT INTO global_games (id, name, type, status, global_leaderboard, platforms, manufacturer, year)
         VALUES (?, ?, 'pinball', 'approved', 1, '["vpx"]', 'Williams', 1997)`,
        id, name,
    );
    return id;
}

async function addScore(gameId: string, playerId: string, score: number, opts: {
    at?: string; engine?: string; name?: string; roomId?: string | null; submittedBy?: string | null;
} = {}): Promise<string> {
    const db = await getDatabase();
    const id = crypto.randomUUID();
    await db.run(
        `INSERT INTO global_scores (
            id, global_game_id, player_id, submitted_by_user_id, iscored_username, score, submitted_at,
            origin_type, origin_game_room_id, exclude_from_global, engine, device
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'game_room', ?, 0, ?, 'pc')`,
        id, gameId, playerId, opts.submittedBy === undefined ? playerId : opts.submittedBy,
        opts.name ?? `name-${playerId.slice(-2)}`, score, opts.at ?? new Date().toISOString(),
        opts.roomId ?? null, opts.engine ?? 'vpx',
    );
    return id;
}

async function addProfile(userId: string, username: string) {
    const db = await getDatabase();
    await db.run('INSERT INTO user_profiles (discord_user_id, username) VALUES (?, ?)', userId, username);
}

const NOW = new Date('2026-12-13T12:00:00.000Z');
let app: express.Express;

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    await setupTestDb();
    __clearGlobalScoreboardCache();
    app = await createTestApp();
});
afterEach(() => { vi.useRealTimers(); });

const list = async (query: string, viewer?: string) => {
    const req = request(app).get(`/api/global/scoreboard${query}`);
    const res = await (viewer ? req.set(auth(viewer)) : req);
    expect(res.status).toBe(200);
    return res.body;
};
const board = async (gameId: string, query: string, viewer?: string) => {
    const req = request(app).get(`/api/global/scoreboard/${gameId}${query}`);
    const res = await (viewer ? req.set(auth(viewer)) : req);
    expect(res.status).toBe(200);
    return res.body;
};
const places = (rows: any[]) => rows.map(r => [r.rank, r.score]);

describe('the window and slice values', () => {
    it('reads anything unknown as the default', () => {
        for (const raw of [undefined, '', 'week', ['month', 'year'], 'MONTH']) expect(parseBoardWindow(raw)).toBe('all');
        for (const raw of [undefined, '', 'rivals', ['friends']]) expect(parseBoardSlice(raw)).toBe('everyone');
        expect(boardSliceSql('gs')).toEqual({ clause: '', params: [] });
    });

    it('bounds the calendar year and month in UTC, over a year end too', () => {
        expect(boardWindowBounds('all')).toBeNull();
        expect(boardWindowBounds('month', new Date('2026-12-31T23:59:59.999Z'))).toEqual({ from: '2026-12-01', to: '2027-01-01' });
        expect(boardWindowBounds('month', new Date('2027-01-01T00:00:00.000Z'))).toEqual({ from: '2027-01-01', to: '2027-02-01' });
        // 8 pm in Chicago on New Year's Eve is already next year on UTC.
        expect(boardWindowBounds('year', new Date('2026-12-31T20:00:00-06:00'))).toEqual({ from: '2027-01-01', to: '2028-01-01' });
    });

    it('shares a place between equal scores and skips past them', () => {
        expect(competitionRanks([9, 9, 7, 5, 5, 1].map(score => ({ score })))).toEqual([1, 1, 3, 4, 4, 6]);
    });
});

describe('windows', () => {
    it('takes the first instant of the month and leaves the last one before it, in both stored formats', async () => {
        const game = await makeGame('Medieval Madness');
        await addScore(game, ME, 10, { at: '2026-12-01T00:00:00.000Z' });
        await addScore(game, LEON, 20, { at: '2026-12-01 00:00:00' });
        await addScore(game, PETE, 30, { at: '2026-11-30T23:59:59.999Z' });
        await addScore(game, STRANGER, 40, { at: '2026-11-30 23:59:59' });

        expect(places((await board(game, '?window=month')).data)).toEqual([[1, 20], [2, 10]]);
        expect((await board(game, '?window=year')).total).toBe(4);
    });

    it('takes the first instant of the year and nothing from the year before', async () => {
        const game = await makeGame('Medieval Madness');
        await addScore(game, ME, 10, { at: '2026-01-01 00:00:00' });
        await addScore(game, LEON, 99, { at: '2025-12-31T23:59:59.999Z' });

        expect(places((await board(game, '?window=year')).data)).toEqual([[1, 10]]);
        expect((await board(game, '')).total).toBe(2);
    });

    it("ranks each player's best of the window, not their best ever", async () => {
        const game = await makeGame('Medieval Madness');
        await addScore(game, ME, 900, { at: '2026-06-01T00:00:00.000Z' });
        await addScore(game, ME, 300, { at: '2026-12-05T00:00:00.000Z' });
        await addScore(game, ME, 200, { at: '2026-12-06T00:00:00.000Z' });
        await addScore(game, LEON, 400, { at: '2026-12-07T00:00:00.000Z' });

        expect(places((await board(game, '?window=month')).data)).toEqual([[1, 400], [2, 300]]);

        const { data, hero } = await list('?window=month', ME);
        expect(data).toHaveLength(1);
        expect(data[0]).toMatchObject({ score_count: 3, top_score: 400, my_rank: 2, my_score: 300, my_position: 2 });
        expect(places(data[0].top_scores)).toEqual([[1, 400], [2, 300]]);
        expect(places(data[0].neighbors)).toEqual([[1, 400], [2, 300]]);
        expect(hero).toMatchObject({ global_game_id: game, score_count: 3, top_score: 400, my_rank: 2 });
    });

    it('lists only the cards with a score in the window, and counts them', async () => {
        const played = await makeGame('Medieval Madness');
        const old = await makeGame('Attack From Mars');
        await makeGame('Never Played');
        await addScore(played, ME, 10);
        await addScore(played, LEON, 20, { engine: 'fx', at: '2026-02-01T00:00:00.000Z' });
        await addScore(old, ME, 10, { at: '2026-02-01T00:00:00.000Z' });

        const month = await list('?window=month');
        expect(month.data.map((c: any) => c.card_id)).toEqual([`${played}::simulation`]);
        expect(month.total).toBe(1);
        expect(month.hasMore).toBe(false);
        expect((await list('?window=year')).total).toBe(3);
        // Everything, the unplayed game's claim card included.
        expect((await list('')).total).toBe(4);
    });

    it('never features a game with nothing in the window', async () => {
        const game = await makeGame('Medieval Madness');
        await addScore(game, ME, 10, { at: '2025-02-01T00:00:00.000Z' });
        expect((await list('')).hero.global_game_id).toBe(game);
        expect(await list('?window=year')).toMatchObject({ data: [], total: 0, hasMore: false, hero: null });
    });

    it('sorts by the window, for popular, most scores and most recent', async () => {
        const busyThen = await makeGame('AAA Busy In Spring');
        const busyNow = await makeGame('ZZZ Busy Now');
        for (let i = 0; i < 5; i++) await addScore(busyThen, ME, i + 1, { at: '2026-03-01T00:00:00.000Z' });
        await addScore(busyThen, ME, 9, { at: '2026-12-02T00:00:00.000Z' });
        await addScore(busyNow, ME, 1, { at: '2026-12-10T00:00:00.000Z' });
        await addScore(busyNow, LEON, 2, { at: '2026-12-11T00:00:00.000Z' });

        for (const sort of ['popular', 'most_scores', 'most_recent']) {
            expect((await list(`?window=month&sort=${sort}`)).data.map((c: any) => c.name)).toEqual(['ZZZ Busy Now', 'AAA Busy In Spring']);
        }
        expect((await list('?sort=most_scores')).data[0].name).toBe('AAA Busy In Spring');
    });

    it('combines with the category chip, the room scope and the search', async () => {
        const room = await createTestRoom('the-room', 'The Room');
        const game = await makeGame('Medieval Madness');
        const other = await makeGame('Attack From Mars');
        await addScore(game, ME, 500, { roomId: null });
        await addScore(game, ME, 100, { roomId: room });
        await addScore(game, LEON, 90, { roomId: room, engine: 'fx' });
        await addScore(game, PETE, 80, { roomId: room, at: '2026-11-01T00:00:00.000Z' });
        await addScore(other, PETE, 80, { roomId: room });

        const narrowed = await list(`?window=month&scope=${room}&category=simulation&search=medieval`);
        expect(narrowed.data.map((c: any) => [c.card_id, c.top_score, c.score_count])).toEqual([[`${game}::simulation`, 100, 1]]);

        const page = await board(game, `?window=month&scope=${room}`);
        expect(page.categories.map((c: any) => [c.category, c.score_count]).sort()).toEqual([['arcade_style', 1], ['simulation', 1]]);
        expect(places((await board(game, `?window=month&scope=${room}&category=arcade_style`)).data)).toEqual([[1, 90]]);
        expect(places((await board(game, `?window=month&scope=${room}&category=simulation`)).data)).toEqual([[1, 100]]);
    });

    it('falls back to a board the window has when the asked-for one is empty in it', async () => {
        const game = await makeGame('Medieval Madness');
        await addScore(game, ME, 500, { at: '2026-03-01T00:00:00.000Z' });
        await addScore(game, LEON, 90, { engine: 'fx' });
        const page = await board(game, '?window=month&category=simulation');
        expect(page.categories.map((c: any) => c.category)).toEqual(['arcade_style']);
        expect(page.category).toBe('arcade_style');

        const none = await board(game, '?window=month&category=simulation&scope=nowhere');
        expect(none).toMatchObject({ categories: [], category: null, data: [], total: 0 });
    });

    it("narrows a player's drill-in to the window", async () => {
        const game = await makeGame('Medieval Madness');
        await addScore(game, ME, 900, { at: '2026-03-01T00:00:00.000Z' });
        await addScore(game, ME, 300);
        const get = (q: string) => request(app).get(`/api/global/scoreboard/${game}/players/${ME}/scores${q}`);
        expect((await get('?window=month')).body.scores.map((s: any) => s.score)).toEqual([300]);
        expect((await get('')).body.scores).toHaveLength(2);
    });

    it('never lists or counts an orphaned or deleted score', async () => {
        const db = await getDatabase();
        const game = await makeGame('Medieval Madness');
        const orphan = await addScore(game, ME, 900);
        const deleted = await addScore(game, LEON, 800);
        await db.run("UPDATE global_scores SET orphaned_at = datetime('now') WHERE id = ?", orphan);
        await db.run("UPDATE global_scores SET deleted_at = datetime('now') WHERE id = ?", deleted);
        expect((await list('?window=month')).total).toBe(0);
        expect((await board(game, '?window=month')).total).toBe(0);
    });
});

describe('the Friends slice', () => {
    it('is me and the players I follow, one way, renumbered with shared places', async () => {
        const game = await makeGame('Medieval Madness');
        for (const [id, name] of [[ME, 'Me'], [LEON, 'Leon'], [PETE, 'Pete'], [STRANGER, 'Stranger']] as const) await addProfile(id, name);
        await FriendsService.addFriendById(ME, LEON);
        await FriendsService.addFriendById(ME, PETE);
        await FriendsService.addFriendById(STRANGER, ME);

        await addScore(game, STRANGER, 900, { at: '2026-12-01T01:00:00.000Z' });
        await addScore(game, PETE, 500, { at: '2026-12-02T00:00:00.000Z' });
        await addScore(game, LEON, 500, { at: '2026-12-03T00:00:00.000Z' });
        await addScore(game, ME, 400, { at: '2026-12-04T00:00:00.000Z' });

        const page = await board(game, '?slice=friends', ME);
        expect(page.data.map((r: any) => [r.rank, r.discord_user_id])).toEqual([[1, PETE], [1, LEON], [3, ME]]);
        expect(page.total).toBe(3);
        expect(page.categories).toEqual([{ category: 'simulation', score_count: 3 }]);

        const { data } = await list('?slice=friends', ME);
        expect(data[0]).toMatchObject({ score_count: 3, top_score: 500, my_rank: 3, my_position: 3 });
        expect(places(data[0].top_scores)).toEqual([[1, 500], [1, 500], [3, 400]]);
        // The line above me is the second of the tied pair: a rank-based window (2..4) would lose it.
        expect(data[0].neighbors.map((n: any) => [n.position, n.rank, n.discord_user_id])).toEqual([[2, 1, LEON], [3, 3, ME]]);

        // The one who follows me sees only us two.
        expect((await board(game, '?slice=friends', STRANGER)).data.map((r: any) => r.discord_user_id)).toEqual([STRANGER, ME]);
    });

    it('shows the tied viewer the place they share', async () => {
        const game = await makeGame('Medieval Madness');
        await addProfile(LEON, 'Leon');
        await FriendsService.addFriendById(ME, LEON);
        await addScore(game, LEON, 500, { at: '2026-12-02T00:00:00.000Z' });
        await addScore(game, ME, 500, { at: '2026-12-03T00:00:00.000Z' });
        expect((await list('?slice=friends', ME)).data[0]).toMatchObject({ my_rank: 1, my_position: 2 });
    });

    it('lists only cards a friend or I have scored on', async () => {
        const mine = await makeGame('Mine');
        const theirs = await makeGame('Theirs');
        const strangers = await makeGame('Strangers');
        await addProfile(LEON, 'Leon');
        await FriendsService.addFriendById(ME, LEON);
        await addScore(mine, ME, 1);
        await addScore(theirs, LEON, 1);
        await addScore(strangers, STRANGER, 1);
        const res = await list('?slice=friends&sort=name_asc', ME);
        expect(res.data.map((c: any) => c.name)).toEqual(['Mine', 'Theirs']);
        expect(res.hero.name).not.toBe('Strangers');
    });

    it('combines with a window and keeps strangers out of the drill-in', async () => {
        const game = await makeGame('Medieval Madness');
        await addProfile(LEON, 'Leon');
        await FriendsService.addFriendById(ME, LEON);
        await addScore(game, LEON, 900, { at: '2026-05-01T00:00:00.000Z' });
        await addScore(game, LEON, 100);
        await addScore(game, STRANGER, 999);
        expect(places((await board(game, '?slice=friends&window=month', ME)).data)).toEqual([[1, 100]]);

        const drill = (key: string) => request(app)
            .get(`/api/global/scoreboard/${game}/players/${key}/scores?slice=friends&window=month`).set(auth(ME));
        expect((await drill(LEON)).body.scores.map((s: any) => s.score)).toEqual([100]);
        expect((await drill(STRANGER)).body.scores).toEqual([]);
    });

    it('finds a friend whose row only carries an iScored name linked to them', async () => {
        const db = await getDatabase();
        const game = await makeGame('Medieval Madness');
        await db.run('INSERT INTO user_mappings (iscored_username, discord_user_id) VALUES (?, ?)', 'LeonS', LEON);
        await FriendsService.addFriendById(ME, LEON);
        await addScore(game, 'iscored:leons', 700, { name: 'leons', submittedBy: null });
        await addScore(game, 'iscored:nobody', 800, { name: 'nobody', submittedBy: null });
        expect((await board(game, '?slice=friends', ME)).data.map((r: any) => r.discord_user_id)).toEqual([LEON]);
    });

    it('copes with more follows than SQLite has parameters for', async () => {
        const db = await getDatabase();
        const game = await makeGame('Medieval Madness');
        await db.run(
            `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 40000)
             INSERT INTO friendships (id, user_id, friend_user_id) SELECT 'f' || i, ?, CAST(200000000000000000 + i AS TEXT) FROM n`,
            ME,
        );
        await addScore(game, '200000000000040000', 5);
        expect((await board(game, '?slice=friends', ME)).total).toBe(1);
        expect((await list('?slice=friends', ME)).data[0].top_scores).toHaveLength(1);
    });
});

describe('friends across linked accounts', () => {
    const GOOGLE_LEON = 'google:5551';
    const GOOGLE_ME = 'google:5552';

    async function link(google: string, discord: string) {
        const { IdentityLinkService } = await import('../services/IdentityLinkService.js');
        await IdentityLinkService.createLink(google, discord);
    }

    it('follows a Google-only player, whose rows carry the same Google id', async () => {
        const game = await makeGame('Medieval Madness');
        await addProfile(GOOGLE_LEON, 'Leon');
        const res = await request(app).post('/api/me/friends').set(auth(ME)).send({ friendUserId: GOOGLE_LEON });
        expect(res.status).toBe(201);
        await addScore(game, GOOGLE_LEON, 700);
        expect((await board(game, '?slice=friends', ME)).data.map((r: any) => r.discord_user_id)).toEqual([GOOGLE_LEON]);
    });

    it('still matches after the friend links Discord, and Follow reads as on under the new id', async () => {
        const game = await makeGame('Medieval Madness');
        await addProfile(GOOGLE_LEON, 'Leon');
        await FriendsService.addFriendById(ME, GOOGLE_LEON);
        await addScore(game, GOOGLE_LEON, 700);
        await link(GOOGLE_LEON, LEON);

        expect((await board(game, '?slice=friends', ME)).data.map((r: any) => r.discord_user_id)).toEqual([LEON]);
        const friends = (await request(app).get('/api/me/friends').set(auth(ME))).body;
        expect(friends.map((f: any) => f.friend_user_id)).toEqual([LEON]);
        // Following them again adds no second row, and unfollowing removes the old one.
        await FriendsService.addFriendById(ME, LEON);
        expect(await FriendsService.getFriends(ME)).toHaveLength(1);
        await request(app).delete(`/api/me/friends/${LEON}`).set(auth(ME)).expect(200);
        expect(await FriendsService.getFriendIds(ME)).toEqual([]);
        expect((await board(game, '?slice=friends', ME)).total).toBe(0);
    });

    it('matches rows still written under the Google id of a friend followed by their Discord id', async () => {
        const game = await makeGame('Medieval Madness');
        await addProfile(LEON, 'Leon');
        await link(GOOGLE_LEON, LEON);
        await FriendsService.addFriendById(ME, LEON);
        await addScore(game, GOOGLE_LEON, 700); // a login token from before the link
        expect((await board(game, '?slice=friends', ME)).total).toBe(1);
    });

    it('keeps the follows a viewer made before linking their own account', async () => {
        const game = await makeGame('Medieval Madness');
        await addProfile(LEON, 'Leon');
        await addProfile(GOOGLE_ME, 'Me');
        await FriendsService.addFriendById(GOOGLE_ME, LEON);
        await link(GOOGLE_ME, ME);
        await addScore(game, LEON, 700);
        expect((await board(game, '?slice=friends', ME)).total).toBe(1);
        expect(await FriendsService.getPlayersWhoFriended(LEON)).toEqual([ME]);
    });

    it('lets a player on a Global board be followed though nothing else here knows them', async () => {
        const game = await makeGame('Medieval Madness');
        await addScore(game, LEON, 700);
        expect(await FriendsService.addFriendById(ME, LEON)).toEqual({ friendUserId: LEON });
        const unknown = await request(app).post('/api/me/friends').set(auth(ME)).send({ friendUserId: STRANGER });
        expect(unknown.status).toBe(404);
        expect(unknown.body.error).not.toContain(STRANGER);
    });

    it('will not let a player follow their own other login', async () => {
        await addProfile(ME, 'Me');
        await link(GOOGLE_ME, ME);
        const res = await request(app).post('/api/me/friends').set(auth(ME)).send({ friendUserId: GOOGLE_ME });
        expect(res.status).toBe(400);
    });
});

describe('degrading and caching', () => {
    it('reads friends as everyone for a signed-out viewer, and unknown values as the default', async () => {
        const game = await makeGame('Medieval Madness');
        await addScore(game, STRANGER, 900);
        // `popularity` reads SQLite's own clock, so it drifts between two reads.
        const steady = (body: any) => JSON.parse(JSON.stringify(body, (k, v) => (k === 'popularity' ? 0 : v)));
        const plain = steady(await list(''));
        __clearGlobalScoreboardCache();
        expect(steady(await list('?slice=friends'))).toEqual(plain);
        expect(steady(await list('?window=fortnight&slice=rivals'))).toEqual(plain);
        expect((await board(game, '?slice=friends')).total).toBe(1);
        expect((await board(game, '?window=month&slice=friends')).total).toBe(1);
        expect((await board(game, '?window=fortnight&slice=rivals', ME)).total).toBe(1);
    });

    it('leaves the default response without any of the narrowed keys', async () => {
        const game = await makeGame('Medieval Madness');
        await addScore(game, ME, 900);
        const row = (await list('', ME)).data[0];
        expect(row).not.toHaveProperty('my_position');
        expect(row.top_scores[0]).not.toHaveProperty('rank');
        expect(row.neighbors[0]).not.toHaveProperty('position');
    });

    it('keeps each window in its own anonymous cache entry, and a new month out of the last one', async () => {
        vi.setSystemTime(new Date('2026-11-30T23:59:50.000Z'));
        const game = await makeGame('Medieval Madness');
        await addScore(game, ME, 10, { at: '2026-11-10T00:00:00.000Z' });
        await addScore(game, LEON, 20, { at: '2026-02-01T00:00:00.000Z' });

        expect((await list('')).data[0].score_count).toBe(2);
        expect((await list('?window=month')).data[0].score_count).toBe(1);
        expect((await list('?window=year')).data[0].score_count).toBe(2);
        // Served from its entry (a new score does not show)...
        await addScore(game, PETE, 30, { at: '2026-11-30T23:59:51.000Z' });
        expect((await list('?window=month')).data[0].score_count).toBe(1);
        // ...until the month turns, well inside the entry's 30 seconds.
        vi.setSystemTime(new Date('2026-12-01T00:00:00.000Z'));
        expect((await list('?window=month')).data).toEqual([]);
    });

    it('never serves or stores a friends read through the anonymous cache', async () => {
        const game = await makeGame('Medieval Madness');
        await addScore(game, ME, 10);
        await addScore(game, STRANGER, 20);
        expect((await list('?slice=friends', ME)).data[0].score_count).toBe(1);
        const anonymous = (await list('?slice=friends')).data[0];
        expect(anonymous.score_count).toBe(2);
        expect(anonymous).not.toHaveProperty('my_rank');
        expect((await list('?slice=friends', ME)).data[0].score_count).toBe(1);
    });

    it('never reads or writes the stored leaderboard cache', async () => {
        const db = await getDatabase();
        const game = await makeGame('Medieval Madness');
        await addScore(game, ME, 10);
        const spies = (['get', 'all', 'run'] as const).map(m => vi.spyOn(db, m));
        await list('?slice=friends&window=month', ME);
        await list('?window=year');
        await board(game, '?slice=friends&window=month', ME);
        const sql = spies.flatMap(s => s.mock.calls.map(c => String(c[0])));
        spies.forEach(s => s.mockRestore());
        expect(sql.length).toBeGreaterThan(0);
        expect(sql.filter(q => q.includes('global_leaderboard_cache'))).toEqual([]);
    });
});
