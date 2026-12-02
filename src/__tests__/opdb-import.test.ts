import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setupTestDb } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { GlobalGameService } from '../services/GlobalGameService.js';
import { OPDBImportService, OPDB_EXPORT_URL, type OPDBEntry } from '../services/OPDBImportService.js';

/**
 * OPDB's public export (v2.299.3). The old opdb.org address is gone, and a
 * replay of the new file on a copy of the production catalogue found four ways
 * a plain import would have damaged it. Each has a test here.
 */
const entry = (over: Partial<OPDBEntry>): OPDBEntry => ({
    opdbId: 'G1-M1', entryType: 'machine', name: 'Test Machine', physicalMachine: true,
    createdAt: '2026-09-01T00:00:00.000000Z', year: 1990, manufacturer: { name: 'Bally' },
    type: 'ss', display: 'dmd', playerCount: 4, ipdbId: null, description: '', features: [], images: [],
    ...over,
});

const picture = (url: string): OPDBEntry['images'] => [{ primary: true, type: 'backglass', urls: { large: url } }];

async function row(id: string, cols: Record<string, unknown>) {
    const db = await getDatabase();
    const all: Record<string, unknown> = { id, type: 'pinball', status: 'approved', platforms: '["vpx"]', ...cols };
    const keys = Object.keys(all);
    await db.run(
        `INSERT INTO global_games (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`,
        ...keys.map(k => all[k]),
    );
}

async function read(id: string) {
    const db = await getDatabase();
    return (await db.get<Record<string, any>>('SELECT * FROM global_games WHERE id = ?', id))!;
}

async function names(): Promise<string[]> {
    const db = await getDatabase();
    return (await db.all<{ name: string }[]>('SELECT name FROM global_games ORDER BY name')).map(r => r.name);
}

