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
import { GameRoomSettingsService } from '../services/GameRoomSettingsService.js';
import { LobbyFeedService } from '../services/LobbyFeedService.js';
import { RoomScoresService } from '../services/RoomScoresService.js';
import { ScoreSyncPoller } from '../engine/ScoreSyncPoller.js';
import { IScoredApiClient } from '../engine/IScoredApiClient.js';
import { IScoredSessionRegistry } from '../engine/IScoredSessionRegistry.js';
import { SCORE_PHOTOS_ROOT } from '../utils/scorePhotoCleanup.js';
import type { IScoredClient } from '../engine/IScoredClient.js';

/** B22 - "Also delete every score" on Remove game, and "Remove this table" on a name-only card. */

const NAME = 'Bad Girls from Space';

let app: express.Express;
let roomId: string;
let tId: string;
const deleteGame = vi.fn(async () => true);

async function addGame(opts: {
    tournamentId?: string | null; name?: string; status?: string; start?: string | null;
    iscoredId?: string | null; globalGameId?: string | null; room?: string;
} = {}): Promise<string> {
    const db = await getDatabase();
    const id = crypto.randomUUID();
    await db.run(
        `INSERT INTO games (id, tournament_id, name, status, start_date, iscored_id, game_room_id, global_game_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        id, opts.tournamentId === undefined ? tId : opts.tournamentId, opts.name ?? NAME, opts.status ?? 'ACTIVE',
        opts.start === undefined ? '2026-11-01T00:00:00.000Z' : opts.start, opts.iscoredId ?? null, opts.room ?? roomId, opts.globalGameId ?? null);
    return id;
}

/** One score as the real writers leave it: the history row, its community twin, its Global copy. */
async function addScore(opts: {
    user: string; score: number; tournamentId?: string | null; gameId?: string | null; at?: string; name?: string;
    source?: string; globalGameId?: string | null; photo?: string | null; fanOut?: string; accountId?: string | null; room?: string;
}): Promise<number> {
    const db = await getDatabase();
    const account = opts.accountId === undefined ? `id-${opts.user}` : opts.accountId;
    const source = opts.source ?? 'community';
    const res = await db.run(
        `INSERT INTO score_history (game_name, game_room_id, game_id, iscored_username, discord_user_id, score, source, photo_url,
             submitted_from_room_id, submitted_during_tournament_id, submitted_by_user_id, global_game_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        opts.name ?? NAME, opts.room ?? roomId, opts.gameId ?? null, opts.user, account ?? 'SYSTEM', opts.score, source, opts.photo ?? null,
        opts.room ?? roomId, opts.tournamentId === undefined ? tId : opts.tournamentId, account, opts.globalGameId ?? null,
        opts.at ?? '2026-11-02 12:00:00');
    if (source === 'community') {
        await db.run(
            `INSERT INTO community_scores (game_name, game_room_id, iscored_username, discord_user_id, score, submitted_by_user_id)
             VALUES (?, ?, ?, ?, ?, ?)`, opts.name ?? NAME, opts.room ?? roomId, opts.user, account ?? 'ANON', opts.score, account);
    }
    if (opts.fanOut) {
        await db.run(
            `INSERT INTO global_scores (id, global_game_id, player_id, iscored_username, score, origin_type, origin_game_room_id, submitted_at)
             VALUES (?, ?, ?, ?, ?, 'room', ?, datetime('now'))`,
            crypto.randomUUID(), opts.fanOut, account, opts.user, opts.score, opts.room ?? roomId);
    }
    return res.lastID!;
}

const gg = async (name: string) =>
    (await (await getDatabase()).get<{ id: string }>('SELECT id FROM global_games WHERE name = ?', name))!.id;
const count = async (table: string, where = '1=1', ...args: unknown[]) =>
    (await (await getDatabase()).get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, ...args))!.n;
const token = (rooms: string[] = [roomId], role: 'room_admin' | 'player' = 'room_admin') =>
    signToken({ role, discordId: 'admin-1', username: 'Admin', gameRoomIds: rooms });
const auth = (r: request.Test, t = token()) => r.set('Authorization', `Bearer ${t}`);

