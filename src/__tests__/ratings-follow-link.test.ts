import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { setupTestDb, createTestRoom, createTestTournament, createTestGame } from './helpers.js';
import { getDatabase, _resetForTesting } from '../database/database.js';
import { signToken } from '../api/auth.js';
import { RatingService } from '../services/RatingService.js';
import { GlobalRatingService } from '../services/GlobalRatingService.js';
import { GlobalGameService } from '../services/GlobalGameService.js';
import { GameNameReconcileService } from '../services/GameNameReconcileService.js';
import { EventService } from '../services/EventService.js';
import { rememberCatalogueEntry } from '../services/CatalogueEntryResolver.js';
import { pinGameToScoreboard } from '../engine/gameCreation.js';
import { returnRoomRatings, settleRoomRatings } from '../utils/ratingTarget.js';

/**
 * C23.4.2 (ADR 0053 decision 5): a room game is rated as the catalogue game it
 * is linked to. "Domino" is two machines: until a room's Domino has a link its
 * ratings are the room's own; from then on they are that machine's, newest
 * opinion per player, and none is lost, overwritten by an older one or counted
 * twice.
 */

async function row(id: string, name: string, manufacturer: string, year: number) {
    const db = await getDatabase();
    await db.run(
        `INSERT INTO global_games (id, name, type, manufacturer, year, platforms, features, status, imported_from)
         VALUES (?, ?, 'pinball', ?, ?, '["vpx"]', '[]', 'approved', 'manual')`,
        id, name, manufacturer, year,
    );
}

async function dominos() {
    await row('domino-g', 'Domino', 'Gottlieb', 1968);
    await row('domino-w', 'Domino', 'Williams', 1952);
}

/** A room's own rating, as the room store holds it. */
async function roomRating(roomId: string, name: string, user: string, rating: number, at: string) {
    const db = await getDatabase();
    await db.run(
        'INSERT INTO game_ratings (game_room_id, game_name, user_id, rating, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        roomId, name, user, rating, at, at,
    );
}

async function catalogueRating(id: string, user: string, rating: number, at: string) {
    const db = await getDatabase();
    await db.run(
        `INSERT INTO global_game_ratings (global_game_id, discord_user_id, platform, rating, created_at, updated_at) VALUES (?, ?, '', ?, ?, ?)`,
        id, user, rating, at, at,
    );
}

/** Who rates a catalogue game, and what. */
async function raters(id: string): Promise<Record<string, number>> {
    const db = await getDatabase();
    const rows = await db.all<Array<{ u: string; r: number }>>(
        'SELECT discord_user_id AS u, rating AS r FROM global_game_ratings WHERE global_game_id = ?', id);
    return Object.fromEntries(rows.map(x => [x.u, x.r]));
}

