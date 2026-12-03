import { describe, it, expect, beforeEach } from 'vitest';
import { setupTestDb, createTestRoom, createTestTournament, createTestGame } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { catalogueLinkFor, rememberCatalogueEntry } from '../services/CatalogueEntryResolver.js';
import { backfillRoomGameLinks } from '../database/migrations/roomGameLinks.js';
import { applyLibraryDefaults } from '../utils/gameLibraryDefaults.js';
import { CatalogueHealthService } from '../services/CatalogueHealthService.js';
import { getDashboardData } from '../services/DashboardService.js';
import { onlyRowOfItsNameSql } from '../utils/catalogueNameSql.js';

/**
 * C23.4 (ADR 0053 decision 5): a room game points at its catalogue row by id.
 * One chain names that row (link, tournament rules, the room's game list, the
 * one row of the name); a name two rows hold and nothing settles is a tie,
 * never the first row.
 */

async function row(id: string, name: string, manufacturer: string, year: number, opts: { platforms?: string[]; display?: string; image?: string } = {}) {
    const db = await getDatabase();
    await db.run(
        `INSERT INTO global_games (id, name, type, manufacturer, year, platforms, features, display_name, image_url, status, imported_from)
         VALUES (?, ?, 'pinball', ?, ?, ?, '[]', ?, ?, 'approved', 'manual')`,
        id, name, manufacturer, year, JSON.stringify(opts.platforms ?? ['vpx']), opts.display ?? null, opts.image ?? null,
    );
}

/** Two Dominos, Gottlieb first so a `LIMIT 1` would answer with it. */
async function dominos() {
    await row('domino-g', 'Domino', 'Gottlieb', 1968, { platforms: ['vpx'], display: 'Domino (Gottlieb)', image: 'https://img.example/g.jpg' });
    await row('domino-w', 'Domino', 'Williams', 1952, { platforms: ['fp'], display: 'Domino (Williams)', image: 'https://img.example/w.jpg' });
}

async function linkOf(gameId: string): Promise<string | null> {
    const db = await getDatabase();
    return (await db.get<{ global_game_id: string | null }>('SELECT global_game_id FROM games WHERE id = ?', gameId))!.global_game_id;
}

async function libraryLink(roomId: string, name: string, globalGameId: string) {
    const db = await getDatabase();
    await db.run('INSERT INTO game_room_game_library (game_room_id, game_name, global_game_id) VALUES (?, ?, ?)', roomId, name, globalGameId);
}

describe('catalogueLinkFor: the one chain', () => {
    beforeEach(async () => { await setupTestDb(); });

    it('the one row of a name; a tie when two hold it; nothing for no row or a placeholder', async () => {
        await row('titan', 'Titan', 'Gottlieb', 1982);
        await dominos();
        expect(await catalogueLinkFor({ name: 'titan' })).toEqual({ id: 'titan', name: 'Titan', via: 'only' });
        expect(await catalogueLinkFor({ name: 'Domino' })).toBe('tie');
        expect(await catalogueLinkFor({ name: 'Nope' })).toBeNull();
        expect(await catalogueLinkFor({ name: '[Pending Pick]' })).toBeNull();
    });

    it('the room game list settles a tie, and beats the one row of a name', async () => {
        await dominos();
        await row('xf-vps', 'The X Files', 'Sega', 1997);
        await row('xf-new', 'X-Files', 'Sega', 1997);
        const roomId = await createTestRoom('links-a', 'Links A');
        await libraryLink(roomId, 'Domino', 'domino-w');
        await libraryLink(roomId, 'X-Files', 'xf-vps');
        expect(await catalogueLinkFor({ name: 'Domino', roomId })).toMatchObject({ id: 'domino-w', via: 'library' });
        // A merged-away name the room still uses: its list points at the survivor.
        expect(await catalogueLinkFor({ name: 'X-Files', roomId })).toMatchObject({ id: 'xf-vps', via: 'library' });
        // The room is read from the tournament when not given.
        const t = await createTestTournament(roomId);
        expect(await catalogueLinkFor({ name: 'Domino', tournamentId: t })).toMatchObject({ id: 'domino-w', via: 'library' });
    });

    it('the tournament rules settle a tie before the room list', async () => {
        await dominos();
        const roomId = await createTestRoom('links-b', 'Links B');
        const t = await createTestTournament(roomId);
        const db = await getDatabase();
        await db.run('UPDATE tournaments SET platform_rules = ? WHERE id = ?', JSON.stringify({
            engines: { required: ['fp'], excluded: [] }, devices: { required: [], excluded: [] },
        }), t);
        await libraryLink(roomId, 'Domino', 'domino-g');
        expect(await catalogueLinkFor({ name: 'Domino', tournamentId: t, roomId })).toMatchObject({ id: 'domino-w', via: 'rules' });
    });

    it('a game row\'s own link, and the tournament\'s live game of that name, come first', async () => {
        await dominos();
        const roomId = await createTestRoom('links-c', 'Links C');
        const t = await createTestTournament(roomId);
        const g = await createTestGame(t, { name: 'Domino' });
        const db = await getDatabase();
        await db.run('UPDATE games SET global_game_id = ? WHERE id = ?', 'domino-w', g);
        expect(await catalogueLinkFor({ name: 'Domino', gameId: g })).toMatchObject({ id: 'domino-w', via: 'linked' });
        expect(await catalogueLinkFor({ name: 'Domino', tournamentId: t })).toMatchObject({ id: 'domino-w', via: 'linked' });
    });
});

