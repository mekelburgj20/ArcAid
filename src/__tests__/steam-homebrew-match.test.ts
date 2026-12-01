import { describe, it, expect, beforeEach } from 'vitest';
import { setupTestDb } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { GlobalGameService, isHomebrewRow } from '../services/GlobalGameService.js';
import { SteamPinballImportService, STEAM_PINBALL_PRODUCTS } from '../services/SteamPinballImportService.js';
import { PACK_CONTENTS, SW_VR_SEED_TABLES } from '../services/steamPinballPackContents.js';

/**
 * v2.296.2 — a Steam (publisher) table never lands on a fan-made one.
 *
 * Eleven VPX / Future Pinball originals on production carried Zen's or
 * Zaccaria's engine, store link and art (owner 2026-11-30). Every case here is
 * one of those rows, or a regression a replay of the real import caught.
 */
const FX = STEAM_PINBALL_PRODUCTS.find(p => p.appId === 2328760)!;
const ZACCARIA = STEAM_PINBALL_PRODUCTS.find(p => p.appId === 444930)!;

async function row(id: string, name: string, manufacturer: string | null, year: number | null, platforms: string[], extra: { opdb_id?: string } = {}) {
    const db = await getDatabase();
    await db.run(
        `INSERT INTO global_games (id, name, type, manufacturer, year, platforms, status, opdb_id, imported_from)
         VALUES (?, ?, 'pinball', ?, ?, ?, 'approved', ?, 'vps')`,
        id, name, manufacturer, year, JSON.stringify(platforms), extra.opdb_id ?? null,
    );
}

async function platforms(id: string): Promise<string[]> {
    const db = await getDatabase();
    const r = await db.get<{ platforms: string }>('SELECT platforms FROM global_games WHERE id = ?', id);
    return JSON.parse(r!.platforms);
}

async function importTable(name: string, product = FX) {
    const svc = SteamPinballImportService as unknown as {
        upsertTable(n: string, p: typeof FX, img?: string, url?: string): Promise<string>;
    };
    return svc.upsertTable(name, product, undefined, 'https://store.steampowered.com/app/1/');
}

describe('a Steam table never lands on a fan-made table', () => {
    beforeEach(async () => { await setupTestDb(); });

    it('the exact "X Pinball" row wins over the fan-made "X"', async () => {
        await row('fan', 'Knight Rider', 'Original', 2021, ['vpx', 'fp']);
        await row('zen', 'Knight Rider Pinball', 'Zen Studios', 2024, ['atgames_native']);

        await importTable('Knight Rider Pinball');

        expect(await platforms('fan')).toEqual(['vpx', 'fp']);
        expect(await platforms('zen')).toContain('fx');
    });

    it('the exact "X Pinball" row also wins over a REAL machine named "X"', async () => {
        await row('fan', 'The Princess Bride', 'Original', 2020, ['vpx']);
        await row('real', 'The Princess Bride', 'Multimorphic', 2024, ['real']);
        await row('zen', 'The Princess Bride Pinball', null, null, ['fx']);

        await importTable('The Princess Bride Pinball');

        expect(await platforms('fan')).toEqual(['vpx']);
        expect(await platforms('real')).toEqual(['real']);
    });

    it('a same-named publisher row is chosen over the fan-made one', async () => {
        await row('fan', 'Shooting The Rapids Deluxe', 'Original', 2026, ['vpx']);
        await row('zac', 'Shooting the Rapids Deluxe', 'Zaccaria', null, ['atgames_native']);

        await importTable('Shooting the Rapids Deluxe', ZACCARIA);

        expect(await platforms('fan')).toEqual(['vpx']);
        expect(await platforms('zac')).toContain('zaccaria');
    });

    it('with only a fan-made namesake, the publisher table gets its own row', async () => {
        await row('fan', 'Lone Fan Table', 'Original', 2020, ['vpx']);

        expect(await importTable('Lone Fan Table')).toBe('imported');

        expect(await platforms('fan')).toEqual(['vpx']);
    });

    it('a fan-made row is refused through its alias too', async () => {
        await row('fan', 'Fan Remix', 'Original', 2020, ['vpx']);
        const db = await getDatabase();
        await db.run('UPDATE global_games SET dedup_aliases = ? WHERE id = ?', JSON.stringify(['Some Licence']), 'fan');

        expect(await importTable('Some Licence')).toBe('imported');

        expect(await platforms('fan')).toEqual(['vpx']);
    });
});

describe('what the rule must not change', () => {
    beforeEach(async () => { await setupTestDb(); });

    it('a bare Steam name still goes to Zen\'s "X Pinball", not the real machine "X"', async () => {
        await row('de', 'Jurassic Park', 'Data East', 1993, ['real', 'vpx']);
        await row('zen', 'Jurassic Park Pinball', 'Zen Studios', 2018, ['atgames_native']);

        await importTable('Jurassic Park');

        expect(await platforms('de')).toEqual(['real', 'vpx']);
        expect(await platforms('zen')).toContain('fx');
    });

    it('a port of a real machine still lands on that machine', async () => {
        await row('afm', 'Attack from Mars', 'Bally', 1995, ['real', 'vpx']);

        await importTable('Attack from Mars');

        expect(await platforms('afm')).toContain('fx');
    });

    it('other importers still match a fan-made row by name', async () => {
        await row('fan', 'Some Fan Table', 'Original', 2020, ['vpx']);

        const r = await GlobalGameService.upsert({ name: 'Some Fan Table', type: 'pinball', platforms: ['vpx'], imported_from: 'wizard' });

        expect(r.id).toBe('fan');
    });

    it('a row mixing identities (OPDB or AtGames id) is not treated as purely fan-made', () => {
        expect(isHomebrewRow({ manufacturer: 'Original' })).toBe(true);
        expect(isHomebrewRow({ manufacturer: 'Original', opdb_id: 'GrOY9-Mq14V' })).toBe(false);
        expect(isHomebrewRow({ manufacturer: 'Original', atgames_id: 50202 })).toBe(false);
        expect(isHomebrewRow({ manufacturer: 'Zen Studios' })).toBe(false);
        expect(isHomebrewRow({ manufacturer: null })).toBe(false);
    });
});

describe('Star Wars tables use the Zen rows\' names', () => {
    it('never the bare names, which would fall through to a fan-made table or Stern\'s machine', () => {
        const all = [...Object.values(PACK_CONTENTS).flat(), ...SW_VR_SEED_TABLES];
        expect(all).not.toContain('The Mandalorian');
        expect(all).not.toContain('Darth Vader');
        expect(all).toContain('Star Wars Pinball - The Mandalorian');
        expect(all).toContain('Star Wars Pinball - Darth Vader');
    });
});