describe('a rating follows the link', () => {
    let roomId: string;
    let gameId: string;
    beforeEach(async () => {
        await setupTestDb();
        await dominos();
        roomId = await createTestRoom('follow', 'Follow');
        gameId = await createTestGame(await createTestTournament(roomId), { name: 'Domino' });
    });

    const link = async (id: string, game = gameId) => {
        const db = await getDatabase();
        await db.run('UPDATE games SET global_game_id = ? WHERE id = ?', id, game);
    };

    it('reads and writes the linked game, with a platform; an unlinked tie stays in the room', async () => {
        await RatingService.setRating(roomId, 'Domino', 'early', 2);
        expect((await RatingService.getGameRating(roomId, 'Domino')).unified).toBe(false);
        await expect(RatingService.setRating(roomId, 'Domino', 'early', 2, 'vpx')).rejects.toThrow();

        await link('domino-w');
        await RatingService.setRating(roomId, 'domino', 'u1', 5, 'vpx');
        const info = await RatingService.getGameRating(roomId, 'Domino', 'u1');
        expect(info).toMatchObject({ unified: true, global_game_id: 'domino-w', rating_count: 2, avg_rating: 3.5, user_ratings: { vpx: 5 } });
        expect(await raters('domino-w')).toEqual({ u1: 5, early: 2 }); // the stranded one came along
        expect(await raters('domino-g')).toEqual({});
    });

    it('a score card says which of the two Dominos it rates; a game of another room cannot', async () => {
        const second = await createTestGame(await createTestTournament(roomId, { name: 'Other' }), { name: 'Domino' });
        await link('domino-w');
        await link('domino-g', second);
        await RatingService.setRating(roomId, 'Domino', 'u1', 5, '', gameId);
        await RatingService.setRating(roomId, 'Domino', 'u1', 1, '', second);
        expect([await raters('domino-w'), await raters('domino-g')]).toEqual([{ u1: 5 }, { u1: 1 }]);

        const elsewhere = await createTestRoom('follow-2', 'Follow 2');
        await createTestGame(await createTestTournament(elsewhere), { name: 'Domino' });
        expect((await RatingService.getGameRating(elsewhere, 'Domino', undefined, gameId)).unified).toBe(false);
    });

    it('the newer opinion stands either way round, and nobody is counted twice', async () => {
        await roomRating(roomId, 'Domino', 'newer-in-room', 5, '2026-06-02 10:00:00');
        await roomRating(roomId, 'Domino', 'older-in-room', 1, '2026-01-01 10:00:00');
        await roomRating(roomId, 'Domino', 'room-only', 3, '2026-03-03 10:00:00');
        await catalogueRating('domino-w', 'newer-in-room', 2, '2026-05-01 10:00:00');
        await catalogueRating('domino-w', 'older-in-room', 4, '2026-05-01 10:00:00');
        await link('domino-w');

        const db = await getDatabase();
        expect(await settleRoomRatings(db)).toEqual({ moved: 3, kept: 0 });
        expect(await settleRoomRatings(db)).toEqual({ moved: 0, kept: 0 }); // again: nothing
        expect(await raters('domino-w')).toEqual({ 'newer-in-room': 5, 'older-in-room': 4, 'room-only': 3 });
        expect((await RatingService.getGameRating(roomId, 'Domino')).rating_count).toBe(3);
        expect(await RatingService.getRatingsByUser(roomId, 'room-only')).toEqual([]);
        const all = await RatingService.getAllRatings(roomId, 'room-only');
        expect([all.games, all.userGames, all.ratings]).toEqual([{ 'domino-w': { avg_rating: 4, rating_count: 3 } }, { 'domino-w': 3 }, {}]);
        const when = await db.get(`SELECT updated_at FROM global_game_ratings WHERE discord_user_id = 'room-only'`);
        expect(when.updated_at).toBe('2026-03-03 10:00:00'); // the day they gave it, so a later one still wins
    });

    it('a wrong link gives them back: the room has its own, what each replaced stands again, a later change stays', async () => {
        await roomRating(roomId, 'Domino', 'a', 5, '2026-06-02 10:00:00');
        await roomRating(roomId, 'Domino', 'b', 3, '2026-06-02 10:00:00');
        await roomRating(roomId, 'Domino', 'c', 3, '2026-06-02 10:00:00');
        await catalogueRating('domino-w', 'a', 2, '2026-05-01 10:00:00');
        await link('domino-w');
        const db = await getDatabase();
        await settleRoomRatings(db);
        expect(await raters('domino-w')).toEqual({ a: 5, b: 3, c: 3 });
        await GlobalRatingService.setRating('domino-w', 'c', 1);

        expect(await returnRoomRatings(db, roomId, 'Domino', 'domino-w')).toBe(3);
        expect(await raters('domino-w')).toEqual({ a: 2, c: 1 });
        await db.run('UPDATE games SET global_game_id = NULL WHERE id = ?', gameId);
        const own = await RatingService.getAllRatings(roomId, 'a');
        expect([own.ratings, own.userRatings]).toEqual([{ Domino: { avg_rating: 3.7, rating_count: 3 } }, { Domino: 5 }]);
    });
});

