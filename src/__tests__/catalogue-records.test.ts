import { describe, it, expect, beforeEach } from 'vitest';
import crypto from 'crypto';
import { setupTestDb } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { GlobalGameService } from '../services/GlobalGameService.js';
import { CatalogueRecordService, recordKeysOf, steamRecordKey } from '../services/CatalogueRecordService.js';
import { CatalogueHealthService } from '../services/CatalogueHealthService.js';
import { backfillCatalogueRecords } from '../database/migrations/catalogueRecords.js';

/**
 * C23.3.2 (ADR 0053 decision 2): the crosswalk. Every source's record of a game
 * lives in `catalogue_records`, keyed (source, source_key), on one game.
 */

async function records(gameId: string) {
    return (await CatalogueRecordService.forGame(gameId)).map(r => ({
        source: r.source, key: r.source_key, placed_by: r.placed_by, name: r.name,
    }));
}

async function rawRow(r: {
    name: string; status?: string; imported_from?: string | null; vps_id?: string | null; opdb_id?: string | null;
    manufacturer?: string | null; year?: number | null; external_url?: string | null; image_url?: string | null;
}): Promise<string> {
    const db = await getDatabase();
    const id = crypto.randomUUID();
    await db.run(
        `INSERT INTO global_games (id, name, type, status, imported_from, vps_id, opdb_id, manufacturer, year, external_url, image_url)
         VALUES (?, ?, 'pinball', ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, r.name, r.status ?? 'approved', r.imported_from ?? null, r.vps_id ?? null, r.opdb_id ?? null,
        r.manufacturer ?? null, r.year ?? null, r.external_url ?? null, r.image_url ?? null,
    );
    return id;
}

describe('recordKeysOf', () => {
    it('takes the id columns, then the source\'s own key; Wizard folders fold case', () => {
        expect(recordKeysOf({ vps_id: 'ImqfuWt4', opdb_id: ' ', atgames_id: 4411, source_record: { source: 'Steam', key: ' 444930:locomotion ' } }))
            .toEqual([{ source: 'vps', key: 'ImqfuWt4' }, { source: 'atgames', key: '4411' }, { source: 'steam', key: '444930:locomotion' }]);
        expect(recordKeysOf({ source_record: { source: 'wizard', key: 'VPX-TAF' } })).toEqual([{ source: 'wizard', key: 'vpx-taf' }]);
        expect(steamRecordKey(444930, ' Locomotion ')).toBe('444930:locomotion');
    });
});

describe('upsert files the records its input carries', () => {
    beforeEach(async () => { await setupTestDb(); });

    it('a new row is placed by its own ids, labelled by its own source only', async () => {
        const { id } = await GlobalGameService.upsert({
            name: 'The X Files (Sega, 1997)', type: 'pinball', manufacturer: 'Sega', year: 1997,
            vps_id: 'ImqfuWt4', opdb_id: 'G4ODR-MDXEy', imported_from: 'vps',
        });
        expect(await records(id)).toEqual([
            { source: 'opdb', key: 'G4ODR-MDXEy', placed_by: 'id', name: null },
            { source: 'vps', key: 'ImqfuWt4', placed_by: 'id', name: 'The X Files (Sega, 1997)' },
        ]);

        // OPDB's own run labels its record; the VPS label is untouched.
        await GlobalGameService.upsert({ name: 'X-Files', type: 'pinball', manufacturer: 'Sega', year: 1997, opdb_id: 'G4ODR-MDXEy', imported_from: 'opdb', fill_only: true });
        expect(await records(id)).toEqual([
            { source: 'opdb', key: 'G4ODR-MDXEy', placed_by: 'id', name: 'X-Files' },
            { source: 'vps', key: 'ImqfuWt4', placed_by: 'id', name: 'The X Files (Sega, 1997)' },
        ]);
    });

    it('a Steam table that lands on another source\'s row by name is a name-placed record there', async () => {
        const vps = await GlobalGameService.upsert({ name: 'Locomotion', type: 'pinball', manufacturer: 'Zaccaria', year: 1981, vps_id: 'loco', imported_from: 'vps' });
        const steam = await GlobalGameService.upsert({
            name: 'Locomotion', type: 'pinball', imported_from: 'steam-pinball', commercial_release: true,
            source_record: { source: 'steam', key: steamRecordKey(444930, 'Locomotion') },
        });
        expect(steam.id).toBe(vps.id);
        expect(await records(vps.id)).toContainEqual({ source: 'steam', key: '444930:locomotion', placed_by: 'name', name: 'Locomotion' });
    });

    it('never moves a record an import lands somewhere else', async () => {
        const a = await GlobalGameService.upsert({ name: 'Domino', type: 'pinball', manufacturer: 'Gottlieb', year: 1968, opdb_id: 'dom-g', imported_from: 'opdb' });
        const b = await GlobalGameService.upsert({ name: 'Domino', type: 'pinball', manufacturer: 'Williams', year: 1952, vps_id: 'dom-w', imported_from: 'vps' });
        const db = await getDatabase();
        // A Steam record already on A; an input carrying it lands on B by its VPS id.
        await CatalogueRecordService.place(db, { source: 'steam', key: '1:domino' }, a.id, 'name');
        const again = await GlobalGameService.upsert({
            name: 'Domino', type: 'pinball', vps_id: 'dom-w', imported_from: 'vps',
            source_record: { source: 'steam', key: '1:domino' },
        });
        expect(again.id).toBe(b.id);
        expect((await records(a.id)).map(r => r.key)).toContain('1:domino');
        expect((await records(b.id)).map(r => r.key)).not.toContain('1:domino');
    });

    it('merge moves the records onto the survivor; delete drops them', async () => {
        const keep = await GlobalGameService.upsert({ name: 'The Addams Family', type: 'pinball', manufacturer: 'Bally', year: 1992, vps_id: 'taf', imported_from: 'vps' });
        const old = await rawRow({ name: 'Addams Family, The', imported_from: 'wizard', manufacturer: 'Bally', year: 1992 });
        const db = await getDatabase();
        await CatalogueRecordService.place(db, { source: 'wizard', key: 'vpx-taf-jp' }, old, 'backfill');
        await GlobalGameService.merge(keep.id, old);
        expect((await records(keep.id)).map(r => `${r.source}:${r.key}`)).toEqual(['vps:taf', 'wizard:vpx-taf-jp']);

        await GlobalGameService.delete(keep.id);
        const left = await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM catalogue_records`);
        expect(left!.n).toBe(0);
    });
});

