import { describe, it, expect, beforeEach } from 'vitest';
import { setupTestDb, createTestRoom, createTestTournament, createTestGame } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { GlobalGameService } from '../services/GlobalGameService.js';
import { catalogueLinkFor } from '../services/CatalogueEntryResolver.js';
import { GameArtService } from '../services/GameArtService.js';
import { catalogueIdForName } from '../utils/ratingTarget.js';
import { trimCatalogueNames, describeTrimResult } from '../database/migrations/trimCatalogueNames.js';
import { normalizeGameName, trimCatalogueName } from '../utils/catalogueUtils.js';

/**
 * C23.7: catalogue names are stored trimmed. VPS spells a few names with a
 * trailing space ("Big Trouble in Little China ", VPS njaR7FTf1J), and an
 * exact-name read never reached such a row.
 */

async function rawRow(id: string, name: string, opts: { manufacturer?: string; year?: number; status?: string } = {}) {
    const db = await getDatabase();
    await db.run(
        `INSERT INTO global_games (id, name, normalized_name, type, manufacturer, year, platforms, features, status, imported_from)
         VALUES (?, ?, ?, 'pinball', ?, ?, '["vpx"]', '[]', ?, 'vps')`,
        id, name, name.trim().toLowerCase(), opts.manufacturer ?? 'Original', opts.year ?? 2026, opts.status ?? 'approved',
    );
}

async function nameOf(id: string): Promise<string | undefined> {
    const db = await getDatabase();
    return (await db.get<{ name: string }>('SELECT name FROM global_games WHERE id = ?', id))?.name;
}

async function linkOf(gameId: string): Promise<string | null> {
    const db = await getDatabase();
    return (await db.get<{ global_game_id: string | null }>('SELECT global_game_id FROM games WHERE id = ?', gameId))!.global_game_id;
}

describe('trimCatalogueName', () => {
    it('trims both ends (a no-break space too) and keeps the inner spacing', () => {
        expect(trimCatalogueName('Big Trouble in Little China ')).toBe('Big Trouble in Little China');
        expect(trimCatalogueName(' Phantogram\t')).toBe('Phantogram');
        expect(trimCatalogueName('A  B')).toBe('A  B');
        expect(trimCatalogueName(null)).toBeNull();
        expect(trimCatalogueName(undefined)).toBeUndefined();
    });
});