describe('every new room game is linked', () => {
    beforeEach(async () => { await setupTestDb(); });

    it('rememberCatalogueEntry stores the chain\'s row, a pin or a queued game alike; a tie stores nothing', async () => {
        await row('titan', 'Titan', 'Gottlieb', 1982);
        await dominos();
        const roomId = await createTestRoom('links-d', 'Links D');
        const t = await createTestTournament(roomId);
        const titan = await createTestGame(t, { name: 'Titan', status: 'QUEUED' });
        const domino = await createTestGame(t, { name: 'Domino', status: 'QUEUED' });
        await rememberCatalogueEntry(titan);
        await rememberCatalogueEntry(domino);
        expect(await linkOf(titan)).toBe('titan');
        expect(await linkOf(domino)).toBeNull();
        await libraryLink(roomId, 'Domino', 'domino-g');
        await rememberCatalogueEntry(domino);
        expect(await linkOf(domino)).toBe('domino-g');
    });

    it('library defaults read the game\'s own row, never the first of its name', async () => {
        await dominos();
        const roomId = await createTestRoom('links-e', 'Links E');
        const t = await createTestTournament(roomId);
        const g = await createTestGame(t, { name: 'Domino' });
        const db = await getDatabase();
        await applyLibraryDefaults(db, roomId, g, 'Domino');
        expect((await db.get<{ display_name: string | null }>('SELECT display_name FROM games WHERE id = ?', g))!.display_name).toBeNull();
        await db.run('UPDATE games SET global_game_id = ? WHERE id = ?', 'domino-w', g);
        await applyLibraryDefaults(db, roomId, g, 'Domino');
        expect((await db.get<{ display_name: string | null }>('SELECT display_name FROM games WHERE id = ?', g))!.display_name).toBe('Domino (Williams)');
    });
});

describe('migration 240: backfill', () => {
    beforeEach(async () => { await setupTestDb(); });

    it('links every unlinked game the chain can place, counts the ties, keeps existing links', async () => {
        await row('titan', 'Titan', 'Gottlieb', 1982);
        await dominos();
        const roomId = await createTestRoom('links-f', 'Links F');
        const t = await createTestTournament(roomId);
        const done = await createTestGame(t, { name: 'Titan', status: 'COMPLETED' });
        const live = await createTestGame(t, { name: 'titan' });
        const tie = await createTestGame(t, { name: 'Domino' });
        const kept = await createTestGame(t, { name: 'Domino', status: 'ARCHIVED' });
        const none = await createTestGame(t, { name: 'Not In Catalogue' });
        const placeholder = await createTestGame(t, { name: '[Pending Pick]', status: 'QUEUED' });
        const db = await getDatabase();
        await db.run('UPDATE games SET global_game_id = ? WHERE id = ?', 'domino-g', kept);

        const r = await backfillRoomGameLinks(db);
        expect(r).toMatchObject({ linked: 2, byVia: { only: 2 }, tiedGames: 1, tiedNames: [{ name: 'Domino', games: 1 }], noRow: 1 });
        expect(await linkOf(done)).toBe('titan');
        expect(await linkOf(live)).toBe('titan');
        expect(await linkOf(tie)).toBeNull();
        expect(await linkOf(kept)).toBe('domino-g');
        expect(await linkOf(none)).toBeNull();
        expect(await linkOf(placeholder)).toBeNull();
        expect((await backfillRoomGameLinks(db)).linked).toBe(0);
    });
});

describe('reads take a name only when one row holds it', () => {
    beforeEach(async () => { await setupTestDb(); });

    it('the shared SQL condition', async () => {
        await row('titan', 'Titan', 'Gottlieb', 1982);
        await dominos();
        const db = await getDatabase();
        const hits = await db.all<Array<{ id: string }>>(
            `SELECT gg.id FROM global_games gg WHERE gg.status = 'approved' AND ${onlyRowOfItsNameSql('gg')} ORDER BY gg.id`,
        );
        expect(hits.map(h => h.id)).toEqual(['titan']);
    });

    it('the room dashboard: the linked row\'s art, none for an unlinked tie', async () => {
        await dominos();
        const roomId = await createTestRoom('links-g', 'Links G');
        const t = await createTestTournament(roomId);
        const g = await createTestGame(t, { name: 'Domino' });
        const dash = await getDashboardData(roomId);
        expect(JSON.stringify(dash)).not.toContain('img.example/g.jpg');
        const db = await getDatabase();
        await db.run('UPDATE games SET global_game_id = ? WHERE id = ?', 'domino-w', g);
        expect(JSON.stringify(await getDashboardData(roomId))).toContain('img.example/w.jpg');
    });
});

describe('the health report', () => {
    beforeEach(async () => { await setupTestDb(); });

    it('lists a live, unlinked room game whose name is a tie, and not a finished or linked one', async () => {
        await dominos();
        const roomId = await createTestRoom('links-h', 'Links H');
        const t = await createTestTournament(roomId);
        const db = await getDatabase();
        await db.run('UPDATE games SET game_room_id = ? WHERE tournament_id = ?', roomId, t);
        await createTestGame(t, { name: 'Domino' });
        await createTestGame(t, { name: 'Domino', status: 'COMPLETED' });
        const linked = await createTestGame(t, { name: 'domino', status: 'QUEUED' });
        await db.run('UPDATE games SET global_game_id = ? WHERE id = ?', 'domino-g', linked);
        const tied = (await CatalogueHealthService.report()).checks.find(c => c.key === 'room_games_tied')!;
        expect(tied.count).toBe(1);
        expect(tied.alerts).toBe(true);
        expect(tied.items[0]!.label).toBe('Domino in Links H');
        expect(tied.items[0]!.rows.map(r => r.id).sort()).toEqual(['domino-g', 'domino-w']);
    });
});