describe('every writer of a link takes the ratings along', () => {
    let roomId: string;
    let tid: string;
    beforeEach(async () => {
        await setupTestDb();
        await dominos();
        roomId = await createTestRoom('writers', 'Writers');
        tid = await createTestTournament(roomId);
        await roomRating(roomId, 'Domino', 'fan', 4, '2026-02-02 10:00:00');
    });

    it('a pick by id, and a pick that wrote its own link', async () => {
        await rememberCatalogueEntry(await createTestGame(tid, { name: 'Domino' }), { globalGameId: 'domino-w' });
        expect(await raters('domino-w')).toEqual({ fan: 4 });

        await roomRating(roomId, 'Domino', 'fan-2', 1, '2026-02-02 10:00:00');
        const db = await getDatabase();
        const g = await createTestGame(tid, { name: 'Domino' });
        await db.run(`UPDATE games SET global_game_id = 'domino-w' WHERE id = ?`, g);
        await rememberCatalogueEntry(g);
        expect(await raters('domino-w')).toEqual({ fan: 4, 'fan-2': 1 });
    });

    it('a pin', async () => {
        await pinGameToScoreboard({ roomId, gameName: 'Domino', globalGameId: 'domino-g', createOnIScored: false });
        expect(await raters('domino-g')).toEqual({ fan: 4 });
    });

    it('an event round, whose link a later save keeps when the name alone is a tie', async () => {
        const ev = await createTestTournament(roomId, { name: 'Night' });
        const db = await getDatabase();
        await db.run(`UPDATE tournaments SET format = 'event' WHERE id = ?`, ev);
        const round = (gameName: string, end: string) => ({
            rounds: [{ roundNo: 1, gameName, scheduledStartAt: '2099-01-01T00:00:00.000Z', scheduledEndAt: end }],
        } as unknown as Parameters<typeof EventService.createOrUpdateEvent>[1]);
        const [r] = await EventService.createOrUpdateEvent(ev, round('Domino', '2099-01-01T01:00:00.000Z'));
        const linkOf = async () => (await db.get('SELECT global_game_id FROM games WHERE id = ?', r!.id)).global_game_id;
        expect(await linkOf()).toBeNull();
        expect(await raters('domino-w')).toEqual({});

        await db.run(`UPDATE games SET global_game_id = 'domino-w' WHERE id = ?`, r!.id);
        await EventService.createOrUpdateEvent(ev, round('Domino', '2099-01-01T02:00:00.000Z'));
        expect(await linkOf()).toBe('domino-w');
        expect(await raters('domino-w')).toEqual({ fan: 4 });

        await row('titan', 'Titan', 'Gottlieb', 1982);
        await EventService.createOrUpdateEvent(ev, round('Titan', '2099-01-01T02:00:00.000Z'));
        expect(await linkOf()).toBe('titan');
    });

    it('Game Names, and its undo', async () => {
        await row('nip', 'Nip-It', 'Bally', 1973);
        await roomRating(roomId, 'Nip It', 'fan', 5, '2026-02-02 10:00:00');
        const db = await getDatabase();
        await db.run('UPDATE games SET game_room_id = ? WHERE id = ?', roomId, await createTestGame(tid, { name: 'Nip It' }));
        const run = await GameNameReconcileService.apply(roomId, 'Nip It', 'nip', null);
        expect(await raters('nip')).toEqual({ fan: 5 });
        await GameNameReconcileService.undo(run.id, null);
        expect(await raters('nip')).toEqual({});
        expect((await RatingService.getRatingsByUser(roomId, 'fan')).map(r => r.game_name).sort()).toEqual(['Domino', 'Nip It']);
    });

    it('a merge that ends the tie, and a delete that gives them back', async () => {
        await GlobalGameService.merge('domino-w', 'domino-g');
        expect(await raters('domino-w')).toEqual({ fan: 4 });
        await GlobalGameService.delete('domino-w');
        expect((await RatingService.getRatingsByUser(roomId, 'fan')).map(r => r.rating)).toEqual([4]);
    });
});