describe('catalogue writes store the name trimmed', () => {
    beforeEach(async () => { await setupTestDb(); });

    it('a spaced import lands trimmed, and a re-import of the same VPS id updates that row', async () => {
        const first = await GlobalGameService.upsert({
            name: 'Big Trouble in Little China ', display_name: ' Big Trouble ', manufacturer: 'Original', year: 2026,
            type: 'pinball', platforms: ['vpx'], vps_id: 'njaR7FTf1J', imported_from: 'vps',
        });
        expect(first.action).toBe('inserted');
        const db = await getDatabase();
        const row = await db.get<{ name: string; display_name: string; normalized_name: string }>(
            'SELECT name, display_name, normalized_name FROM global_games WHERE id = ?', first.id,
        );
        expect(row).toEqual({
            name: 'Big Trouble in Little China', display_name: 'Big Trouble', normalized_name: 'big trouble in little china',
        });

        const again = await GlobalGameService.upsert({
            name: 'Big Trouble in Little China ', manufacturer: 'Original', year: 2026,
            type: 'pinball', platforms: ['vpx'], vps_id: 'njaR7FTf1J', imported_from: 'vps',
        });
        expect(again).toEqual({ id: first.id, action: 'updated' });
        expect((await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM global_games'))!.n).toBe(1);
    });

    it('a rename is stored trimmed', async () => {
        await rawRow('ph', 'Phantogram');
        expect(await GlobalGameService.update('ph', { name: '  Phantogram (Original) ' })).toBe(true);
        const db = await getDatabase();
        expect(await db.get('SELECT name, normalized_name FROM global_games WHERE id = ?', 'ph'))
            .toEqual({ name: 'Phantogram (Original)', normalized_name: normalizeGameName('Phantogram (Original)') });
    });
});

describe('migration 242: trim catalogue names', () => {
    beforeEach(async () => { await setupTestDb(); });

    it('trims, links an unlinked room game under the spaced name first, leaves a collision, and is idempotent', async () => {
        // The 2026 Original under a spaced name, beside two rows of the trimmed name.
        await rawRow('btlc-2026', 'Big Trouble in Little China ', { year: 2026 });
        await rawRow('btlc-2020', 'Big Trouble in Little China', { year: 2020 });
        await rawRow('btlc-2022', 'Big Trouble in Little China', { year: 2022 });
        // Trimming this one would make it a second (name, type, maker, year).
        await rawRow('fw-spaced', 'Fireworks Mania ', { year: 2021 });
        await rawRow('fw', 'Fireworks Mania', { year: 2021 });
        // A pending proposal is trimmed too, and links nothing.
        await rawRow('hm', 'Heavy Metal Remastered ', { status: 'pending' });

        const roomId = await createTestRoom('trim-a', 'Trim A');
        const t = await createTestTournament(roomId);
        const spacedGame = await createTestGame(t, { name: 'Big Trouble in Little China ', status: 'COMPLETED' });
        const trimmedGame = await createTestGame(t, { name: 'Big Trouble in Little China', status: 'COMPLETED' });
        const placeholder = await createTestGame(t, { name: '[Pending Pick]', status: 'QUEUED' });
        const pendingGame = await createTestGame(t, { name: 'Heavy Metal Remastered ', status: 'COMPLETED' });

        const db = await getDatabase();
        const r = await trimCatalogueNames(db);
        expect(r.trimmed).toBe(2);
        expect(r.linked).toBe(1);
        expect(r.left).toEqual(['"Fireworks Mania" (fw-spaced)']);
        expect(describeTrimResult(r)).toBe(
            '[migration] 242: catalogue names trimmed: 2 trimmed, 1 room games linked, 1 left (collision: "Fireworks Mania" (fw-spaced)).',
        );

        expect(await nameOf('btlc-2026')).toBe('Big Trouble in Little China');
        expect((await db.get<{ normalized_name: string }>('SELECT normalized_name FROM global_games WHERE id = ?', 'btlc-2026'))!.normalized_name)
            .toBe('big trouble in little china');
        expect(await nameOf('hm')).toBe('Heavy Metal Remastered');
        expect(await nameOf('fw-spaced')).toBe('Fireworks Mania ');
        // The spaced room game keeps its name and points at its own row; the
        // trimmed-name game (three rows now) and the placeholder stay unlinked.
        expect(await linkOf(spacedGame)).toBe('btlc-2026');
        expect((await db.get<{ name: string }>('SELECT name FROM games WHERE id = ?', spacedGame))!.name).toBe('Big Trouble in Little China ');
        expect(await linkOf(trimmedGame)).toBeNull();
        expect(await linkOf(placeholder)).toBeNull();
        expect(await linkOf(pendingGame)).toBeNull();

        const second = await trimCatalogueNames(db);
        expect(second).toEqual({ trimmed: 0, linked: 0, left: ['"Fireworks Mania" (fw-spaced)'] });
    });

    it('never links a spaced name two approved rows hold', async () => {
        await rawRow('a', 'Godzilla Remix ', { year: 2023, manufacturer: 'Original' });
        await rawRow('b', 'Godzilla Remix ', { year: 2024, manufacturer: 'Original' });
        const roomId = await createTestRoom('trim-b', 'Trim B');
        const t = await createTestTournament(roomId);
        const game = await createTestGame(t, { name: 'Godzilla Remix ', status: 'COMPLETED' });
        const db = await getDatabase();
        expect(await trimCatalogueNames(db)).toEqual({ trimmed: 2, linked: 0, left: [] });
        expect(await linkOf(game)).toBeNull();
    });
});

describe('name readers and a spaced room-game name', () => {
    beforeEach(async () => { await setupTestDb(); });

    it('the rating store and the art lookup still reach the trimmed row', async () => {
        await rawRow('ph', 'Phantogram');
        const db = await getDatabase();
        await db.run(`UPDATE global_games SET image_url = 'https://example.test/ph.webp' WHERE id = 'ph'`);
        expect(await catalogueIdForName(db, 'Phantogram ')).toBe('ph');
        const matches = await GameArtService.catalogueForNames(['Phantogram ']);
        expect(matches.get(GameArtService.key('Phantogram '))?.globalGameId).toBe('ph');
    });
});

describe('catalogueLinkFor and a spaced room-game name', () => {
    beforeEach(async () => { await setupTestDb(); });

    it('finds the trimmed row', async () => {
        await rawRow('ph', 'Phantogram');
        expect(await catalogueLinkFor({ name: 'Phantogram ' })).toEqual({ id: 'ph', name: 'Phantogram', via: 'only' });
        expect(await catalogueLinkFor({ name: ' phantogram' })).toEqual({ id: 'ph', name: 'Phantogram', via: 'only' });
    });
});
