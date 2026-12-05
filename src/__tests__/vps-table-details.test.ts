import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import request from 'supertest';
import { setupTestDb } from './helpers.js';
import { getDatabase } from '../database/database.js';
import integrityRouter from '../api/routes/integrity.js';
import { VpsImportService } from '../services/VpsImportService.js';
import { VpsTableImageService } from '../services/VpsTableImageService.js';

/**
 * A51.1: each VPS table's picture, note and download links are stored, and
 * the picture is copied from VPS the first time someone opens it.
 */

const app = express();
app.use(express.json());
app.use('/api', integrityRouter);

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
let tmp: string;

async function seedGame(): Promise<string> {
    const db = await getDatabase();
    await db.run(
        `INSERT INTO global_games (id, name, normalized_name, type, manufacturer, year, platforms, features, status, imported_from, vps_id)
         VALUES ('g-btilc', 'Big Trouble in Little China', 'big trouble in little china', 'pinball', 'Original', 2022, '["vpx"]', '[]', 'approved', 'vps', 'fMnJZ27R')`,
    );
    return 'g-btilc';
}

const vps = (img: string | undefined) => ({
    id: 'fMnJZ27R', name: 'Big Trouble in Little China', updatedAt: 1760000000000,
    tableFiles: [
        {
            id: 't-balutito', tableFormat: 'VPX', authors: ['Balutito', 'Sixtoe'], version: '1.8', features: ['VR'],
            updatedAt: 1764000000000, imgUrl: img, comment: '  Needs the PuP pack for the full show.  ',
            urls: [{ url: 'https://vpuniverse.com/files/file/123' }, { url: 'https://dead.example/x', broken: true }, { url: 'javascript:alert(1)' }],
        },
        { id: 't-merlin', tableFormat: 'VPX', authors: ['MerlinRTP'], version: '1.0.7' },
    ],
});

function pngResponse(): Response {
    return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png', 'content-length': String(PNG.length) } });
}

describe('VPS table details', () => {
    beforeEach(async () => {
        await setupTestDb();
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-tables-'));
        VpsTableImageService.setBaseDirForTests(tmp);
    });
    afterEach(() => {
        VpsTableImageService.setBaseDirForTests(null);
        vi.unstubAllGlobals();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('the tables route lists the picture, note, download links and the file\'s own date', async () => {
        const gameId = await seedGame();
        await VpsImportService.syncTableFiles(gameId, vps('https://virtualpinballspreadsheet.github.io/img/a.webp') as any);
        const res = await request(app).get(`/api/global/games/${gameId}/tables`);
        expect(res.status).toBe(200);
        const t = res.body.tables.find((x: { vpsTableId: string }) => x.vpsTableId === 't-balutito');
        expect(t).toMatchObject({
            imageUrl: '/api/global/tables/t-balutito/image',
            note: 'Needs the PuP pack for the full show.',
            downloadUrls: ['https://vpuniverse.com/files/file/123'],
            downloadHost: 'vpuniverse.com',
            updatedAt: new Date(1764000000000).toISOString(),
        });
        const bare = res.body.tables.find((x: { vpsTableId: string }) => x.vpsTableId === 't-merlin');
        expect(bare).toMatchObject({ imageUrl: null, note: null, downloadUrls: [], downloadHost: null,
            updatedAt: new Date(1760000000000).toISOString() });
    });

    it('a picture is fetched once, on first view, then served from disk; a table with none is 404', async () => {
        const gameId = await seedGame();
        await VpsImportService.syncTableFiles(gameId, vps('https://virtualpinballspreadsheet.github.io/img/a.webp') as any);
        const fetchMock = vi.fn(async () => pngResponse());
        vi.stubGlobal('fetch', fetchMock);

        const [a, b] = await Promise.all([
            request(app).get('/api/global/tables/t-balutito/image'),
            request(app).get('/api/global/tables/t-balutito/image'),
        ]);
        expect(a.status).toBe(200);
        expect(b.status).toBe(200);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fs.existsSync(path.join(tmp, 'data', 'catalogue-images', 'vps', 'tables', 't-balutito.png'))).toBe(true);

        expect((await request(app).get('/api/global/tables/t-balutito/image')).status).toBe(200);
        expect(fetchMock).toHaveBeenCalledTimes(1);

        expect((await request(app).get('/api/global/tables/t-merlin/image')).status).toBe(404);
        expect((await request(app).get('/api/global/tables/nope/image')).status).toBe(404);
    });

    it('refuses what is not an image, and a new picture drops the old copy', async () => {
        const gameId = await seedGame();
        await VpsImportService.syncTableFiles(gameId, vps('https://virtualpinballspreadsheet.github.io/img/a.webp') as any);
        vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } })));
        expect((await request(app).get('/api/global/tables/t-balutito/image')).status).toBe(404);

        vi.stubGlobal('fetch', vi.fn(async () => pngResponse()));
        expect((await request(app).get('/api/global/tables/t-balutito/image')).status).toBe(200);
        const db = await getDatabase();
        const before = await db.get<{ local_image_path: string | null }>(`SELECT local_image_path FROM global_game_tables WHERE vps_table_id = 't-balutito'`);
        expect(before?.local_image_path).toBe('data/catalogue-images/vps/tables/t-balutito.png');

        await VpsImportService.syncTableFiles(gameId, vps('https://virtualpinballspreadsheet.github.io/img/b.webp') as any);
        const after = await db.get<{ local_image_path: string | null; image_url: string }>(`SELECT local_image_path, image_url FROM global_game_tables WHERE vps_table_id = 't-balutito'`);
        expect(after).toEqual({ local_image_path: null, image_url: 'https://virtualpinballspreadsheet.github.io/img/b.webp' });

        // Re-sync with the same picture keeps the copy.
        expect((await request(app).get('/api/global/tables/t-balutito/image')).status).toBe(200);
        await VpsImportService.syncTableFiles(gameId, vps('https://virtualpinballspreadsheet.github.io/img/b.webp') as any);
        const kept = await db.get<{ local_image_path: string | null }>(`SELECT local_image_path FROM global_game_tables WHERE vps_table_id = 't-balutito'`);
        expect(kept?.local_image_path).toBe('data/catalogue-images/vps/tables/t-balutito.png');
    });

    it('says whether VPS lists a ROM for the game (A51.4)', async () => {
        const gameId = await seedGame();
        expect((await request(app).get(`/api/global/games/${gameId}/tables`)).body.hasRom).toBe(false);
        const db = await getDatabase();
        await db.run(`INSERT INTO global_game_roms (global_game_id, rom) VALUES (?, 'btilc_10')`, gameId);
        expect((await request(app).get(`/api/global/games/${gameId}/tables`)).body.hasRom).toBe(true);
    });

    it('only an https picture from VPS is stored', async () => {
        const gameId = await seedGame();
        await VpsImportService.syncTableFiles(gameId, vps('http://plain.example/a.png') as any);
        const res = await request(app).get(`/api/global/games/${gameId}/tables`);
        expect(res.body.tables.find((x: { vpsTableId: string }) => x.vpsTableId === 't-balutito').imageUrl).toBeNull();
    });
});