describe('migration 254', () => {
    const NAME = '254_room_ratings_follow_link';
    // A real file: the in-memory database cannot be reopened.
    const original = process.env.DB_PATH;
    const file = path.join(os.tmpdir(), `arcaid-254-${crypto.randomUUID()}.db`);
    beforeEach(async () => {
        process.env.DB_PATH = file;
        await _resetForTesting();
    });
    afterEach(async () => {
        await _resetForTesting();
        process.env.DB_PATH = original;
        for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${file}${suffix}`, { force: true });
    });

    it('moves what is stranded today, keeps a tie in the room, and runs twice without harm', async () => {
        await dominos();
        await row('titan', 'Titan', 'Gottlieb', 1982);
        const linked = await createTestRoom('m-linked', 'Linked');
        const tied = await createTestRoom('m-tied', 'Tied');
        const db = await getDatabase();
        await db.run(`UPDATE games SET global_game_id = 'domino-w' WHERE id = ?`,
            await createTestGame(await createTestTournament(linked), { name: 'Domino' }));
        await roomRating(linked, 'Domino', 'u', 5, '2026-01-01 00:00:00');
        await roomRating(linked, 'Titan', 'u', 4, '2026-01-01 00:00:00');
        await roomRating(tied, 'Domino', 'u', 2, '2026-01-01 00:00:00');
        for (const col of ['moved_to', 'replaced_rating', 'replaced_at']) await db.exec(`ALTER TABLE game_ratings DROP COLUMN ${col}`);

        for (let i = 0; i < 2; i++) {
            await (await getDatabase()).run('DELETE FROM schema_migrations WHERE name = ?', NAME);
            await _resetForTesting();
            // Read the table itself: the service would move a stranded row on its own.
            const rows = await (await getDatabase()).all('SELECT game_room_id AS room, game_name AS name, moved_to FROM game_ratings ORDER BY rating');
            expect(rows).toEqual([
                { room: tied, name: 'Domino', moved_to: null },
                { room: linked, name: 'Titan', moved_to: 'titan' },
                { room: linked, name: 'Domino', moved_to: 'domino-w' },
            ]);
            expect([await raters('domino-w'), await raters('domino-g'), await raters('titan')]).toEqual([{ u: 5 }, {}, { u: 4 }]);
        }
    }, 120_000);
});

describe('the routes', () => {
    it('take the game the server names, believe gameId for a game of the room, and list by id', async () => {
        await setupTestDb();
        await dominos();
        const roomId = await createTestRoom('routes', 'Routes');
        const db = await getDatabase();
        const g1 = await createTestGame(await createTestTournament(roomId), { name: 'Domino' });
        const g2 = await createTestGame(await createTestTournament(roomId, { name: 'Two' }), { name: 'Domino' });
        await db.run(`UPDATE games SET global_game_id = 'domino-w' WHERE id = ?`, g1);
        await db.run(`UPDATE games SET global_game_id = 'domino-g' WHERE id = ?`, g2);
        const app = express();
        app.use(express.json());
        const { default: rooms } = await import('../api/routes/rooms.js');
        app.use('/api/rooms', rooms);
        const auth = `Bearer ${signToken({ role: 'player', discordId: '4000000000000000900', username: 'p' } as never)}`;
        const url = `/api/rooms/${roomId}/ratings/Domino`;

        for (const [gameId, rating] of [[g1, 5], [g2, 1]] as const) {
            const res = await request(app).post(url).set('Authorization', auth).send({ rating, gameId });
            expect(res.status).toBe(200);
            expect(res.body.user_rating).toBe(rating);
        }
        expect((await request(app).get(`${url}?gameId=${g2}`)).body).toMatchObject({ global_game_id: 'domino-g', avg_rating: 1 });
        const list = await request(app).get(`/api/rooms/${roomId}/ratings`).set('Authorization', auth);
        expect(list.body.games).toEqual({
            'domino-w': { avg_rating: 5, rating_count: 1 }, 'domino-g': { avg_rating: 1, rating_count: 1 },
        });
        expect(list.body.userGames).toEqual({ 'domino-w': 5, 'domino-g': 1 });
    });
});
