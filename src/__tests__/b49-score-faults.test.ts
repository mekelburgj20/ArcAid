import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import express from 'express';
import request from 'supertest';
import { setupTestDb, createTestRoom, createTestTournament } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { drainBackgroundTasks } from '../utils/backgroundTasks.js';
import { signToken } from '../api/auth.js';
import { activityAdminLog } from '../api/activityAdminMiddleware.js';
import { ScoreHistoryService } from '../services/ScoreHistoryService.js';
import { ScoreReportService } from '../services/ScoreReportService.js';
import { GlobalScoreService } from '../services/GlobalScoreService.js';
import { LeaderboardService } from '../services/LeaderboardService.js';
import { SCORE_PHOTOS_ROOT } from '../utils/scorePhotoCleanup.js';

/** B49 - score faults found while reading the B47 code. One describe per fault. */

const NAME = 'Bad Girls from Space';
const LINK = 'gg-b49';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);

let app: express.Express;
let roomId: string;
let daily: string;

async function addGame(opts: { status?: string; start?: string; tournamentId?: string | null } = {}): Promise<string> {
    const id = crypto.randomUUID();
    await (await getDatabase()).run(
        `INSERT INTO games (id, tournament_id, name, status, start_date, game_room_id, global_game_id) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        id, opts.tournamentId === undefined ? daily : opts.tournamentId, NAME, opts.status ?? 'ACTIVE', opts.start ?? '2026-11-01T00:00:00.000Z', roomId, LINK);
    return id;
}
async function addScore(opts: {
    score: number; source?: string; gameId?: string | null; at?: string; photo?: string | null; tournamentId?: string | null;
}): Promise<number> {
    const res = await (await getDatabase()).run(
        `INSERT INTO score_history (game_name, game_room_id, game_id, iscored_username, discord_user_id, score, source, photo_url,
             submitted_from_room_id, submitted_during_tournament_id, submitted_by_user_id, global_game_id, created_at)
         VALUES (?, ?, ?, 'Ann', 'id-Ann', ?, ?, ?, ?, ?, 'id-Ann', ?, ?)`,
        NAME, roomId, opts.gameId ?? null, opts.score, opts.source ?? 'community', opts.photo ?? null, roomId,
        opts.tournamentId === undefined ? daily : opts.tournamentId, LINK, opts.at ?? '2026-11-02 12:00:00');
    return res.lastID!;
}
async function addSubmission(gameId: string, score: number, photo: string | null = null) {
    await (await getDatabase()).run(
        `INSERT INTO submissions (id, game_id, discord_user_id, iscored_username, score, photo_url, timestamp, submitted_by_user_id, submitted_from_room_id)
         VALUES (?, ?, 'COMMUNITY', 'Ann', ?, ?, 'then', 'id-Ann', ?)`, `${gameId}-ann`, gameId, score, photo, roomId);
}
const all = async (sql: string, ...args: unknown[]) => (await getDatabase()).all<any[]>(sql, ...args);
const del = async (id: number) => ScoreHistoryService.deleteEvent((await ScoreHistoryService.getDeletableRow(id))!, 'id-Ann');
const admin = () => signToken({ role: 'room_admin', discordId: 'admin-1', username: 'Admin', gameRoomIds: [roomId] });
const ann = () => signToken({ role: 'player', discordId: 'id-Ann', username: 'Ann', gameRoomIds: [] });
const as = (t: string, r: request.Test) => r.set('Authorization', `Bearer ${t}`);
const typeScore = (score: number) => as(ann(), request(app).post(`/api/rooms/${roomId}/submit-score/${encodeURIComponent(NAME)}`))
    .field('score', String(score)).field('engine', 'real').field('device', 'real_cabinet').expect(201);
const liveGlobal = async () => (await all('SELECT score FROM global_scores WHERE deleted_at IS NULL ORDER BY score')).map(r => r.score);

beforeEach(async () => {
    await setupTestDb();
    roomId = await createTestRoom('b49', 'B49 Room');
    daily = await createTestTournament(roomId, { name: 'Daily Grind' });
    await (await getDatabase()).run(
        `INSERT INTO global_games (id, name, type, platforms, status) VALUES (?, ?, 'pinball', '["real","vpx"]', 'approved')`, LINK, NAME);
    app = express();
    app.use(express.json());
    const { default: roomsRouter } = await import('../api/routes/rooms.js');
    const { default: globalRouter } = await import('../api/routes/global.js');
    app.use('/api/rooms/:roomId', activityAdminLog);
    app.use('/api/rooms', roomsRouter);
    app.use('/api', globalRouter);
});
afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(path.join(SCORE_PHOTOS_ROOT, roomId), { recursive: true, force: true });
});

describe('1. the CSV score import', () => {
    const importRows = (rows: object[]) => as(admin(), request(app).post(`/api/rooms/${roomId}/scores/import-csv-commit`)).send({ rows }).expect(200);
    const row = { game_name: NAME, player_name: 'Ann', score: '9999', engine: 'real', device: 'real_cabinet', date: '2020-03-04' };

    it('never reaches a card of the same table, live or finished', async () => {
        const live = await addGame();
        const closed = await addGame({ status: 'COMPLETED', start: '2026-09-01T00:00:00.000Z' });
        await importRows([row]);
        expect(await all('SELECT * FROM submissions')).toEqual([]);
        expect(await all('SELECT game_id, submitted_during_tournament_id, score FROM score_history'))
            .toEqual([{ game_id: null, submitted_during_tournament_id: null, score: 9999 }]);
        expect((await LeaderboardService.getForGame(live)).length).toBe(0);
        expect((await LeaderboardService.getForGame(closed)).length).toBe(0);
    });

    it('importing the file again never dates a played score of the same number', async () => {
        await addGame();
        await importRows([row]);
        const played = await addScore({ score: 9999 });
        await importRows([row]);
        expect(await all('SELECT id, substr(created_at, 1, 10) AS day FROM score_history ORDER BY id'))
            .toEqual([{ id: expect.any(Number), day: '2020-03-04' }, { id: played, day: '2026-11-02' }]);
    });
});

describe('2. typing a deleted score again', () => {
    const globalOf = async () => (await all('SELECT id FROM global_scores WHERE deleted_at IS NULL'))[0].id;

    it('puts it back on the Global Scoreboard', async () => {
        await addGame();
        await typeScore(900);
        expect(await liveGlobal()).toEqual([900]);
        await del((await all('SELECT id FROM score_history'))[0].id);
        expect(await liveGlobal()).toEqual([]);
        await typeScore(900);
        expect(await liveGlobal()).toEqual([900]);
        await typeScore(900);
        expect(await liveGlobal()).toEqual([900]);
    });

    it.each(['vpx', 'atgames'] as const)('a %s score that is sent again stays deleted', async source => {
        const send = () => GlobalScoreService.fanOutFromRoomSubmission({
            gameRoomId: roomId, gameName: NAME, playerId: 'id-Ann', iscoredUsername: 'Ann', score: 900, source, engine: 'vpx', device: 'pc',
        });
        await send();
        await GlobalScoreService.softDelete(await globalOf(), 'id-Ann');
        await send();
        expect(await liveGlobal()).toEqual([]);
    });
});

describe('3. a score typed after the card closed', () => {
    let closed: string;
    beforeEach(async () => {
        closed = await addGame({ status: 'COMPLETED' });
        await addSubmission(closed, 500);
    });
    const onClosed = async () => (await all('SELECT score FROM submissions WHERE game_id = ?', closed)).map(r => r.score);
    const kept = async () => (await all('SELECT score, submitted_during_tournament_id AS t FROM score_history'));

    it('score entry keeps it as free play', async () => {
        await typeScore(900);
        expect(await onClosed()).toEqual([500]);
        expect(await kept()).toEqual([{ score: 900, t: null }]);
    });

    it('free play entry too', async () => {
        await as(ann(), request(app).post(`/api/rooms/${roomId}/freeplay-score`))
            .field('globalGameId', LINK).field('score', '900').field('engine', 'real').field('device', 'real_cabinet')
            .attach('photo', PNG, { filename: 's.png', contentType: 'image/png' }).expect(201);
        expect(await onClosed()).toEqual([500]);
        expect(await kept()).toEqual([{ score: 900, t: null }]);
    });

    it('and a score held while the player signed in', async () => {
        const { SubmissionDraftService } = await import('../services/SubmissionDraftService.js');
        await SubmissionDraftService.create('b49-draft', { kind: 'tournament', roomId, gameName: NAME, gameId: closed },
            { playerName: 'Ann', score: 900, excludeFromGlobal: false, platform: null, engine: 'real', device: 'real_cabinet' });
        await as(ann(), request(app).post('/api/submission-drafts/b49-draft/commit')).expect(200);
        expect(await onClosed()).toEqual([500]);
        expect(await kept()).toEqual([{ score: 900, t: null }]);
    });

    it('an open card still takes it', async () => {
        const live = await addGame({ start: '2026-11-05T00:00:00.000Z' });
        await typeScore(900);
        expect(await all('SELECT game_id, score FROM submissions ORDER BY score')).toEqual([
            { game_id: closed, score: 500 }, { game_id: live, score: 900 }]);
    });
});

describe('4. a ban and its lift refresh the boards', () => {
    it.each([['this room', () => roomId], ['every room', () => null]])('banned from %s', async (_label, room) => {
        const live = await addGame();
        await addScore({ score: 900 });
        await addSubmission(live, 900);
        const shown = async () => (await LeaderboardService.getForGame(live)).map(r => r.score);
        expect(await shown()).toEqual([900]);

        const ban = await ScoreReportService.ban('id-Ann', 'admin-1', null, undefined, room(), 'hide');
        expect(await shown()).toEqual([]);

        await ScoreReportService.lift(ban.id, 'admin-1');
        expect(await shown()).toEqual([900]);
    });

    it('a score typed on the web with no best row of its own is hidden at once', async () => {
        const live = await addGame();
        await addScore({ score: 900 });
        expect(await LeaderboardService.getForGame(live)).toHaveLength(1);
        await ScoreReportService.ban('id-Ann', 'admin-1', null, undefined, roomId, 'hide');
        expect(await LeaderboardService.getForGame(live)).toHaveLength(0);
    });
});

describe('5. correcting a score', () => {
    const addGlobal = async (score: number) => (await getDatabase()).run(
        `INSERT INTO global_scores (id, global_game_id, player_id, iscored_username, score, origin_type, origin_game_room_id, submitted_at)
         VALUES (?, ?, 'id-Ann', 'Ann', ?, 'game_room', ?, '2026-11-02 12:00:00')`, crypto.randomUUID(), LINK, score, roomId);
    const correct = async (id: number, score: number) =>
        ScoreHistoryService.correctScore((await ScoreHistoryService.getDeletableRow(id))!, score, 'id-Ann');

    it('leaves the Global copy another score of the player rests on', async () => {
        const weekly = await createTestTournament(roomId, { name: 'Weekly' });
        await addGame();
        await addGame({ tournamentId: weekly });
        const a = await addScore({ score: 900 });
        const b = await addScore({ score: 900, tournamentId: weekly });
        await addGlobal(900);
        await correct(a, 800);
        expect(await liveGlobal()).toEqual([900]);
        await correct(b, 700);
        expect(await liveGlobal()).toEqual([700]);
    });
});

describe('6. a ban that deletes scores', () => {
    it('keeps a Witness or AtGames score out of the iScored list', async () => {
        const g = await addGame();
        await addScore({ score: 900, source: 'vpx', gameId: g });
        await addScore({ score: 800, source: 'atgames', gameId: g });
        await addScore({ score: 300, source: 'tournament', gameId: g });
        await ScoreReportService.ban('id-Ann', 'admin-1', null, undefined, roomId, 'delete');
        expect(await all('SELECT suppressed_score FROM deleted_score_suppressions')).toEqual([{ suppressed_score: 300 }]);
        expect((await all('SELECT source FROM auto_score_suppressions ORDER BY source')).map(r => r.source)).toEqual(['atgames', 'vpx']);
    });
});

describe('7. the photo of a deleted score', () => {
    it('leaves the player\'s best row with it, and the next best brings its own', async () => {
        const g = await addGame();
        const first = await addScore({ score: 900, photo: '/p/900.jpg' });
        const second = await addScore({ score: 700, photo: '/p/700.jpg' });
        await addScore({ score: 500 });
        await addSubmission(g, 900, '/p/900.jpg');
        const photo = async () => (await all('SELECT score, photo_url FROM submissions'))[0];
        await del(first);
        expect(await photo()).toEqual({ score: 700, photo_url: '/p/700.jpg' });
        await del(second);
        expect(await photo()).toEqual({ score: 500, photo_url: null });
    });

    it('a best that does not change keeps the photo it has', async () => {
        const g = await addGame();
        await addScore({ score: 900 });
        const lower = await addScore({ score: 500, photo: '/p/500.jpg' });
        await addSubmission(g, 900, '/p/old.jpg');
        await del(lower);
        expect((await all('SELECT score, photo_url FROM submissions'))[0]).toEqual({ score: 900, photo_url: '/p/old.jpg' });
    });
});

describe('8. a delete on Game States', () => {
    it('writes one activity row', async () => {
        const g = await addGame();
        await as(admin(), request(app).delete(`/api/rooms/${roomId}/admin/game-states/${g}`)).send({ confirm: true, force: true }).expect(200);
        await drainBackgroundTasks();
        expect((await all('SELECT event_type, summary, game_id, actor_user_id FROM activity_log'))).toEqual([
            { event_type: 'rotation_game_deleted', summary: `${NAME} deleted`, game_id: g, actor_user_id: 'admin-1' }]);
    });
});