describe('Wizard install folders', () => {
    beforeEach(async () => { await setupTestDb(); });

    it('are placed on the one approved row holding the folder\'s VPS game, and only then', async () => {
        const db = await getDatabase();
        const xFiles = await rawRow({ name: 'The X Files (Sega, 1997)', vps_id: 'ImqfuWt4', imported_from: 'vps' });
        await rawRow({ name: 'Twin A', vps_id: 'twin', imported_from: 'vps' });
        await rawRow({ name: 'Twin B', vps_id: 'twin', imported_from: 'vps' });
        await db.run(`INSERT INTO wizard_table_slugs (slug, vps_id, name) VALUES
            ('vpx-xfileshanibal', 'ImqfuWt4', 'X-Files Hanibal'), ('vpx-twin', 'twin', NULL), ('vpx-nobody', 'gone', NULL)`);

        expect(await CatalogueRecordService.placeWizardFolders(db)).toEqual({ placed: 1, unplaced: 2 });
        expect(await records(xFiles)).toEqual([{ source: 'wizard', key: 'vpx-xfileshanibal', placed_by: 'id', name: 'X-Files Hanibal' }]);
        // A second run files nothing new.
        expect((await CatalogueRecordService.placeWizardFolders(db)).placed).toBe(0);
    });
});

describe('migration 238: backfillCatalogueRecords', () => {
    beforeEach(async () => { await setupTestDb(); });

    it('files the id columns, the Wizard folders, and the old rows\' unlisted folders; runs once', async () => {
        const db = await getDatabase();
        const xFiles = await rawRow({ name: 'The X Files (Sega, 1997)', vps_id: 'ImqfuWt4', imported_from: 'vps' });
        const opdbOnly = await rawRow({ name: 'Titan', opdb_id: 'titan', imported_from: 'opdb' });
        await db.run(`INSERT INTO wizard_table_slugs (slug, vps_id) VALUES ('vpx-xfileshanibal', 'ImqfuWt4')`);
        // Old README rows: one whose folder the manifest lists (it stays on the VPS row),
        // one whose folder it no longer lists (the old row is that folder's only game).
        const listed = await rawRow({
            name: 'X-Files (Sega 1997)', imported_from: 'wizard',
            image_url: 'https://raw.githubusercontent.com/LegendsUnchained/vpx-standalone-alp4k/main/images/vpx-xfileshanibal.png',
        });
        const delisted = await rawRow({
            name: 'Medusa - JP', imported_from: 'wizard',
            external_url: 'https://github.com/LegendsUnchained/vpx-standalone-alp4k/tree/main/external/vpx-medusajp',
        });

        const tally = await backfillCatalogueRecords(db);
        expect(tally).toEqual({ vps: 1, opdb: 1, wizard: 1, 'wizard (old row)': 1 });
        expect((await records(xFiles)).map(r => `${r.source}:${r.key}:${r.placed_by}`))
            .toEqual(['vps:ImqfuWt4:backfill', 'wizard:vpx-xfileshanibal:id']);
        expect(await records(opdbOnly)).toEqual([{ source: 'opdb', key: 'titan', placed_by: 'backfill', name: 'Titan' }]);
        expect(await records(listed)).toEqual([]);
        expect(await records(delisted)).toEqual([{ source: 'wizard', key: 'vpx-medusajp', placed_by: 'backfill', name: 'Medusa - JP' }]);

        expect(await backfillCatalogueRecords(db)).toEqual({});
    });
});

describe('health report', () => {
    beforeEach(async () => { await setupTestDb(); });

    it('a row a source record names is not on the no-id lines', async () => {
        const steamRow = await rawRow({ name: 'Red Show Retro', imported_from: 'steam-pinball' });
        const bare = await rawRow({ name: 'Nobody Knows', imported_from: 'manual' });
        const ids = async () => {
            const r = await CatalogueHealthService.report();
            return r.checks.find(c => c.key === 'no_id_unused')!.items.flatMap(i => i.rows.map(x => x.id));
        };
        expect((await ids()).sort()).toEqual([steamRow, bare].sort());
        await CatalogueRecordService.place(await getDatabase(), { source: 'steam', key: '444930:red show retro' }, steamRow, 'name');
        expect(await ids()).toEqual([bare]);
    });
});
