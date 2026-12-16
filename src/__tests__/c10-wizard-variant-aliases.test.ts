import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setupTestDb } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { GlobalGameService } from '../services/GlobalGameService.js';
import { WizardImportService } from '../services/WizardImportService.js';

/**
 * C10 — Wizard edition names ("Getaway: Baby Driver Edition") become search
 * aliases on the ONE catalogue row their VPS game already has.
 * Small manifest fixture; fetch is stubbed, no network.
 */
const GETAWAY_VPS = 'getaway1';
const manifest = (extra: Record<string, unknown> = {}) => ({
    'vpx-getaway': { name: 'Getaway: High Speed II (Williams 1992)', manufacturer: 'Williams', year: 1992, vpsdbId: GETAWAY_VPS },
    'vpx-getawaypup': { name: 'Getaway: Baby Driver Edition (Williams 1992)', manufacturer: 'Williams', year: 1992, vpsdbId: GETAWAY_VPS },
    'vpx-solo': { name: 'Solo Table (Bally 1990)', manufacturer: 'Bally', year: 1990, vpsdbId: 'solo0001' },
    ...extra,
});

let body: unknown = manifest();

async function sync() {
    await WizardImportService.importFromWizard();
}
async function row(vps: string) {
    const db = await getDatabase();
    const r = await db.get<{ id: string; name: string; aliases: string | null }>(
        'SELECT id, name, aliases FROM global_games WHERE vps_id = ?', vps,
    );
    return { id: r!.id, name: r!.name, aliases: JSON.parse(r!.aliases || '[]') as string[] };
}

describe('Wizard edition names as search aliases (C10)', () => {
    beforeEach(async () => {
        await setupTestDb();
        const db = await getDatabase();
        await db.run('DELETE FROM wizard_table_slugs');
        await db.run('DELETE FROM global_games');
        body = manifest();
        vi.stubGlobal('fetch', async (url: string) => {
            if (String(url) === WizardImportService.MANIFEST_URL) {
                return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
            }
            return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
        });
    });
    afterEach(() => vi.unstubAllGlobals());

    it('writes the edition name onto the one row, never a second game', async () => {
        await GlobalGameService.upsert({
            name: 'Getaway: High Speed II', manufacturer: 'Williams', year: 1992, type: 'pinball',
            platforms: ['vpx'], vps_id: GETAWAY_VPS, imported_from: 'vps',
        });
        await sync();
        const db = await getDatabase();
        const count = await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM global_games WHERE vps_id = ?', GETAWAY_VPS);
        expect(count!.n).toBe(1);
        const g = await row(GETAWAY_VPS);
        expect(g.name).toBe('Getaway: High Speed II');
        expect(g.aliases).toEqual(['Getaway: Baby Driver Edition']);
        expect((await row('solo0001')).aliases).toEqual([]);
    });

    it('finds the row by the edition name, in the catalogue search', async () => {
        await sync();
        const hit = await GlobalGameService.search('baby driver', { status: 'approved' });
        expect(hit.data.map(g => g.vps_id)).toEqual([GETAWAY_VPS]);
        expect((await GlobalGameService.search('nonexistent edition')).data).toEqual([]);
    });

    it('"also on the Wizard as" lists only the names the Wizard holds, not another source\'s alias', async () => {
        await sync();
        const g = await row(GETAWAY_VPS);
        const db = await getDatabase();
        await db.run('UPDATE global_games SET aliases = ? WHERE id = ?',
            JSON.stringify([...g.aliases, 'Somebody Else Alias']), g.id);
        const full = await GlobalGameService.getById(g.id);
        const [out] = await GlobalGameService.attachWizardAliases([full!]);
        expect(out!.wizard_aliases).toEqual(['Getaway: Baby Driver Edition']);
    });

    it('merges with other sources and a re-sync changes nothing', async () => {
        await sync();
        const g = await row(GETAWAY_VPS);
        const db = await getDatabase();
        await db.run('UPDATE global_games SET aliases = ? WHERE id = ?',
            JSON.stringify([...g.aliases, 'GW2 (from someone else)']), g.id);
        await sync();
        expect((await row(GETAWAY_VPS)).aliases.sort()).toEqual(['GW2 (from someone else)', g.aliases[0]!].sort());
    });

    it('removes an edition the manifest dropped, keeps another source\'s alias', async () => {
        await sync();
        const g = await row(GETAWAY_VPS);
        const db = await getDatabase();
        await db.run('UPDATE global_games SET aliases = ? WHERE id = ?',
            JSON.stringify([...g.aliases, 'Keep Me']), g.id);
        const m = manifest() as Record<string, unknown>;
        delete m['vpx-getawaypup'];
        body = m;
        await sync();
        expect((await row(GETAWAY_VPS)).aliases).toEqual(['Keep Me']);
    });
});
