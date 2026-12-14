import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import express from 'express';
import request from 'supertest';
import { setupTestDb, createTestRoom, createTestTournament, seedCatalogueGames } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { drainBackgroundTasks } from '../utils/backgroundTasks.js';
import { signToken } from '../api/auth.js';
import { activityAdminLog } from '../api/activityAdminMiddleware.js';
import { ScoreHistoryService } from '../services/ScoreHistoryService.js';
import { ScoreReportService } from '../services/ScoreReportService.js';
import { LeaderboardService } from '../services/LeaderboardService.js';
import { LobbyFeedService } from '../services/LobbyFeedService.js';
import { ScoreSyncPoller } from '../engine/ScoreSyncPoller.js';
import { IScoredApiClient } from '../engine/IScoredApiClient.js';
import { SCORE_PHOTOS_ROOT } from '../utils/scorePhotoCleanup.js';

/**
 * B47 - deleting or correcting ONE score touches that score's own card and
 * copies, never another tournament's, another run's or another kept score's.
 */

const NAME = 'Bad Girls from Space';

let app: express.Express;
let roomId: string;
let daily: string;
let weekly: string;
let link: string;

async function addGame(opts: {
    tournamentId?: string | null; status?: string; start?: string | null; iscoredId?: string | null; globalGameId?: string | null;
    /** The row a lookup by name alone would pick. */
    newer?: boolean;
} = {}): Promise<string> {
    const db = await getDatabase();
    const id = crypto.randomUUID();
    await db.run(
        `INSERT INTO games (id, tournament_id, name, status, start_date, iscored_id, game_room_id, global_game_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        id, opts.tournamentId === undefined ? daily : opts.tournamentId, NAME, opts.status ?? 'ACTIVE',
        opts.start === undefined ? '2026-11-01T00:00:00.000Z' : opts.start, opts.iscoredId ?? null, roomId, opts.globalGameId ?? null);
    if (opts.newer) await db.run(`UPDATE games SET created_at = datetime('now', '+1 day') WHERE id = ?`, id);
    return id;
}

/** One web score as the submit path leaves it (no game id), with its community copy and, with `fanOut`, its Global copy. */
async function addScore(opts: {
    user?: string; score: number; tournamentId?: string | null; gameId?: string | null; at?: string; name?: string;
    source?: string; globalGameId?: string | null; photo?: string | null; fanOut?: string;
}): Promise<number> {
    const db = await getDatabase();
    const user = opts.user ?? 'Ann';
    const source = opts.source ?? 'community';
    const at = opts.at ?? '2026-11-02 12:00:00';
    const res = await db.run(
        `INSERT INTO score_history (game_name, game_room_id, game_id, iscored_username, discord_user_id, score, source, photo_url,
             submitted_from_room_id, submitted_during_tournament_id, submitted_by_user_id, global_game_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        opts.name ?? NAME, roomId, opts.gameId ?? null, user, `id-${user}`, opts.score, source, opts.photo ?? null,
        roomId, opts.tournamentId === undefined ? daily : opts.tournamentId, `id-${user}`, opts.globalGameId ?? null, at);
    if (source === 'community') {
        await db.run(
            `INSERT INTO community_scores (game_name, game_room_id, iscored_username, discord_user_id, score, submitted_by_user_id, photo_url, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, opts.name ?? NAME, roomId, user, `id-${user}`, opts.score, `id-${user}`, opts.photo ?? null, at);
    }
    if (opts.fanOut) await addGlobal({ user, score: opts.score, game: opts.fanOut, at, photo: opts.photo ?? null });
    return res.lastID!;
}
async function addGlobal(o: { user?: string; score: number; game: string; at?: string; photo?: string | null }): Promise<string> {
    const id = crypto.randomUUID();
    const user = o.user ?? 'Ann';
    await (await getDatabase()).run(
        `INSERT INTO global_scores (id, global_game_id, player_id, iscored_username, score, origin_type, origin_game_room_id, photo_url, submitted_at)
         VALUES (?, ?, ?, ?, ?, 'room', ?, ?, ?)`,
        id, o.game, `id-${user}`, user, o.score, roomId, o.photo ?? null, o.at ?? '2026-11-02 12:00:00');
    return id;
}
async function addSubmission(gameId: string, score: number, user = 'Ann') {
    await (await getDatabase()).run(
        `INSERT INTO submissions (id, game_id, discord_user_id, iscored_username, score, timestamp, submitted_by_user_id) VALUES (?, ?, 'COMMUNITY', ?, ?, 'then', ?)`,
        `${gameId}-${user.toLowerCase()}`, gameId, user, score, `id-${user}`);
}
const best = async (gameId: string, user = 'ann') =>
    (await (await getDatabase()).get<{ score: number }>('SELECT score FROM submissions WHERE id = ?', `${gameId}-${user}`))?.score;
const stones = async () =>
    (await (await getDatabase()).all<Array<{ game_id: string; suppressed_score: number }>>(
        'SELECT game_id, suppressed_score FROM deleted_score_suppressions')).map(s => [s.game_id, s.suppressed_score]);
const count = async (table: string, where = '1=1', ...args: unknown[]) =>
    (await (await getDatabase()).get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, ...args))!.n;
const del = async (id: number) => ScoreHistoryService.deleteEvent((await ScoreHistoryService.getDeletableRow(id))!, 'id-Ann');
const correct = async (id: number, score: number) =>
    ScoreHistoryService.correctScore((await ScoreHistoryService.getDeletableRow(id))!, score, 'id-Ann');
const admin = () => signToken({ role: 'room_admin', discordId: 'admin-1', username: 'Admin', gameRoomIds: [roomId] });
const player = (user = 'Ann') => signToken({ role: 'player', discordId: `id-${user}`, username: user, gameRoomIds: [] });
const as = (t: string, r: request.Test) => r.set('Authorization', `Bearer ${t}`);
const settle = drainBackgroundTasks;

beforeEach(async () => {
    await setupTestDb();
    roomId = await createTestRoom('b47', 'B47 Room');
    daily = await createTestTournament(roomId, { name: 'Daily Grind' });
    weekly = await createTestTournament(roomId, { name: 'Weekly' });
    await seedCatalogueGames(NAME, 'Taxi');
    link = (await (await getDatabase()).get<{ id: string }>('SELECT id FROM global_games WHERE name = ?', NAME))!.id;
    app = express();
    app.use(express.json());
    const { default: roomsRouter } = await import('../api/routes/rooms.js');
    app.use('/api/rooms/:roomId', activityAdminLog);
    app.use('/api/rooms', roomsRouter);
});
afterEach(() => { vi.restoreAllMocks(); });

describe('which card a deleted web score belongs to', () => {
    it('two tournaments run the table: only its own gets the tombstone and the new best', async () => {
        const d = await addGame({ start: '2026-11-01T00:00:00.000Z' });
        const w = await addGame({ tournamentId: weekly, newer: true });
        const gone = await addScore({ score: 900 });
        await addScore({ score: 400, at: '2026-11-02 13:00:00' });
        await addScore({ score: 700, tournamentId: weekly });
        await addSubmission(d, 900);
        await addSubmission(w, 700);

        await del(gone);

        expect(await stones()).toEqual([[d, 900]]);
        expect(await best(d)).toBe(400);
        expect(await best(w)).toBe(700);
    });

    it('a score of an earlier run leaves the live run alone', async () => {
        const old = await addGame({ status: 'COMPLETED', start: '2026-09-01T00:00:00.000Z' });
        const live = await addGame();
        const gone = await addScore({ score: 900, at: '2026-09-02 10:00:00' });
        await addScore({ score: 500 });
        await addSubmission(old, 900);
        await addSubmission(live, 500);
        const cached = await LeaderboardService.getForGame(live);
        expect(cached.map(r => r.score)).toEqual([500]);

        await del(gone);

        expect(await stones()).toEqual([[old, 900]]);
        expect(await best(old)).toBeUndefined();
        expect(await best(live)).toBe(500);
        expect(await count('leaderboard_cache', 'game_id = ?', live)).toBe(1);
    });

    it('free play, and a score whose card was removed, touch no card at all', async () => {
        const live = await addGame({ tournamentId: weekly });
        await addSubmission(live, 300);
        await addScore({ score: 300, tournamentId: weekly });
        await del(await addScore({ score: 900, tournamentId: null }));
        await del(await addScore({ score: 800 }));
        expect(await stones()).toEqual([]);
        expect(await best(live)).toBe(300);
    });

    it('free play typed on a closed card: the closed card does not keep a best that was deleted', async () => {
        const closed = await addGame({ status: 'COMPLETED', start: '2026-09-01T00:00:00.000Z' });
        await addScore({ score: 200, at: '2026-09-02 10:00:00' });
        const late = await addScore({ score: 900, tournamentId: null });
        await addSubmission(closed, 900);
        await del(late);
        expect(await best(closed)).toBe(200);
        expect(await stones()).toEqual([]);
    });

    it('a live card whose catalogue link differs from the score\'s still gets its tombstone', async () => {
        await (await getDatabase()).run(`INSERT INTO global_games (id, name, type, status, manufacturer, year) VALUES ('other-gg', ?, 'pinball', 'approved', 'Someone', 1970)`, NAME);
        const d = await addGame({ globalGameId: link });
        await del(await addScore({ score: 900, globalGameId: 'other-gg' }));
        expect(await stones()).toEqual([[d, 900]]);
    });

    it('a deleted score on a live card does not come back from iScored', async () => {
        const d = await addGame({ iscoredId: 'ISC1' });
        await addGame({ tournamentId: weekly, newer: true });
        const gone = await addScore({ score: 900 });
        await addSubmission(d, 900);
        await del(gone);
        vi.spyOn(IScoredApiClient.prototype, 'getAllScores').mockResolvedValue({
            scores: [{ game: 'ISC1', gameName: NAME, name: 'Ann', score: '900' }, { game: 'ISC1', gameName: NAME, name: 'Bob', score: '5' }],
        } as any);
        await (ScoreSyncPoller.getInstance() as any).pollOneAccount(
            await getDatabase(), { username: 'a', password: 'p', publicUrl: 'https://iscored.info/a', gameroomName: 'a', source: 'room' },
            [roomId], new Map(), new Map(), new Set());
        await settle();
        expect((await (await getDatabase()).all('SELECT iscored_username AS n FROM score_history')).map((r: any) => r.n)).toEqual(['Bob']);
        expect(await best(d)).toBeUndefined();
    });

    it('a correction recomputes its own card only', async () => {
        const d = await addGame();
        const w = await addGame({ tournamentId: weekly, start: '2026-11-05T00:00:00.000Z' });
        const typo = await addScore({ score: 9000 });
        await addScore({ score: 700, tournamentId: weekly, at: '2026-11-06 10:00:00' });
        await addSubmission(d, 9000);
        await addSubmission(w, 700);
        await correct(typo, 600);
        expect(await best(d)).toBe(600);
        expect(await best(w)).toBe(700);
    });

    it('a player may correct a score on either of two live cards of the table', async () => {
        await addGame();
        await addGame({ tournamentId: weekly, newer: true });
        const id = await addScore({ score: 9000 });
        await as(player(), request(app).patch(`/api/rooms/${roomId}/score-history/${id}/score`)).send({ score: 600 }).expect(200);
    });

    it('a score of an earlier run in the same tournament stays locked to its player', async () => {
        await addGame({ status: 'COMPLETED', start: '2026-09-01T00:00:00.000Z' });
        await addGame();
        const id = await addScore({ score: 9000, at: '2026-09-02 10:00:00' });
        await as(player(), request(app).patch(`/api/rooms/${roomId}/score-history/${id}/score`)).send({ score: 600 }).expect(403);
    });
});

describe('the other ways a score is removed', () => {
    it('Manage Scores: removing a player from a game leaves their other tournament, other run and free play', async () => {
        await addGame({ status: 'COMPLETED', start: '2026-09-01T00:00:00.000Z' });
        const d = await addGame();
        await addGame({ tournamentId: weekly });
        const keep = [
            await addScore({ score: 1, at: '2026-09-02 10:00:00' }),
            await addScore({ score: 2, tournamentId: weekly }),
            await addScore({ score: 3, tournamentId: null }),
        ];
        await addScore({ score: 900 });
        await addScore({ score: 800 });
        await addSubmission(d, 900);
        await as(admin(), request(app).delete(`/api/rooms/${roomId}/admin/games/${d}/submissions/${d}-ann`)).expect(200);
        expect((await (await getDatabase()).all('SELECT id FROM score_history ORDER BY id')).map((r: any) => r.id)).toEqual(keep);
        expect(await stones()).toEqual([[d, 900]]);
    });

    it('Manage Scores: the pencil opens this card\'s score, not another tournament\'s equal one', async () => {
        const d = await addGame();
        await addGame({ tournamentId: weekly });
        await addScore({ score: 900, tournamentId: weekly, at: '2026-11-02 09:00:00' });
        const mine = await addScore({ score: 900 });
        await addSubmission(d, 900);
        const { body } = await request(app).get(`/api/rooms/${roomId}/leaderboard/${d}/submissions`).expect(200);
        expect(body[0]).toMatchObject({ history_id: mine, history_source: 'community' });
    });

    it('a ban that deletes a web score leaves the tombstone on that score\'s own card', async () => {
        const d = await addGame();
        await addGame({ tournamentId: weekly, newer: true });
        await addScore({ score: 900 });
        await ScoreReportService.ban('id-Ann', 'admin-1', null, undefined, roomId, 'delete');
        expect(await count('score_history')).toBe(0);
        expect(await stones()).toEqual([[d, 900]]);
    });
});

describe('the community and Global copies of one score', () => {
    const communityIds = async () => (await (await getDatabase()).all('SELECT id FROM community_scores ORDER BY id')).map((r: any) => r.id);
    const liveGlobal = async () => (await (await getDatabase()).all('SELECT id FROM global_scores WHERE deleted_at IS NULL')).map((r: any) => r.id);

    it('one play on two boards: deleting one keeps the other\'s copies, deleting both clears them', async () => {
        await addGame({ globalGameId: link });
        await addGame({ tournamentId: weekly, globalGameId: link });
        const a = await addScore({ score: 900, globalGameId: link, fanOut: link });
        const b = await addScore({ score: 900, globalGameId: link, tournamentId: weekly, at: '2026-11-02 12:05:00' });
        const [, second] = await communityIds();

        await del(a);
        expect(await communityIds()).toEqual([second]);
        expect(await liveGlobal()).toHaveLength(1);

        await del(b);
        expect(await communityIds()).toEqual([]);
        expect(await liveGlobal()).toHaveLength(0);
    });

    it('two identical copies and one score: one goes, the one sent at the same moment', async () => {
        await addGame({ globalGameId: link });
        await addGlobal({ score: 900, game: link, at: '2026-11-01 08:00:00' });
        const id = await addScore({ score: 900, globalGameId: link, fanOut: link });
        await del(id);
        const left = await (await getDatabase()).all('SELECT submitted_at FROM global_scores WHERE deleted_at IS NULL');
        expect(left).toEqual([{ submitted_at: '2026-11-01 08:00:00' }]);
    });

    it('never another table\'s Global copy of the same number', async () => {
        const taxi = (await (await getDatabase()).get<{ id: string }>(`SELECT id FROM global_games WHERE name = 'Taxi'`))!.id;
        await addScore({ score: 900, name: 'Taxi', globalGameId: taxi, fanOut: taxi });
        await del(await addScore({ score: 900, globalGameId: link }));
        await del(await addScore({ score: 900, globalGameId: null }));
        expect(await liveGlobal()).toHaveLength(1);
    });

    it('a photo a kept score still shows stays on disk', async () => {
        const dir = path.join(SCORE_PHOTOS_ROOT, roomId);
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, 'b47.jpg');
        fs.writeFileSync(file, 'x');
        const photo = `/api/score-photos/${roomId}/b47.jpg`;
        const a = await addScore({ score: 900, photo, source: 'vpx' });
        const b = await addScore({ score: 900, photo, source: 'vpx', tournamentId: weekly });
        await del(a);
        expect(fs.existsSync(file)).toBe(true);
        await del(b);
        expect(fs.existsSync(file)).toBe(false);
        fs.rmSync(dir, { recursive: true, force: true });
    });
});

describe('the Lobby line of a deleted score', () => {
    const line = (o: Partial<Parameters<typeof LobbyFeedService.emit>[0]>) => LobbyFeedService.emit({
        gameRoomId: roomId, type: 'score_posted', title: 'x', playerId: 'id-Ann', gameName: NAME, metadata: { score: 900, username: 'Ann' }, ...o,
    });
    const titles = async () => (await (await getDatabase()).all('SELECT title FROM lobby_feed_events ORDER BY id')).map((r: any) => r.title);

    it('goes with it, and nothing else does', async () => {
        await addGame();
        const id = await addScore({ score: 900 });
        await line({ title: 'posted' });
        await line({ title: 'first place', type: 'new_high_score' });
        await line({ title: 'friend', type: 'friend_score', targetUserId: 'id-Bob', metadata: { score: 900 } });
        await line({ title: 'admin post', source: 'admin' });
        await line({ title: 'another score', metadata: { score: 901 } });
        await line({ title: 'another player', playerId: 'id-Bob' });
        await line({ title: 'another table', gameName: 'Taxi' });
        await line({ title: 'milestone', type: 'milestone' });
        await del(id);
        expect(await titles()).toEqual(['admin post', 'another score', 'another player', 'another table', 'milestone']);
    });

    it('stays while a kept score still explains it', async () => {
        await addGame();
        await addGame({ tournamentId: weekly });
        const a = await addScore({ score: 900 });
        const b = await addScore({ score: 900, tournamentId: weekly });
        await line({ title: 'posted' });
        await del(a);
        expect(await titles()).toEqual(['posted']);
        await del(b);
        expect(await titles()).toEqual([]);
    });
});

describe('Remove game', () => {
    it('keeping the scores writes one activity row', async () => {
        const g = await addGame();
        await addScore({ score: 900 });
        await as(admin(), request(app).delete(`/api/rooms/${roomId}/admin/games/${g}`)).expect(200);
        await settle();
        const rows = await (await getDatabase()).all('SELECT category, event_type, summary, tournament_id, game_id, actor_user_id FROM activity_log');
        expect(rows).toEqual([expect.objectContaining({
            category: 'lifecycle', event_type: 'rotation_game_deleted', summary: `${NAME} removed, its scores kept`,
            tournament_id: daily, game_id: g, actor_user_id: 'admin-1',
        })]);
    });

    it('a pinned game: not on the board, so never offered there; Game States lists and deletes it', async () => {
        const pin = await addGame({ tournamentId: null });
        const { body: board } = await request(app).get(`/api/rooms/${roomId}/leaderboard`).expect(200);
        expect(JSON.stringify(board)).not.toContain(pin);
        const { body: states } = await as(admin(), request(app).get(`/api/rooms/${roomId}/admin/game-states`)).expect(200);
        expect(JSON.stringify(states)).toContain(pin);
        await as(admin(), request(app).delete(`/api/rooms/${roomId}/admin/game-states/${pin}`)).send({ confirm: true, force: true }).expect(200);
        expect(await count('games')).toBe(0);
    });
});
