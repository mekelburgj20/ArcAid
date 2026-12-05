import { describe, it, expect, beforeEach } from 'vitest';
import { setupTestDb } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { GlobalGameService } from '../services/GlobalGameService.js';
import { CatalogueHealthService, distinctVpsGames } from '../services/CatalogueHealthService.js';
import { identityByVpsId, describeIdentityByVpsId } from '../database/migrations/identityByVpsId.js';

/**
 * C23.8 (ADR 0053 decision 1): two VPS games are two games even when name,
 * type, maker and year agree. VPS lists 8 such pairs (Evel Knievel, Bally
 * 1977; Titan, Gottlieb 1982). The name step used to fold the second onto the
 * first and the identity index refused a second row.
 */

const evel = (vps_id: string, extra: Record<string, unknown> = {}) => ({
    name: 'Evel Knievel', manufacturer: 'Bally', year: 1977, type: 'pinball' as const,
    platforms: ['vpx'], vps_id, imported_from: 'vps', ...extra,
});

async function vpsIdsNamed(name: string): Promise<string[]> {
    const db = await getDatabase();
    const rows = await db.all<Array<{ vps_id: string | null }>>(
        'SELECT vps_id FROM global_games WHERE name = ? ORDER BY vps_id', name,
    );
    return rows.map(r => r.vps_id ?? '');
}

describe('two VPS games that agree on name, maker and year', () => {
    beforeEach(async () => { await setupTestDb(); });

    it('each gets its own row, and a re-sync of both changes neither', async () => {
        const a = await GlobalGameService.upsert(evel('vpsA'));
        const b = await GlobalGameService.upsert(evel('vpsB'));
        expect(a.action).toBe('inserted');
        expect(b.action).toBe('inserted');
        expect(b.id).not.toBe(a.id);

        const a2 = await GlobalGameService.upsert(evel('vpsA', { description: 'again' }));
        const b2 = await GlobalGameService.upsert(evel('vpsB', { description: 'again' }));
        expect(a2).toEqual({ id: a.id, action: 'updated' });
        expect(b2).toEqual({ id: b.id, action: 'updated' });
        expect(await vpsIdsNamed('Evel Knievel')).toEqual(['vpsA', 'vpsB']);
    });

    it('a source with no VPS id still lands on a VPS row by name, maker and year', async () => {
        const a = await GlobalGameService.upsert(evel('vpsA'));
        const opdb = await GlobalGameService.upsert({
            name: 'Evel Knievel', manufacturer: 'Bally', year: 1977, type: 'pinball',
            platforms: [], opdb_id: 'G1234-M5678', imported_from: 'opdb', fill_only: true,
        });
        expect(opdb).toEqual({ id: a.id, action: 'updated' });
    });

    it('a different OPDB id with the same name, maker and year still merges (a source re-index)', async () => {
        const first = await GlobalGameService.upsert({
            name: 'Titan', manufacturer: 'Gottlieb', year: 1982, type: 'pinball',
            platforms: [], opdb_id: 'G-old', imported_from: 'opdb',
        });
        const second = await GlobalGameService.upsert({
            name: 'Titan', manufacturer: 'Gottlieb', year: 1982, type: 'pinball',
            platforms: [], opdb_id: 'G-new', imported_from: 'opdb',
        });
        expect(second.id).toBe(first.id);
    });

    it('the health report does not list the pair as a likely duplicate', async () => {
        await GlobalGameService.upsert(evel('vpsA'));
        await GlobalGameService.upsert(evel('vpsB'));
        const report = await CatalogueHealthService.report();
        const dupes = report.checks.find(c => c.key === 'likely_duplicates')!;
        expect(dupes.items.map(i => i.label)).not.toContain('Evel Knievel');
    });
});

describe('distinctVpsGames', () => {
    it('is true only when every row holds its own VPS id', () => {
        expect(distinctVpsGames([{ vps_id: 'a' }, { vps_id: 'b' }])).toBe(true);
        expect(distinctVpsGames([{ vps_id: 'a' }, { vps_id: null }])).toBe(false);
        expect(distinctVpsGames([{ vps_id: 'a' }, { vps_id: 'a' }])).toBe(false);
        expect(distinctVpsGames([{ vps_id: 'a' }, { vps_id: 'b' }, { vps_id: '' }])).toBe(false);
    });
});

describe('migration 243: identity by VPS id', () => {
    beforeEach(async () => { await setupTestDb(); });

    it('releases a VPS record folded onto another VPS game, and the next sync makes that game its own row', async () => {
        const a = await GlobalGameService.upsert(evel('vpsA'));
        const db = await getDatabase();
        // The state an old sync left: B's record filed on A's row (folded by name).
        await db.run(
            `INSERT INTO catalogue_records (source, source_key, global_game_id, name, manufacturer, year, placed_by)
             VALUES ('vps', 'vpsB', ?, 'Evel Knievel', 'Bally', 1977, 'name')`,
            a.id,
        );
        // Without the release, B lands on A's row through the crosswalk.
        expect((await GlobalGameService.upsert(evel('vpsB'))).id).toBe(a.id);
        await db.run(`UPDATE global_games SET vps_id = 'vpsA' WHERE id = ?`, a.id);

        const result = await identityByVpsId(db);
        expect(result.removed).toEqual([{ key: 'vpsB', gameId: a.id, gameName: 'Evel Knievel', recordName: 'Evel Knievel' }]);
        expect(describeIdentityByVpsId(result)).toContain('VPS vpsB');

        const b = await GlobalGameService.upsert(evel('vpsB'));
        expect(b.action).toBe('inserted');
        expect(b.id).not.toBe(a.id);
        expect(await vpsIdsNamed('Evel Knievel')).toEqual(['vpsA', 'vpsB']);

        // Its own record is kept, and a second run releases nothing.
        expect((await identityByVpsId(db)).removed).toEqual([]);
        const recs = await db.all<Array<{ source_key: string; global_game_id: string }>>(
            `SELECT source_key, global_game_id FROM catalogue_records WHERE source = 'vps' ORDER BY source_key`,
        );
        expect(recs).toEqual([{ source_key: 'vpsA', global_game_id: a.id }, { source_key: 'vpsB', global_game_id: b.id }]);
    });

    it('the index still refuses a true duplicate (same VPS id or none)', async () => {
        const db = await getDatabase();
        const ins = (id: string, vps: string | null) => db.run(
            `INSERT INTO global_games (id, name, normalized_name, type, manufacturer, year, platforms, features, status, imported_from, vps_id)
             VALUES (?, 'Titan', 'titan', 'pinball', 'Gottlieb', 1982, '[]', '[]', 'approved', 'vps', ?)`, id, vps,
        );
        await ins('t1', null);
        await expect(ins('t2', null)).rejects.toThrow(/UNIQUE/);
        await ins('t3', 'v1');
        await ins('t4', 'v2');
    });
});