describe('OPDB import', () => {
    let fetched: string[];
    let payload: unknown;

    const run = (...entries: OPDBEntry[]) => {
        payload = { entries };
        return OPDBImportService.importFromOPDB();
    };

    beforeEach(async () => {
        await setupTestDb();
        fetched = [];
        vi.stubGlobal('fetch', vi.fn(async (url: string) => {
            fetched.push(String(url));
            if (url === OPDB_EXPORT_URL) return new Response(JSON.stringify(payload), { status: 200 });
            return new Response('', { status: 404 }); // pictures
        }));
    });

    afterEach(() => { vi.unstubAllGlobals(); });

    it('reads the public export without a key and maps its fields', async () => {
        process.env.OPDB_API_KEY = 'secret-key';
        try {
            const result = await run(entry({
                opdbId: 'G1-M1-A1', entryType: 'alias', name: 'New Machine', ipdbId: 42,
                features: [{ name: 'Pro edition' }], images: picture('https://img.opdb.org/new-large.jpg'),
            }));
            expect(result).toEqual({ imported: 1, updated: 0, skipped: 0, total: 1 });
        } finally {
            delete process.env.OPDB_API_KEY;
        }
        expect(fetched[0]).toBe(OPDB_EXPORT_URL);
        expect(fetched.join()).not.toContain('secret-key');

        const db = await getDatabase();
        const r = (await db.get<Record<string, any>>(`SELECT * FROM global_games WHERE opdb_id = 'G1-M1-A1'`))!;
        expect(r).toMatchObject({
            name: 'New Machine', manufacturer: 'Bally', year: 1990, subtype: 'ss', players: 4,
            ipdb_url: 'https://www.ipdb.org/machine.cgi?id=42', imported_from: 'opdb',
            image_url: 'https://img.opdb.org/new-large.jpg', description: null,
        });
        expect(JSON.parse(r.platforms)).toEqual(['real']);
        expect(JSON.parse(r.features).map((f: string) => f.toLowerCase())).toEqual(['display_dmd', 'pro edition']);
    });

    it('skips groups and placeholders', async () => {
        await run(
            entry({ opdbId: 'G1', entryType: 'machineGroup', name: 'A Group', physicalMachine: false }),
            entry({ opdbId: 'G1-M2', name: 'Rush (Premium/LE)', physicalMachine: false }),
            entry({ opdbId: 'G1-M3', name: 'Rush (Pro)' }),
        );
        expect(await names()).toEqual(['Rush (Pro)']);
    });

    it('never replaces a value or picture the row has', async () => {
        await row('a', {
            name: 'Meteor Storm', manufacturer: 'Stern', year: 1980, subtype: 'SS', opdb_id: 'G1-M1', vps_id: 'v1',
            image_url: 'https://vps/art.webp', ipdb_url: 'http://www.ipdb.org/machine.cgi?id=7',
            imported_from: 'vps', platforms: '["vpx","real"]', field_sources: '{"platforms":"vps","manufacturer":"vps"}',
        });
        await run(entry({
            name: 'Meteor Storm', manufacturer: { name: 'Stern Electronics' }, year: 1979, ipdbId: 8,
            images: picture('https://img.opdb.org/x-large.jpg'),
        }));
        const r = await read('a');
        expect(r).toMatchObject({
            manufacturer: 'Stern', year: 1980, subtype: 'SS', opdb_id: 'G1-M1',
            image_url: 'https://vps/art.webp', ipdb_url: 'http://www.ipdb.org/machine.cgi?id=7',
            players: 4, // blank before, so filled
        });
        expect(JSON.parse(r.field_sources)).toMatchObject({ platforms: 'vps', manufacturer: 'vps' });
        expect(fetched).toEqual([OPDB_EXPORT_URL]); // its picture is not even downloaded
    });

    it('gives a picture to a row with none, but not to one with only a wheel', async () => {
        await row('none', { name: 'No Art', manufacturer: 'Bally', year: 1990, opdb_id: 'G1-M1' });
        await row('wheel', { name: 'Wheel Art', manufacturer: 'Bally', year: 1990, opdb_id: 'G1-M2', wheel_image_path: 'w.png' });
        await run(
            entry({ opdbId: 'G1-M1', name: 'No Art', images: picture('https://img.opdb.org/a.jpg') }),
            entry({ opdbId: 'G1-M2', name: 'Wheel Art', images: picture('https://img.opdb.org/b.jpg') }),
        );
        expect((await read('none')).image_url).toBe('https://img.opdb.org/a.jpg');
        expect((await read('wheel')).image_url).toBeNull();
    });

    it.each([null, 'opdb'])('keeps download, tutorial and rules links (row imported from %s)', async (source) => {
        const links = {
            table_download_urls: '[{"format":"vpx","url":"https://x/1"}]',
            tutorial_urls: '[{"url":"https://x/2"}]',
            rules_urls: '[{"url":"https://x/3"}]',
        };
        await row('a', { name: 'Linked', manufacturer: 'Bally', year: 1990, opdb_id: 'G1-M1', imported_from: source, ...links });
        await run(entry({ name: 'Linked' }));
        expect(await read('a')).toMatchObject(links);
    });

    it('another edition of a machine keeps the row and its OPDB id', async () => {
        await row('stern', { name: 'James Bond 007 (Stern, 2022)', normalized_name: 'james bond 007', manufacturer: 'Stern', year: 2022, opdb_id: 'GQ-M1-A1', platforms: '["real"]' });
        await row('fan', { name: 'James Bond 007', normalized_name: 'james bond 007', manufacturer: 'Original', year: 2022, vps_id: 'v1' });
        await run(
            entry({ opdbId: 'GQ-M1-A1', entryType: 'alias', name: 'James Bond 007 (LE)', manufacturer: { name: 'Stern' }, year: 2022 }),
            entry({ opdbId: 'GQ-M2', name: 'James Bond 007 (Pro)', manufacturer: { name: 'Stern' }, year: 2022 }),
        );
        expect(await names()).toEqual(['James Bond 007', 'James Bond 007 (Stern, 2022)']);
        expect((await read('stern')).opdb_id).toBe('GQ-M1-A1');
        expect(await read('fan')).toMatchObject({ opdb_id: null, platforms: '["vpx"]' });
    });

    it('does not bring back a machine merged away since the April import', async () => {
        await row('old', { name: 'Evel Knievel', normalized_name: 'evel knievel', manufacturer: 'Bally', year: 1977, opdb_id: 'G1-M9', imported_from: 'opdb', imported_at: '2026-04-12T07:31:57.499Z' });
        const merged = entry({ opdbId: 'G1-M8', name: 'Evel Knievel (EM)', year: 1976, createdAt: '2018-03-11T00:00:00.000000Z' });
        const added = entry({ opdbId: 'G1-M7', name: 'Brand New', createdAt: '2026-04-26T00:00:00.000000Z' });
        expect(await run(merged, added)).toMatchObject({ imported: 1, skipped: 1 });
        expect(await names()).toEqual(['Brand New', 'Evel Knievel']);
    });

    it('a catalogue that never had the April import gets every machine', async () => {
        await run(entry({ name: 'Evel Knievel (EM)', createdAt: '2018-03-11T00:00:00.000000Z' }));
        expect(await names()).toEqual(['Evel Knievel (EM)']);
    });

    it('holds and names a likely duplicate, but not for a fan-made table', async () => {
        await row('break', { name: 'Break', normalized_name: 'break', manufacturer: 'Video Dens', year: 1986 });
        await row('fan', { name: 'The Wizard', normalized_name: 'wizard', manufacturer: 'Original', year: 2021 });
        await run(
            entry({ opdbId: 'G1-M1', name: 'Break', manufacturer: { name: 'Videodens' }, year: 1986 }),
            entry({ opdbId: 'G1-M2', name: 'Wizard', manufacturer: { name: 'Headsup Pinball' }, year: 2022 }),
        );
        expect(await names()).toEqual(['Break', 'The Wizard', 'Wizard']);
        const db = await getDatabase();
        const log = await db.get<{ status: string; summary: string }>(`SELECT status, summary FROM sync_logs WHERE source = 'opdb'`);
        expect(log?.status).toBe('success');
        expect(log?.summary).toContain('Break (Videodens, 1986) ~ Break (Video Dens, 1986)');
        expect(log?.summary).not.toContain('Wizard');
    });

    it('a different IPDB number is never a likely duplicate (Titan)', async () => {
        await row('gottlieb', { name: 'Titan', normalized_name: 'titan', manufacturer: 'Gottlieb', year: 1982, ipdb_url: 'https://www.ipdb.org/machine.cgi?id=5330' });
        await row('dens', { name: 'Break', normalized_name: 'break', manufacturer: 'Video Dens', year: 1986, ipdb_url: 'https://www.ipdb.org/machine.cgi?id=5569' });
        await run(
            entry({ opdbId: 'G1-M1', name: 'Titan', manufacturer: { name: 'Taito' }, year: 1983, ipdbId: 5651 }),
            entry({ opdbId: 'G2-M1', name: 'Break', manufacturer: { name: 'Videodens' }, year: 1986, ipdbId: 5569 }),
        );
        expect(await names()).toEqual(['Break', 'Titan', 'Titan (Taito, 1983)']);
        expect(await read('gottlieb')).toMatchObject({ opdb_id: null, ipdb_url: 'https://www.ipdb.org/machine.cgi?id=5330' });
    });

    it('adds a machine whose name is taken under its maker and year, once', async () => {
        await row('sega', { name: 'Lost in Space', normalized_name: 'lost in space', manufacturer: 'Sega', year: 1998, vps_id: 'v1' });
        await row('arcade', { name: 'Defender', normalized_name: 'defender', type: 'video_game', platforms: '["mame"]' });
        const entries = [
            entry({ opdbId: 'G1-M1', name: 'Lost In Space', manufacturer: { name: 'Vector Pinball' }, year: 2026 }),
            entry({ opdbId: 'G2-M1', name: 'Defender', manufacturer: { name: 'ManilaMatic' }, year: 1987 }),
        ];
        expect(await run(...entries)).toMatchObject({ imported: 2 });
        expect(await run(...entries)).toMatchObject({ imported: 0, updated: 2 });
        expect(await names()).toEqual([
            'Defender', 'Defender (ManilaMatic, 1987)', 'Lost In Space (Vector Pinball, 2026)', 'Lost in Space',
        ]);
        expect(await read('sega')).toMatchObject({ opdb_id: null, platforms: '["vpx"]' });
    });

    it('holds a machine whose longer name would match another row', async () => {
        await row('exact', { name: 'Comet', normalized_name: 'comet', manufacturer: 'Williams', year: 1985 });
        await row('thin', { name: 'The Comet', normalized_name: 'comet' });
        expect(await run(entry({ name: 'Comet', manufacturer: { name: 'Maresa' }, year: 1999 })))
            .toMatchObject({ imported: 0, skipped: 1 });
        expect(await read('thin')).toMatchObject({ opdb_id: null, manufacturer: null });
    });

    it('fails, with the reason in the sync log, when the file is not what it was', async () => {
        payload = { machines: [] };
        await expect(OPDBImportService.importFromOPDB()).rejects.toThrow('format may have changed');
        const db = await getDatabase();
        expect((await db.get<{ status: string }>(`SELECT status FROM sync_logs WHERE source = 'opdb'`))?.status).toBe('error');
    });

    it('other importers still replace values and links', async () => {
        await row('a', { name: 'Plain', manufacturer: 'Bally', year: 1990, vps_id: 'v1', imported_from: 'vps', players: 2, rules_urls: '[{"url":"https://x/3"}]' });
        await GlobalGameService.upsert({ name: 'Plain', manufacturer: 'Bally', year: 1990, vps_id: 'v1', imported_from: 'vps', players: 4, rules_urls: [] });
        expect(await read('a')).toMatchObject({ players: 4, rules_urls: null });
    });
});
