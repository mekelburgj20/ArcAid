import { describe, it, expect, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { setupTestDb, createTestRoom, createTestTournament, createTestGame } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { signToken } from '../api/auth.js';
import { ScoreHistoryService } from '../services/ScoreHistoryService.js';
import { GlobalScoreService } from '../services/GlobalScoreService.js';
import { RatingService } from '../services/RatingService.js';
import { GlobalRatingService } from '../services/GlobalRatingService.js';
import type { HealthCheck, HealthReport } from '../services/CatalogueHealthService.js';

/**
 * C23.4.3 (ADR 0053 decision 5): Catalogue health asks which catalogue game a
 * room's game of a shared name is, and a wrong answer can be changed.
 */

const PLAYER = '4000000000000000777';
const su = `Bearer ${signToken({ role: 'super_admin', username: 'su' } as never)}`;
let app: express.Express;
let roomId: string;
let other: string;
let live: string;
let done: string;
let elsewhere: string;

async function row(id: string, name: string, manufacturer: string, year: number) {
    const db = await getDatabase();
    await db.run(
        `INSERT INTO global_games (id, name, type, manufacturer, year, platforms, features, image_url, status, imported_from)
         VALUES (?, ?, 'pinball', ?, ?, '["vpx"]', '[]', ?, 'approved', 'manual')`,
        id, name, manufacturer, year, `https://img.example/${id}.jpg`,
    );
}

async function tiedCheck(): Promise<HealthCheck> {
    const res = await request(app).get('/api/admin/catalogue/health').set('Authorization', su);
    return (res.body as HealthReport).checks.find(c => c.key === 'room_games_tied')!;
}

const choose = (globalGameId: string, from: string | null = null, over: object = {}) =>
    request(app).post('/api/admin/catalogue/room-game-link').set('Authorization', su)
        .send({ roomId, name: 'Domino', from, globalGameId, ...over });

async function links() {
    const db = await getDatabase();
    const of = async (id: string) => (await db.get('SELECT global_game_id AS l FROM games WHERE id = ?', id)).l;
    return { live: await of(live), done: await of(done), elsewhere: await of(elsewhere) };
}

/** A played score, through the two calls a submit route makes. */
async function play(score: number) {
    const played = { gameRoomId: roomId, gameId: live, gameName: 'Domino', score, platform: 'vpx', engine: 'vpx' };
    await ScoreHistoryService.log({ ...played, username: 'Ann', discordUserId: PLAYER, source: 'tournament' });
    await GlobalScoreService.fanOutFromRoomSubmission({ ...played, playerId: PLAYER, iscoredUsername: 'Ann' });
}

async function globalScores() {
    const db = await getDatabase();
    return db.all('SELECT global_game_id AS g, score FROM global_scores ORDER BY score');
}

beforeEach(async () => {
    await setupTestDb();
    await row('domino-g', 'Domino', 'Gottlieb', 1968);
    await row('domino-w', 'Domino', 'Williams', 1952);
    roomId = await createTestRoom('choice', 'Choice');
    other = await createTestRoom('choice-2', 'Choice 2');
    const t = await createTestTournament(roomId);
    live = await createTestGame(t, { name: 'Domino' });
    done = await createTestGame(t, { name: 'domino', status: 'COMPLETED' });
    elsewhere = await createTestGame(await createTestTournament(other), { name: 'Domino' });
    app = express();
    app.use(express.json());
    const { default: admin } = await import('../api/routes/admin.js');
    app.use('/api/admin', admin);
});

describe('the report', () => {
    it('carries the room game and what tells its rows apart', async () => {
        const item = (await tiedCheck()).items.find(i => i.label === 'Domino in Choice')!;
        expect(item.game).toEqual({ roomId, tournamentId: null, name: 'Domino', linkedTo: null, live: 1, finished: 1 });
        expect(item.rows.find(r => r.id === 'domino-g')).toMatchObject({
            manufacturer: 'Gottlieb', year: 1968, type: 'pinball', platforms: ['vpx'], image_url: 'https://img.example/domino-g.jpg',
            told_apart_by: expect.stringContaining('Gottlieb'),
        });
    });

    it('moves a chosen one to the linked list, which is not counted', async () => {
        expect((await tiedCheck()).count).toBe(2);
        await choose('domino-w');
        const check = await tiedCheck();
        expect(check.count).toBe(1);
        expect(check.linked!.map(i => [i.label, i.game!.linkedTo])).toEqual([['Domino in Choice', 'domino-w']]);
    });
});

describe('the choice', () => {
    it('belongs to the super admin alone, as the report does', async () => {
        const roomAdmin = `Bearer ${signToken({ role: 'room_admin', gameRoomIds: [roomId], username: 'ra' } as never)}`;
        expect((await request(app).get('/api/admin/catalogue/health').set('Authorization', roomAdmin)).status).toBe(403);
        const res = await request(app).post('/api/admin/catalogue/room-game-link').set('Authorization', roomAdmin)
            .send({ roomId, name: 'Domino', globalGameId: 'domino-w' });
        expect(res.status).toBe(403);
        expect((await links()).live).toBeNull();
    });

    it('links the games of that name in that room, finished ones too; it is audited and in the activity log', async () => {
        const res = await choose('domino-w');
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ games: 2, to: { id: 'domino-w', name: 'Domino' } });
        expect(await links()).toEqual({ live: 'domino-w', done: 'domino-w', elsewhere: null });

        const db = await getDatabase();
        const audit = await db.get(`SELECT actor, target_id, details FROM audit_log WHERE action = 'catalogue.room_game_link'`);
        expect(audit).toMatchObject({ actor: 'su', target_id: roomId });
        expect(JSON.parse(audit.details)).toMatchObject({ name: 'Domino', from: null, to: { id: 'domino-w' } });
        await expect.poll(async () => (await db.all(`SELECT * FROM activity_log WHERE event_type = 'room_game_linked'`)).length).toBe(1);
    });

    it('scores already played stay off the Global Scoreboard but count as the game; later ones go there', async () => {
        await play(1000);
        expect(await globalScores()).toEqual([]); // a tie goes nowhere, as before
        const res = await choose('domino-w');
        expect(res.body).toMatchObject({ scores: 1, globalScores: 0 });
        expect(await globalScores()).toEqual([]);
        const db = await getDatabase();
        expect((await db.get('SELECT global_game_id AS g FROM score_history')).g).toBe('domino-w');
        await play(2000);
        expect(await globalScores()).toEqual([{ g: 'domino-w', score: 2000 }]);
    });

    it('a wrong choice is changed: links, Global scores and ratings follow, those of another room stay', async () => {
        const db = await getDatabase();
        await RatingService.setRating(roomId, 'Domino', PLAYER, 5);
        await choose('domino-g');
        await play(2000);
        await db.run(
            `INSERT INTO global_scores (id, global_game_id, player_id, iscored_username, score, origin_type, origin_game_room_id)
             VALUES ('theirs', 'domino-g', ?, 'Ann', 2000, 'room', ?)`, PLAYER, other);
        await db.run('INSERT INTO game_room_game_library (game_room_id, game_name, global_game_id) VALUES (?, ?, ?)', roomId, 'Domino', 'domino-g');
        expect((await GlobalRatingService.getGameRating('domino-g')).rating_count).toBe(1);

        const res = await choose('domino-w', 'domino-g');
        expect(res.body).toMatchObject({ games: 2, scores: 1, globalScores: 1, ratings: 1 });
        expect(await links()).toEqual({ live: 'domino-w', done: 'domino-w', elsewhere: null });
        expect(await db.all('SELECT origin_game_room_id AS r, global_game_id AS g FROM global_scores ORDER BY g')).toEqual([
            { r: other, g: 'domino-g' }, { r: roomId, g: 'domino-w' },
        ]);
        expect((await GlobalRatingService.getGameRating('domino-g')).rating_count).toBe(0);
        expect((await GlobalRatingService.getGameRating('domino-w', PLAYER)).user_rating).toBe(5);
        expect((await db.get('SELECT global_game_id AS g FROM game_room_game_library WHERE game_room_id = ?', roomId)).g).toBe('domino-w');
    });

    it('leaves a game of the same name that is linked to another row alone', async () => {
        const db = await getDatabase();
        await db.run(`UPDATE games SET global_game_id = 'domino-g' WHERE id = ?`, done);
        await choose('domino-w');
        expect(await links()).toEqual({ live: 'domino-w', done: 'domino-g', elsewhere: null });
    });

    it('drops a picked table of the other game, keeps one of its own', async () => {
        const db = await getDatabase();
        await db.run(`INSERT INTO global_game_tables (vps_table_id, global_game_id, vps_game_id) VALUES ('tg', 'domino-g', 'x'), ('tw', 'domino-w', 'y')`);
        await db.run(`UPDATE games SET picked_vps_table_id = 'tg' WHERE id = ?`, live);
        await db.run(`UPDATE games SET picked_vps_table_id = 'tw' WHERE id = ?`, done);
        await choose('domino-w');
        const rows = await db.all('SELECT picked_vps_table_id AS p FROM games WHERE id IN (?, ?) ORDER BY status', live, done);
        expect(rows.map((r: { p: string | null }) => r.p)).toEqual([null, 'tw']);
    });

    it('refuses a game of another name, and a report that is out of date', async () => {
        await row('titan', 'Titan', 'Gottlieb', 1982);
        expect((await choose('titan')).status).toBe(404);
        expect((await choose('domino-w', 'domino-g')).status).toBe(409);
        expect((await choose('')).status).toBe(400);
        expect(await links()).toEqual({ live: null, done: null, elsewhere: null });
    });

    it('a Throwdown, which has no room, is named by its tournament', async () => {
        const db = await getDatabase();
        const a = await createTestTournament(roomId, { name: 'Duel A' });
        const b = await createTestTournament(roomId, { name: 'Duel B' });
        const ga = await createTestGame(a, { name: 'Domino' });
        const gb = await createTestGame(b, { name: 'Domino' });
        await db.run('UPDATE tournaments SET game_room_id = NULL WHERE id IN (?, ?)', a, b);
        await db.run('UPDATE games SET game_room_id = NULL WHERE id IN (?, ?)', ga, gb);
        const item = (await tiedCheck()).items.find(i => i.label === 'Domino in Duel A')!;
        expect(item.game).toMatchObject({ roomId: null, tournamentId: a });
        expect((await choose('domino-w', null, { roomId: null, tournamentId: a })).body.games).toBe(1);
        const rows = await db.all('SELECT id, global_game_id AS g FROM games WHERE id IN (?, ?)', ga, gb);
        expect(Object.fromEntries(rows.map((r: { id: string; g: string | null }) => [r.id, r.g]))).toEqual({ [ga]: 'domino-w', [gb]: null });
    });
});