const previewGame = (gameId: string) => auth(request(app).get(`/api/rooms/${roomId}/admin/games/${gameId}/score-removal`));
const removeGame = (gameId: string, check: string) =>
    auth(request(app).delete(`/api/rooms/${roomId}/admin/games/${gameId}`).query({ scores: 'delete', check }));
const previewTable = (name = NAME) => auth(request(app).get(`/api/rooms/${roomId}/admin/name-only-table`).query({ name }));
const removeTable = (check: string, name = NAME) =>
    auth(request(app).delete(`/api/rooms/${roomId}/admin/name-only-table`).query({ name, check }));
const settle = drainBackgroundTasks;

beforeEach(async () => {
    await setupTestDb();
    roomId = await createTestRoom('b22', 'B22 Room');
    tId = await createTestTournament(roomId, { name: 'Daily Grind' });
    await seedCatalogueGames(NAME);
    deleteGame.mockClear();
    IScoredSessionRegistry.getInstance().setClientFactoryForTests(() => ({
        connect: async () => {}, disconnect: async () => {}, deleteGame,
    } as unknown as IScoredClient));
    app = express();
    app.use(express.json());
    const { default: roomsRouter } = await import('../api/routes/rooms.js');
    app.use('/api/rooms/:roomId', activityAdminLog);
    app.use('/api/rooms', roomsRouter);
});

afterEach(async () => {
    vi.restoreAllMocks();
    IScoredSessionRegistry.getInstance().setClientFactoryForTests(null);
    await IScoredSessionRegistry.getInstance().shutdown();
});

