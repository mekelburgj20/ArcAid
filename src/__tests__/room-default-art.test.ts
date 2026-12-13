import { describe, it, expect, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { setupTestDb, createTestRoom, createTestTournament, createTestGame } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { signToken } from '../api/auth.js';
import { catalogueLinkFor } from '../services/CatalogueEntryResolver.js';
import { applyLibraryDefaults } from '../utils/gameLibraryDefaults.js';

/**
 * C20.1: the room's default art for a game saves even when the game never had
 * a `game_room_game_library` row, and that new row says nothing about which
 * catalogue game the name is.
 */

let app: express.Express;
let roomId: string;
let token: string;

async function game(id: string, name: string, year: number | null = null, status = 'approved') {
    const db = await getDatabase();
    await db.run(
        `INSERT INTO global_games (id, name, type, year, platforms, features, status, imported_from) VALUES (?, ?, 'arcade', ?, '["arcade"]', '[]', ?, 'manual')`,
        id, name, year, status,
    );
}
const libraryRows = async () => (await getDatabase()).all(
    'SELECT game_name, global_game_id, catalogue_style_id, logo_style_id, bg_style_id, bg_zoom FROM game_room_game_library WHERE game_room_id = ?', roomId);

beforeEach(async () => {
    await setupTestDb();
    app = express();
    app.use(express.json());
    const { default: roomsRouter } = await import('../api/routes/rooms.js');
    app.use('/api/rooms', roomsRouter);
    roomId = await createTestRoom('art', 'Art');
    token = signToken({ role: 'room_admin', gameRoomIds: [roomId] });
    const db = await getDatabase();
    await db.run(`INSERT INTO style_catalogue (id, name, has_background, has_header) VALUES ('st', 'Style', 1, 1)`);
});

const put = (name: string, what: 'style' | 'image' | 'framing', body: object) =>
    request(app).put(`/api/rooms/${roomId}/game_library/${encodeURIComponent(name)}/${what}`)
        .set('Authorization', `Bearer ${token}`).send(body);

describe('the room\'s default art for a game', () => {
    it('saves for a catalogue game that never had any, and the next card wears it', async () => {
        await game('dk', 'Donkey Kong');
        expect((await put('Donkey Kong', 'style', { catalogueStyleId: 'st', bgZoom: 120 })).status).toBe(200);
        expect(await libraryRows()).toEqual([{
            game_name: 'Donkey Kong', global_game_id: null, catalogue_style_id: 'st', logo_style_id: null, bg_style_id: null, bg_zoom: 120,
        }]);

        const tournamentId = await createTestTournament(roomId, { name: 'VG', mode: 'videogame' });
        const gameId = await createTestGame(tournamentId, { name: 'donkey kong' });
        const db = await getDatabase();
        await applyLibraryDefaults(db, roomId, gameId, 'donkey kong');
        expect(await db.get('SELECT catalogue_style_id, bg_zoom FROM games WHERE id = ?', gameId))
            .toEqual({ catalogue_style_id: 'st', bg_zoom: 120 });
    });

    it('saves a background or logo image too, which used to answer ok and save nothing', async () => {
        await game('dk', 'Donkey Kong');
        expect((await put('Donkey Kong', 'image', { styleId: 'st', imageType: 'background', bgZoom: 90 })).status).toBe(200);
        expect(await libraryRows()).toMatchObject([{ bg_style_id: 'st', logo_style_id: null, bg_zoom: 90 }]);
    });

    it('saves for a game that is only on the room\'s boards', async () => {
        const tournamentId = await createTestTournament(roomId, { name: 'VG' });
        await createTestGame(tournamentId, { name: 'House Game' });
        expect((await put('House Game', 'style', { catalogueStyleId: 'st' })).status).toBe(200);
        expect(await libraryRows()).toMatchObject([{ game_name: 'House Game', global_game_id: null }]);
    });

    it('refuses a name nobody knows, a waiting proposal and another room\'s board, and makes no row', async () => {
        await game('p', 'Only Proposed', null, 'pending');
        const other = await createTestRoom('elsewhere', 'Elsewhere');
        await createTestGame(await createTestTournament(other, { name: 'T' }), { name: 'Their Game' });
        for (const name of ['Nope', 'Only Proposed', 'Their Game']) {
            expect((await put(name, 'style', { catalogueStyleId: 'st' })).status, name).toBe(404);
            expect((await put(name, 'image', { styleId: 'st', imageType: 'logo' })).status, name).toBe(400);
        }
        expect(await libraryRows()).toEqual([]);
    });

    it('keeps one row per game whatever the letter case (two would draw the card twice)', async () => {
        await game('dk', 'Donkey Kong');
        await put('donkey kong', 'framing', { bgZoom: 80, bgPosX: 50, bgPosY: 50 });
        await put('Donkey Kong', 'style', { catalogueStyleId: 'st' });
        await put('DONKEY KONG', 'framing', { bgZoom: 70, bgPosX: 50, bgPosY: 50 });
        expect(await libraryRows()).toMatchObject([{ catalogue_style_id: 'st', bg_zoom: 70 }]);
    });

    it('clearing the art of a game with no row makes none', async () => {
        await game('dk', 'Donkey Kong');
        const res = await request(app).delete(`/api/rooms/${roomId}/game_library/Donkey%20Kong/style`).set('Authorization', `Bearer ${token}`);
        expect(res.status).toBe(200);
        expect(await libraryRows()).toEqual([]);
    });

    it('never says which catalogue game a shared name is: a tie stays a tie, and the only row stays the only row', async () => {
        await game('g1', 'Galaga', 1981);
        await game('g2', 'Galaga', 1995);
        await game('dk', 'Donkey Kong');
        await put('Galaga', 'style', { catalogueStyleId: 'st' });
        await put('Donkey Kong', 'style', { catalogueStyleId: 'st' });
        expect(await catalogueLinkFor({ name: 'Galaga', roomId })).toBe('tie');
        expect(await catalogueLinkFor({ name: 'Donkey Kong', roomId })).toEqual({ id: 'dk', name: 'Donkey Kong', via: 'only' });
    });
});
