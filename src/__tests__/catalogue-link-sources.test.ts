import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setupTestDb } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { GlobalGameService } from '../services/GlobalGameService.js';
import { WizardImportService } from '../services/WizardImportService.js';
import { distinctLinks } from '../utils/catalogueLinks.js';

/**
 * C25: each source keeps its own links on a catalogue game. A sync replaces
 * what that source listed before and nothing another source listed, whoever
 * imported the game and whichever sync ran first.
 */
const game = { name: 'Future World', manufacturer: 'Zaccaria', year: 1978, vps_id: 'v1' };
const watch = (id: string) => `https://www.youtube.com/watch?v=${id}`;

type Tutorial = { title?: string; youtubeId?: string; url?: string };
const wizardSays = (tutorials: Tutorial[], folder = 'https://x/w') => GlobalGameService.upsert({
    ...game, imported_from: 'wizard', maker_year_fill_only: true, platforms: ['vpx'],
    table_download_urls: [{ format: 'wizard', url: folder }], tutorial_urls: tutorials,
});
const vpsSays = (tutorials: Tutorial[], downloads = ['https://x/1', 'https://x/2']) => GlobalGameService.upsert({
    ...game, imported_from: 'vps', platforms: ['vpx'],
    table_download_urls: downloads.map(url => ({ format: 'vpx', url })), tutorial_urls: tutorials, rules_urls: [{ url: 'https://x/rules' }],
});

async function row(cols: Record<string, unknown>) {
    const db = await getDatabase();
    const all: Record<string, unknown> = {
        id: 'a', ...game, normalized_name: 'future world', type: 'pinball', status: 'approved', platforms: '["vpx"]', ...cols,
    };
    const keys = Object.keys(all);
    await db.run(`INSERT INTO global_games (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`, ...keys.map(k => all[k]));
}
async function read() {
    const db = await getDatabase();
    return (await db.get<Record<string, any>>(`SELECT * FROM global_games WHERE vps_id = 'v1'`))!;
}
const ids = async () => JSON.parse((await read()).tutorial_urls ?? '[]').map((t: Tutorial) => t.youtubeId ?? t.url).sort();
const downloads = async () => JSON.parse((await read()).table_download_urls ?? '[]').map((d: { url: string }) => d.url).sort();

// VPS names a video by its YouTube id alone; the Wizard writes the address too.
const V = { title: 'VPS video', youtubeId: 'vpsvideo001' };
const W = { title: 'Wizard video', youtubeId: 'wizvideo001', url: watch('wizvideo001') };
const W2 = { title: 'Wizard video 2', youtubeId: 'wizvideo002', url: watch('wizvideo002') };