describe('Remove game with its scores', () => {
    it('deletes the scores, twins, Global copies, lobby lines and photo files it named, with one audit and one activity row', async () => {
        const g = await addGame({ globalGameId: await gg(NAME) });
        const dir = path.join(SCORE_PHOTOS_ROOT, roomId);
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, 'b22.jpg');
        fs.writeFileSync(file, 'x');
        await addScore({ user: 'Ann', score: 500, photo: `/api/score-photos/${roomId}/b22.jpg`, fanOut: await gg(NAME) });
        await addScore({ user: 'Ann', score: 400 });
        await addScore({ user: 'Bob', score: 300, source: 'sync', accountId: null, gameId: g });
        const db = await getDatabase();
        for (const [u, s] of [['Ann', 500], ['Bob', 300]]) {
            await db.run(`INSERT INTO submissions (id, game_id, discord_user_id, iscored_username, score, timestamp) VALUES (?, ?, 'x', ?, ?, 'now')`,
                `${g}-${String(u).toLowerCase()}`, g, u, s);
        }
        await LobbyFeedService.emit({ gameRoomId: roomId, type: 'score_posted', title: 'Ann submitted 500', playerId: 'id-Ann', gameName: NAME, metadata: { score: 500 } });
        await LobbyFeedService.emit({ gameRoomId: roomId, type: 'score_posted', title: 'other table', playerId: 'id-Ann', gameName: 'Taxi', metadata: { score: 500 } });

        const { body: p } = await previewGame(g).expect(200);
        expect(p).toMatchObject({ gameName: NAME, scores: 3, players: 2, photos: 1, globalCopies: 1, kept: 0, statsOnly: 0 });
        expect(await count('score_history')).toBe(3);

        await removeGame(g, p.check).expect(200);
        await settle();

        expect(await count('score_history')).toBe(0);
        expect(await count('community_scores')).toBe(0);
        expect(await count('submissions')).toBe(0);
        expect(await count('games')).toBe(0);
        expect(await count('global_scores', 'deleted_at IS NULL')).toBe(0);
        expect(fs.existsSync(file)).toBe(false);
        expect((await db.all('SELECT title FROM lobby_feed_events')).map((r: any) => r.title)).toEqual(['other table']);

        const audit = await db.all('SELECT action, details FROM audit_log');
        expect(audit).toHaveLength(1);
        expect(JSON.parse(audit[0].details)).toMatchObject({ scoresRetained: false, scores: 3, players: 2, photos: 1, globalCopies: 1 });
        const activity = await db.all('SELECT summary FROM activity_log');
        expect(activity.map((a: any) => a.summary)).toEqual([
            `${NAME} deleted with 3 scores by 2 players, 1 photo, 1 Global Scoreboard copy`,
        ]);
    });

    it('keeps every score when the box is not ticked', async () => {
        const g = await addGame();
        await addScore({ user: 'Ann', score: 500 });
        await auth(request(app).delete(`/api/rooms/${roomId}/admin/games/${g}`)).expect(200);
        expect(await count('score_history')).toBe(1);
        expect(await count('games')).toBe(0);
    });

    it('keeps other tournaments, other runs, free play, pins, other rooms and another catalogue game of the name', async () => {
        const db = await getDatabase();
        const link = await gg(NAME);
        await db.run(`INSERT INTO global_games (id, name, type, status, manufacturer, year) VALUES ('other-gg', ?, 'pinball', 'approved', 'Someone', 1970)`, NAME);
        const weekly = await createTestTournament(roomId, { name: 'Weekly' });
        const otherRoom = await createTestRoom('b22-other', 'Other');
        await addGame({ status: 'COMPLETED', start: '2026-09-01T00:00:00.000Z' });
        const live = await addGame({ tournamentId: weekly });
        const g = await addGame({ globalGameId: link });

        const keep = [
            await addScore({ user: 'OldRun', score: 1, at: '2026-09-02 10:00:00' }),
            await addScore({ user: 'Weekly', score: 2, tournamentId: weekly }),
            await addScore({ user: 'WeeklyStamped', score: 3, tournamentId: weekly, gameId: live, source: 'sync' }),
            await addScore({ user: 'Free', score: 4, tournamentId: null }),
            await addScore({ user: 'OtherGame', score: 5, globalGameId: 'other-gg' }),
            await addScore({ user: 'OtherTable', score: 6, name: 'Taxi' }),
            await addScore({ user: 'OtherRoom', score: 7, room: otherRoom }),
        ];
        await addScore({ user: 'Mine', score: 8, globalGameId: link });
        await addScore({ user: 'MineToo', score: 9 });

        const { body: p } = await previewGame(g).expect(200);
        expect(p).toMatchObject({ scores: 2, players: 2, kept: 5 });
        await removeGame(g, p.check).expect(200);
        expect((await db.all('SELECT id FROM score_history ORDER BY id')).map((r: any) => r.id)).toEqual(keep);
        // Another live card of the name gets no tombstone from this.
        expect(await count('deleted_score_suppressions', 'game_id = ?', live)).toBe(0);
    });

    it('one play on two boards: the kept score keeps the one Global copy and the photo', async () => {
        const link = await gg(NAME);
        const weekly = await createTestTournament(roomId, { name: 'Weekly' });
        await addGame({ tournamentId: weekly, globalGameId: link });
        const g = await addGame({ globalGameId: link });
        await addScore({ user: 'Ann', score: 500, source: 'vpx', fanOut: link, globalGameId: link, photo: '/api/score-photos/x/p.jpg' });
        await addScore({ user: 'Ann', score: 500, source: 'vpx', globalGameId: link, tournamentId: weekly, photo: '/api/score-photos/x/p.jpg' });
        const { body: p } = await previewGame(g).expect(200);
        expect(p).toMatchObject({ scores: 1, globalCopies: 0, photos: 0, kept: 1 });
        await removeGame(g, p.check).expect(200);
        expect(await count('global_scores', 'deleted_at IS NULL')).toBe(1);
        // A cabinet's replay of the play is stopped, as after a single delete (ADR 0024).
        expect(await count('auto_score_suppressions')).toBe(1);
    });

    it('never counts or deletes another table\'s Global copy of the same score', async () => {
        await seedCatalogueGames('Taxi');
        const g = await addGame({ globalGameId: await gg(NAME) });
        await addScore({ user: 'Ann', score: 1000 });
        await addScore({ user: 'Ann', score: 1000, name: 'Taxi', fanOut: await gg('Taxi') });
        const { body: p } = await previewGame(g).expect(200);
        expect(p.globalCopies).toBe(0);
        await removeGame(g, p.check).expect(200);
        expect(await count('global_scores', 'deleted_at IS NULL')).toBe(1);
    });

    it('refuses when a score landed since the preview, and deletes nothing', async () => {
        const g = await addGame();
        await addScore({ user: 'Ann', score: 500 });
        const { body: p } = await previewGame(g).expect(200);
        await addScore({ user: 'Bob', score: 600 });
        const res = await removeGame(g, p.check).expect(409);
        expect(res.body.error).toMatch(/changed since you opened this, so nothing was deleted/);
        expect(await count('score_history')).toBe(2);
        expect(await count('games')).toBe(1);
        expect(await count('audit_log')).toBe(0);
    });

    it('a failure part way stops, says how far it got, and leaves the game and the rest', async () => {
        const g = await addGame({ iscoredId: 'ISC1' });
        for (let i = 0; i < 5; i++) await addScore({ user: `P${i}`, score: i + 1 });
        const { body: p } = await previewGame(g).expect(200);
        const real = ScoreHistoryService.deleteEvent.bind(ScoreHistoryService);
        let n = 0;
        vi.spyOn(ScoreHistoryService, 'deleteEvent').mockImplementation(async (...a) => {
            if (++n === 3) throw new Error('disk full');
            return real(...a);
        });
        const res = await removeGame(g, p.check).expect(500);
        expect(res.body.error).toMatch(/2 of 5 scores were deleted, the rest are still there/);
        expect(await count('score_history')).toBe(3);
        expect(await count('games')).toBe(1);
        expect(deleteGame).not.toHaveBeenCalled();
        const db = await getDatabase();
        expect(await db.all('SELECT severity, summary FROM activity_log')).toEqual([
            { severity: 'problem', summary: `Removing ${NAME} stopped part way: 2 of 5 scores deleted` },
        ]);
        expect(await count('audit_log')).toBe(1);

        vi.mocked(ScoreHistoryService.deleteEvent).mockRestore();
        const { body: again } = await previewGame(g).expect(200);
        expect(again.scores).toBe(3);
        await removeGame(g, again.check).expect(200);
        expect(await count('score_history')).toBe(0);
    });

    it('says so when the scores went but the game could not', async () => {
        const g = await addGame();
        await addScore({ user: 'Ann', score: 500 });
        const { body: p } = await previewGame(g).expect(200);
        const db = await getDatabase();
        await db.exec(`CREATE TRIGGER no_delete BEFORE DELETE ON games BEGIN SELECT RAISE(ABORT, 'no'); END`);
        const res = await removeGame(g, p.check).expect(500);
        expect(res.body.error).toBe('The scores were deleted, but the game could not be removed. Try again.');
        expect(await db.all('SELECT severity, summary FROM activity_log')).toEqual([
            { severity: 'problem', summary: `Removing ${NAME} stopped part way: 1 of 1 scores deleted` },
        ]);
        expect(await count('audit_log')).toBe(1);
        await db.exec('DROP TRIGGER no_delete');
        const { body: again } = await previewGame(g).expect(200);
        expect(again.scores).toBe(0);
        await removeGame(g, again.check).expect(200);
        expect(await count('games')).toBe(0);
    });

    it('a long removal is answered while it runs, refuses a second press, and still ends with one row each', async () => {
        const g = await addGame();
        await addScore({ user: 'Ann', score: 500 });
        const { body: p } = await previewGame(g).expect(200);
        const real = ScoreHistoryService.deleteEvent.bind(ScoreHistoryService);
        let go!: () => void, started!: () => void;
        const gate = new Promise<void>(r => { go = r; });
        const running = new Promise<void>(r => { started = r; });
        vi.spyOn(ScoreHistoryService, 'deleteEvent').mockImplementation(async (...a) => { started(); await gate; return real(...a); });
        // Only the answer timer is this long; let it fire at once.
        const realTimeout = globalThis.setTimeout;
        vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number, ...a: unknown[]) =>
            realTimeout(fn, ms === 45_000 ? 50 : ms, ...a)) as typeof setTimeout);

        const first = removeGame(g, p.check).then(r => r);
        await running;
        const second = await removeGame(g, p.check).expect(409);
        expect(second.body.error).toMatch(/already being deleted/);
        const res = await first;
        expect(res.status).toBe(202);
        expect(res.body).toEqual({ stillRunning: true });
        expect(await count('score_history')).toBe(1);

        go();
        await vi.waitFor(async () => expect(await count('audit_log')).toBe(1));
        await new Promise(r => realTimeout(r, 30));
        expect(await count('games')).toBe(0);
        const db = await getDatabase();
        expect((await db.all(`SELECT summary FROM activity_log WHERE summary LIKE '%deleted%'`)).map((a: any) => a.summary))
            .toEqual([`${NAME} deleted with 1 score by 1 player`]);
    });

    it('is for this room\'s admins only', async () => {
        const g = await addGame();
        const other = await createTestRoom('b22-x', 'X');
        const url = `/api/rooms/${roomId}/admin/games/${g}`;
        await request(app).get(`${url}/score-removal`).expect(401);
        await auth(request(app).get(`${url}/score-removal`), token([other])).expect(403);
        await auth(request(app).delete(`${url}?scores=delete&check=x`), token([], 'player')).expect(403);
        // Another room's admin cannot reach this game through their own room.
        await auth(request(app).get(`/api/rooms/${other}/admin/games/${g}/score-removal`), token([other])).expect(404);
        expect(await count('games')).toBe(1);
    });
});

