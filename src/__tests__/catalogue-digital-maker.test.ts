import { describe, it, expect, beforeEach } from 'vitest';
import { setupTestDb } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { GlobalGameService } from '../services/GlobalGameService.js';
import { parseBarePackTitle } from '../services/AtGamesEStoreClient.js';
import { STEAM_PINBALL_PRODUCTS } from '../services/SteamPinballImportService.js';

/**
 * Two blanks on tables whose store says who made them (2026-12-27): AtGames
 * sold "1776 American Revolution Pack" with no contents list, and Steam's
 * Zaccaria Pinball tables came in with no maker or studio.
 */
describe('a pack titled only "<table> Pack" names its table', () => {
    it('reads the table name', () => {
        expect(parseBarePackTitle('1776 American Revolution Pack (For Legends Pinball HD and Legends Pinball Micro HD Only)'))
            .toBe('1776 American Revolution');
    });

    it.each([
        'Dr. Seuss™ Pinball Pack 1 (For Legends 4K™ Pinball ONLY)',
        'Natural History Pinball Pack 3 <br>(For Legends 4K™ Pinball ONLY)',
        'Rare Pinball Pack (For Legends 4K™ Pinball ONLY)',
        'Gearbox® Pinball Legends Mini Pack (For Legends 4K™ Pinball ONLY)',
        'Baby Shark Legends Single Pack (For Legends 4K™ Pinball ONLY)',
        'Sunken Galleon (For Legends Pinball HD and Legends Pinball Micro HD Only)',
    ])('leaves %s alone', title => {
        expect(parseBarePackTitle(title)).toBeNull();
    });
});

describe('fillDigitalMaker', () => {
    const zaccaria = STEAM_PINBALL_PRODUCTS.find(p => p.appId === 444930)!.credit!;

    beforeEach(async () => { await setupTestDb(); });

    async function steamRow(name: string, set: Record<string, string> = {}) {
        const { id } = await GlobalGameService.upsert({
            name, type: 'pinball', platforms: ['zaccaria'], imported_from: 'steam-pinball', commercial_release: true,
        });
        const db = await getDatabase();
        for (const [col, value] of Object.entries(set)) await db.run(`UPDATE global_games SET ${col} = ? WHERE id = ?`, value, id);
        await GlobalGameService.fillDigitalMaker(id, zaccaria, 'steam-pinball');
        const row = await db.get<{ manufacturer: string | null; studio: string | null }>(
            'SELECT manufacturer, studio FROM global_games WHERE id = ?', id);
        return { id, maker: row!.manufacturer, studio: row!.studio };
    }

    it('fills both blanks', async () => {
        expect(await steamRow('Cine Star EM+')).toMatchObject({ maker: 'Zaccaria', studio: 'Magic Pixel' });
    });

    it('keeps a maker the row already has', async () => {
        expect(await steamRow('Nautilus', { manufacturer: 'Playmatic' })).toMatchObject({ maker: 'Playmatic', studio: 'Magic Pixel' });
    });

    it('leaves another studio\'s table alone', async () => {
        expect(await steamRow('Sunken Galleon', { studio: 'AtGames Originals' })).toMatchObject({ maker: null, studio: 'AtGames Originals' });
    });

    it('never names the maker of a real machine', async () => {
        expect(await steamRow('Strike', { opdb_id: 'Gxxxx-Myyyy' })).toMatchObject({ maker: null });
    });

    it('keeps a maker a super admin cleared blank', async () => {
        expect(await steamRow('Hot Wheels EM+', { field_sources: '{"manufacturer":"super_admin"}' })).toMatchObject({ maker: null });
    });

    it('an AtGames table the store cannot place yet still lands on the filled row', async () => {
        const { id } = await steamRow('Cine Star EM+');
        const res = await GlobalGameService.upsert({
            name: 'Cine Star EM+', type: 'pinball', platforms: ['atgames_native'], atgames_id: 50999,
            original_work: true, imported_from: 'atgames',
        });
        expect(res).toMatchObject({ id, action: 'updated' });
    });

    it('and still refuses a row whose maker came from anywhere else', async () => {
        const { id } = await steamRow('Space Shuttle', { manufacturer: 'Williams' });
        const res = await GlobalGameService.upsert({
            name: 'Space Shuttle', type: 'pinball', platforms: ['atgames_native'], atgames_id: 50998,
            original_work: true, imported_from: 'atgames',
        });
        expect(res.id).not.toBe(id);
    });
});
