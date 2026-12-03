import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { setupTestDb } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { repairMissingWizardArt } from '../database/migrations/wizardArtRepair.js';
import { removeStalePngIfUnused } from '../services/WizardImportService.js';

/**
 * C24: the Wizard art pass deleted `wizard/<folder>.png` when it saved the
 * folder's WebP, though an old README-era entry for the same folder still
 * pointed at the PNG ("Nascar - JP's (Original 2015)" on RTX's live card).
 * The pass now keeps a PNG any row names; migration 241 repoints the broken
 * entries at the folder's WebP, else clears the dead path, never `image_url`.
 */

const REPO = 'https://raw.githubusercontent.com/LegendsUnchained/vpx-standalone-alp4k/main';

let root: string;
let wizardDir: string;

async function insert(name: string, local: string | null, imageUrl: string | null, externalUrl: string | null = null): Promise<string> {
    const db = await getDatabase();
    const id = crypto.randomUUID();
    await db.run(
        `INSERT INTO global_games (id, name, type, status, imported_from, local_image_path, image_url, external_url)
         VALUES (?, ?, 'pinball', 'approved', 'wizard', ?, ?, ?)`,
        id, name, local, imageUrl, externalUrl,
    );
    return id;
}

async function art(id: string) {
    const db = await getDatabase();
    return db.get<{ local_image_path: string | null; image_url: string | null }>(
        `SELECT local_image_path, image_url FROM global_games WHERE id = ?`, id,
    );
}

function touch(file: string) {
    fs.writeFileSync(path.join(wizardDir, file), 'x');
}

beforeEach(async () => {
    await setupTestDb();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'c24-'));
    wizardDir = path.join(root, 'data', 'catalogue-images', 'wizard');
    fs.mkdirSync(wizardDir, { recursive: true });
});

afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
});

describe('repairMissingWizardArt (migration 241)', () => {
    it('repoints an entry whose PNG is gone at the same folder\'s WebP and keeps its image_url', async () => {
        touch('vpx-jpsnascar.webp');
        const dead = `${REPO}/external/vpx-jpsnascar/launcher.png`;
        const id = await insert("Nascar - JP's (Original 2015)", 'data/catalogue-images/wizard/vpx-jpsnascar.png', dead);

        const r = await repairMissingWizardArt(await getDatabase(), root);

        expect(r).toMatchObject({ examined: 1, repointed: 1, cleared: 0, skippedNoImages: false });
        expect(await art(id)).toEqual({ local_image_path: 'data/catalogue-images/wizard/vpx-jpsnascar.webp', image_url: dead });
    });

    it('finds the WebP through the folder the row\'s links name when the file name differs', async () => {
        touch('vpx-xfileshanibal.webp');
        const picture = `${REPO}/images/vpx-xfileshanibal.png`;
        const id = await insert('X-Files (Sega 1997)', 'data/catalogue-images/wizard/X-Files__Sega_1997_.png', picture);

        await repairMissingWizardArt(await getDatabase(), root);

        expect((await art(id))?.local_image_path).toBe('data/catalogue-images/wizard/vpx-xfileshanibal.webp');
    });

    it('clears the saved path when no WebP exists, still never touching image_url', async () => {
        const dead = `${REPO}/external/vpx-gone/launcher.png`;
        const id = await insert('Gone Table', 'data/catalogue-images/wizard/vpx-gone.png', dead);

        const r = await repairMissingWizardArt(await getDatabase(), root);

        expect(r).toMatchObject({ examined: 1, repointed: 0, cleared: 1 });
        expect(await art(id)).toEqual({ local_image_path: null, image_url: dead });
    });

    it('leaves a picture that is on disk, and non-Wizard pictures, alone; a second run changes nothing', async () => {
        touch('vpx-fine.png');
        touch('vpx-jpsnascar.webp');
        const fine = await insert('Fine Table', 'data/catalogue-images/wizard/vpx-fine.png', null);
        const vps = await insert('VPS Table', 'data/catalogue-images/vps/missing.webp', null);
        await insert('Broken', 'data/catalogue-images/wizard/vpx-jpsnascar.png', null);

        await repairMissingWizardArt(await getDatabase(), root);
        const again = await repairMissingWizardArt(await getDatabase(), root);

        expect((await art(fine))?.local_image_path).toBe('data/catalogue-images/wizard/vpx-fine.png');
        expect((await art(vps))?.local_image_path).toBe('data/catalogue-images/vps/missing.webp');
        expect(again.examined).toBe(0);
    });

    it('does nothing on a machine with no Wizard pictures at all', async () => {
        fs.rmSync(wizardDir, { recursive: true, force: true });
        const id = await insert('Broken', 'data/catalogue-images/wizard/vpx-jpsnascar.png', null);

        const r = await repairMissingWizardArt(await getDatabase(), root);

        expect(r.skippedNoImages).toBe(true);
        expect((await art(id))?.local_image_path).toBe('data/catalogue-images/wizard/vpx-jpsnascar.png');
    });
});

describe('removeStalePngIfUnused (the art pass)', () => {
    it('keeps the old PNG while another entry still points at it', async () => {
        touch('vpx-jpsnascar.png');
        await insert("Nascar - JP's (Original 2015)", 'data/catalogue-images/wizard/vpx-jpsnascar.png', null);

        await removeStalePngIfUnused('vpx-jpsnascar', root);

        expect(fs.existsSync(path.join(wizardDir, 'vpx-jpsnascar.png'))).toBe(true);
    });

    it('removes the old PNG once no entry names it', async () => {
        touch('vpx-jpsnascar.png');
        await insert('JP\'s Nascar Race', 'data/catalogue-images/wizard/vpx-jpsnascar.webp', null);

        await removeStalePngIfUnused('vpx-jpsnascar', root);

        expect(fs.existsSync(path.join(wizardDir, 'vpx-jpsnascar.png'))).toBe(false);
    });
});