describe('iScored', () => {
    const creds = async () => {
        for (const [k, v] of [['ISCORED_ENABLED', 'true'], ['ISCORED_USERNAME', 'acct'], ['ISCORED_PASSWORD', 'pw'],
            ['ISCORED_PUBLIC_URL', 'https://iscored.info/acct']] as const) await GameRoomSettingsService.set(roomId, k, v);
    };
    const poll = async () => {
        vi.spyOn(IScoredApiClient.prototype, 'getAllScores').mockResolvedValue([
            { GameID: 'ISC1', gameName: NAME, scores: [{ name: 'Bob', score: '300' }] },
        ] as any);
        await (ScoreSyncPoller.getInstance() as any).pollOneAccount(
            await getDatabase(), { username: 'acct', password: 'pw', publicUrl: 'https://iscored.info/acct', gameroomName: 'acct', source: 'room' },
            [roomId], new Map(), new Map(), new Set());
        await settle();
    };

    it('the kill switch still keeps the board, and an older run on that board does not bring the deleted score back', async () => {
        await creds();
        await GameRoomSettingsService.set(roomId, 'ISCORED_ALLOW_DELETE', 'false');
        const old = await addGame({ status: 'COMPLETED', start: '2026-09-01T00:00:00.000Z', iscoredId: 'ISC1' });
        const g = await addGame({ iscoredId: 'ISC1' });
        await poll();
        expect(await count('score_history', 'game_id = ?', g)).toBe(1);

        const { body: p } = await previewGame(g).expect(200);
        const res = await removeGame(g, p.check).expect(200);
        expect(res.body.iscoredStatus).toBe('skipped');
        expect(deleteGame).not.toHaveBeenCalled();

        await poll();
        expect(await count('score_history')).toBe(0);
        expect(await count('submissions')).toBe(0);
        expect(await count('deleted_score_suppressions', 'game_id = ?', old)).toBe(1);
    });

    it('a sync between the scores going and the game going is stopped by the tombstone', async () => {
        await creds();
        const g = await addGame({ iscoredId: 'ISC1' });
        await poll();
        const { body: p } = await previewGame(g).expect(200);
        deleteGame.mockImplementationOnce(async () => { await poll(); return true; });
        await removeGame(g, p.check).expect(200);
        expect(deleteGame).toHaveBeenCalledTimes(1);
        expect(await count('score_history')).toBe(0);
    });

    it('a removed table\'s scores stay gone when the board is still on iScored', async () => {
        await creds();
        const g = await addGame({ iscoredId: 'ISC1' });
        await poll();
        await (await getDatabase()).run('UPDATE score_history SET game_id = NULL');
        await (await getDatabase()).run('DELETE FROM submissions');
        await (await getDatabase()).run('DELETE FROM games WHERE id = ?', g);
        const { body: p } = await previewTable().expect(200);
        await removeTable(p.check).expect(200);
        await poll();
        expect(deleteGame).not.toHaveBeenCalled();
        expect(await count('score_history')).toBe(0);
    });
});