describe('C25: each source keeps its own links', () => {
    beforeEach(async () => { await setupTestDb(); });

    describe.each([
        ['VPS then the Wizard', [() => vpsSays([V]), () => wizardSays([W])]],
        ['the Wizard then VPS', [() => wizardSays([W]), () => vpsSays([V])]],
    ] as const)('%s', (_name, night) => {
        it('keeps both, and a second night changes nothing', async () => {
            for (const sync of night) await sync();
            expect(await ids()).toEqual(['vpsvideo001', 'wizvideo001']);
            expect(await downloads()).toEqual(['https://x/1', 'https://x/2', 'https://x/w']);
            const first = await read();
            for (const sync of night) {
                await sync();
                expect(await ids()).toEqual(['vpsvideo001', 'wizvideo001']);
            }
            expect(await read()).toEqual(first);
        });

        it('prunes a tutorial the Wizard changed or dropped, and only that', async () => {
            for (const sync of night) await sync();
            await wizardSays([W2]);
            expect(await ids()).toEqual(['vpsvideo001', 'wizvideo002']);
            await wizardSays([]);
            expect(await ids()).toEqual(['vpsvideo001']);
            expect(await downloads()).toEqual(['https://x/1', 'https://x/2', 'https://x/w']);
        });

        it('prunes what VPS dropped, and only that', async () => {
            for (const sync of night) await sync();
            await vpsSays([], ['https://x/2']);
            expect(await ids()).toEqual(['wizvideo001']);
            expect(await downloads()).toEqual(['https://x/2', 'https://x/w']);
        });

        it('leaves what a super admin set on the game alone', async () => {
            for (const sync of night) await sync();
            const { id } = await read();
            await GlobalGameService.update(id, { manufacturer: null, year: 1979, platforms: ['fp'], image_url: 'https://x/mine.png' }, { source: 'super_admin' });
            const before = await read();
            for (const sync of night) await sync();
            expect(await read()).toEqual(before);
        });
    });

    it('a video both list stays while one of them still lists it, and shows once', async () => {
        const shared = { title: 'Same video', youtubeId: 'sharedvid01' };
        await wizardSays([{ ...shared, url: watch('sharedvid01') }]);
        await vpsSays([shared]);
        expect(distinctLinks(JSON.parse((await read()).tutorial_urls))).toHaveLength(1);
        await wizardSays([]);
        expect(await ids()).toEqual(['sharedvid01']);
        await wizardSays([{ ...shared, url: watch('sharedvid01') }]);
        await vpsSays([]);
        expect(await ids()).toEqual(['sharedvid01']);
    });

    it('entries stored without a source: kept on a Wizard game, named by the source that lists them', async () => {
        await row({
            imported_from: 'wizard',
            // Nightly copies of one VPS video that has no address, as production stored them.
            tutorial_urls: JSON.stringify([W, V, V, { title: 'Nobody lists it', youtubeId: 'oldvideo001' }]),
            table_download_urls: '[{"format":"wizard","url":"https://x/w"},{"format":"vpx","url":"https://x/1"}]',
        });
        await vpsSays([V], ['https://x/1']);
        await wizardSays([W]);
        expect(await ids()).toEqual(['oldvideo001', 'vpsvideo001', 'wizvideo001']);
        await vpsSays([], []);
        await wizardSays([]);
        expect(await ids()).toEqual(['oldvideo001']);
        expect(await downloads()).toEqual(['https://x/w']);
    });

    it('entries stored without a source on a VPS game are VPS\'s to replace, as before', async () => {
        await row({ imported_from: 'vps', tutorial_urls: JSON.stringify([{ title: 'Gone', youtubeId: 'oldvideo001' }]) });
        await wizardSays([W]);
        expect(await ids()).toEqual(['oldvideo001', 'wizvideo001']);
        await vpsSays([V]);
        expect(await ids()).toEqual(['vpsvideo001', 'wizvideo001']);
    });
});

describe('C25: a Wizard sync', () => {
    const entry = (over: Record<string, unknown> = {}) => ({
        name: 'Future World (Zaccaria 1978)', manufacturer: 'Zaccaria', year: 1978, fps: 60, vpsdbId: 'v1', ...over,
    });
    const other = { name: 'Other (Bally 1980)', manufacturer: 'Bally', year: 1980, fps: 60, vpsdbId: 'v2' };
    let manifest: unknown;
    const folder = (slug: string) => `https://github.com/LegendsUnchained/vpx-standalone-alp4k/tree/main/tables/${slug}`;

    beforeEach(async () => {
        await setupTestDb();
        vi.stubGlobal('fetch', async (url: string) => String(url) === WizardImportService.MANIFEST_URL
            ? { ok: true, status: 200, json: async () => manifest, text: async () => JSON.stringify(manifest) }
            : { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) });
    });
    afterEach(() => { vi.unstubAllGlobals(); });

    it.each(['vps', 'wizard'])('keeps every folder of one VPS game on a game %s imported', async (importer) => {
        await row({ imported_from: importer });
        manifest = { 'vpx-a': entry({ tutorialYouTubeID: 'wizvideo001' }), 'vpx-b': entry({ name: 'Future World Mod (Zaccaria 1978)' }) };
        await WizardImportService.importFromWizard();
        expect(await downloads()).toEqual([folder('vpx-a'), folder('vpx-b')]);
        expect(await ids()).toEqual(['wizvideo001']);
        // VPS runs alone on a night the Wizard has nothing new: its links stay.
        await vpsSays([V], []);
        expect(await downloads()).toEqual([folder('vpx-a'), folder('vpx-b')]);
        expect(await ids()).toEqual(['vpsvideo001', 'wizvideo001']);
    });

    it('takes its links off a VPS game it no longer lists, and leaves VPS\'s', async () => {
        await row({ imported_from: 'vps' });
        manifest = { 'vpx-a': entry({ tutorialYouTubeID: 'wizvideo001' }), 'vpx-o': other };
        await WizardImportService.importFromWizard();
        await vpsSays([V], ['https://x/1']);
        manifest = { 'vpx-o': other };
        await WizardImportService.importFromWizard();
        expect(await downloads()).toEqual(['https://x/1']);
        expect(await ids()).toEqual(['vpsvideo001']);
    });
});