describe('Remove a name-only table', () => {
    it('removes what an earlier Remove game left, and names the tournaments', async () => {
        const g = await addGame({ globalGameId: await gg(NAME) });
        const db = await getDatabase();
        await addScore({ user: 'GamerDad', score: 500_000_000, fanOut: await gg(NAME), globalGameId: await gg(NAME) });
        await db.run(`INSERT INTO submissions (id, game_id, discord_user_id, iscored_username, score, timestamp) VALUES (?, ?, 'x', 'GamerDad', 500000000, 'now')`, `${g}-gamerdad`, g);
        await addScore({ user: 'Free', score: 7, tournamentId: null });
        // A typed entry whose score row an admin wiped earlier: only Stats still counts it.
        await db.run(`INSERT INTO community_scores (game_name, game_room_id, iscored_username, score) VALUES (?, ?, 'Wiped', 3)`, NAME, roomId);
        await LobbyFeedService.emit({ gameRoomId: roomId, type: 'tournament_active', title: 'Now active', gameName: NAME });

        const card = async () => (await RoomScoresService.getRoomScores(roomId)).data.find(c => c.gameName === NAME);
        expect((await card())!.nameOnly).toBe(false);
        await previewTable().expect(404);

        await auth(request(app).delete(`/api/rooms/${roomId}/admin/games/${g}`)).expect(200);
        expect((await card())!.nameOnly).toBe(true);
        await settle();
        await db.run('DELETE FROM audit_log');
        await db.run('DELETE FROM activity_log');

        const { body: p } = await previewTable().expect(200);
        expect(p).toMatchObject({ scores: 2, players: 2, globalCopies: 1, kept: 0, statsOnly: 1, tournaments: ['Daily Grind'] });
        await removeTable(p.check).expect(200);
        await settle();

        expect(await card()).toBeUndefined();
        for (const t of ['score_history', 'community_scores', 'submissions', 'lobby_feed_events']) expect(await count(t), t).toBe(0);
        expect(await count('global_scores', 'deleted_at IS NULL')).toBe(0);
        expect(await db.all('SELECT action FROM audit_log')).toEqual([{ action: 'table.scores_delete' }]);
        expect((await db.all('SELECT summary FROM activity_log')).map((a: any) => a.summary)).toEqual([
            `Every score on ${NAME} deleted: 2 scores by 2 players, 1 Global Scoreboard copy`,
        ]);
        // Nothing is left to remove.
        await removeTable(p.check).expect(404);
    });

    it('says when two catalogue games share the name, and refuses another room\'s admin', async () => {
        const db = await getDatabase();
        await db.run(`INSERT INTO global_games (id, name, type, status, manufacturer, year) VALUES ('jp-ss', 'Joker', 'pinball', 'approved', 'Gottlieb', 1978), ('jp-em', 'Joker', 'pinball', 'approved', 'Gottlieb', 1950)`);
        await addScore({ user: 'A', score: 1, name: 'Joker', globalGameId: 'jp-ss' });
        await addScore({ user: 'B', score: 2, name: 'Joker', globalGameId: 'jp-em' });
        const { body: p } = await previewTable('Joker').expect(200);
        expect(p.sharedBy).toEqual(['Joker, Gottlieb 1950', 'Joker, Gottlieb 1978']);
        const other = await createTestRoom('b22-y', 'Y');
        await auth(request(app).delete(`/api/rooms/${roomId}/admin/name-only-table`).query({ name: 'Joker', check: p.check }), token([other])).expect(403);
        expect(await count('score_history')).toBe(2);
    });

    it('leaves a score that belongs to a differently named game of the room', async () => {
        const g = await addGame({ name: 'Renamed' });
        await addScore({ user: 'A', score: 1, tournamentId: null });
        const kept = await addScore({ user: 'B', score: 2, gameId: g });
        const { body: p } = await previewTable().expect(200);
        expect(p).toMatchObject({ scores: 1, kept: 1 });
        await removeTable(p.check).expect(200);
        expect(await (await getDatabase()).all('SELECT id FROM score_history')).toEqual([{ id: kept }]);
    });
});
