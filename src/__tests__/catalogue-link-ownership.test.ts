import { describe, it, expect, beforeEach } from 'vitest';
import { setupTestDb } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { GlobalGameService } from '../services/GlobalGameService.js';

/**
 * Only the source that imported a row may replace its link lists (v2.301.3).
 * 478 production rows had no recorded source, and every nightly import that
 * landed on one with no links blanked its downloads, tutorials or rules until
 * VPS put them back the next night.
 */
const links = {
    table_download_urls: '[{"format":"vpx","url":"https://x/1"}]',
    tutorial_urls: '[{"url":"https://x/2"}]',
    rules_urls: '[{"url":"https://x/3"}]',
};

async function row(cols: Record<string, unknown>) {
    const db = await getDatabase();
    const all: Record<string, unknown> = {
        id: 'a', name: 'Future World', normalized_name: 'future world', manufacturer: 'Zaccaria', year: 1978,
        type: 'pinball', status: 'approved', platforms: '["vpx"]', vps_id: 'v1', ...links, ...cols,
    };
    const keys = Object.keys(all);
    await db.run(`INSERT INTO global_games (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`, ...keys.map(k => all[k]));
}

async function read() {
    const db = await getDatabase();
    return (await db.get<Record<string, any>>(`SELECT * FROM global_games WHERE id = 'a'`))!;
}

describe('catalogue link ownership', () => {
    beforeEach(async () => { await setupTestDb(); });

    it.each(['steam-pinball', 'wizard', 'atgames'])('%s keeps the links of a row with no recorded source', async (source) => {
        await row({ imported_from: null });
        await GlobalGameService.upsert({ name: 'Future World', manufacturer: 'Zaccaria', year: 1978, vps_id: 'v1', imported_from: source });
        expect(await read()).toMatchObject({ ...links, imported_from: null });
    });

    it('adds its own links to a row with no recorded source', async () => {
        await row({ imported_from: null });
        await GlobalGameService.upsert({
            name: 'Future World', manufacturer: 'Zaccaria', year: 1978, vps_id: 'v1', imported_from: 'wizard',
            tutorial_urls: [{ url: 'https://x/2' }, { url: 'https://x/4' }],
        });
        expect(JSON.parse((await read()).tutorial_urls)).toEqual([{ url: 'https://x/2', source: 'wizard' }, { url: 'https://x/4', source: 'wizard' }]);
    });

    it('a room creating a game never blanks the links of the row it lands on', async () => {
        await row({ imported_from: 'vps' });
        await GlobalGameService.upsert({ name: 'Future World', type: 'pinball', status: 'approved' });
        expect(await read()).toMatchObject(links);
    });

    it('the source that imported the row keeps a list it does not supply', async () => {
        await row({ imported_from: 'wizard' });
        await GlobalGameService.upsert({
            name: 'Future World', manufacturer: 'Zaccaria', year: 1978, vps_id: 'v1', imported_from: 'wizard',
            table_download_urls: [{ format: 'wizard', url: 'https://x/w' }],
        });
        expect(await read()).toMatchObject({
            table_download_urls: '[{"format":"wizard","url":"https://x/w"},{"format":"vpx","url":"https://x/1"}]',
            tutorial_urls: links.tutorial_urls, rules_urls: links.rules_urls,
        });
    });

    describe('a row the Wizard imported (C22)', () => {
        const game = { name: 'Future World', manufacturer: 'Zaccaria', year: 1978, vps_id: 'v1' };
        const wizard = (urls: string[]) => GlobalGameService.upsert({
            ...game, imported_from: 'wizard', maker_year_fill_only: true, platforms: ['vpx'], image_url: 'https://x/wizard.png',
            table_download_urls: urls.map(url => ({ format: 'wizard', url })),
        });
        const vps = () => GlobalGameService.upsert({
            ...game, imported_from: 'vps', platforms: ['vpx', 'fp'], image_url: 'https://x/vps.png',
            table_download_urls: [{ format: 'vpx', url: 'https://x/1' }, { format: 'fp', url: 'https://x/2' }], tutorial_urls: [], rules_urls: [],
        });
        const downloads = async () => JSON.parse((await read()).table_download_urls ?? '[]').map((d: { url: string }) => d.url);

        it('keeps the links VPS added, and a second night changes nothing', async () => {
            await row({ imported_from: 'wizard', table_download_urls: '[{"format":"wizard","url":"https://x/w"}]' });
            await vps();
            await wizard(['https://x/w']);
            expect(await downloads()).toEqual(['https://x/w', 'https://x/1', 'https://x/2']);
            const first = await read();
            await vps();
            expect(await downloads()).toEqual(['https://x/w', 'https://x/1', 'https://x/2']);
            await wizard(['https://x/w']);
            expect(await read()).toEqual(first);
        });

        it('drops its own link when the Wizard moves or drops it, and only that one', async () => {
            await row({ imported_from: 'wizard', table_download_urls: '[{"format":"wizard","url":"https://x/w"}]' });
            await vps();
            await wizard(['https://x/w-renamed']);
            expect(await downloads()).toEqual(['https://x/w-renamed', 'https://x/1', 'https://x/2']);
            await wizard([]);
            expect(await downloads()).toEqual(['https://x/1', 'https://x/2']);
        });

        it('leaves what a super admin set on the game alone', async () => {
            await row({ imported_from: 'wizard', table_download_urls: '[{"format":"wizard","url":"https://x/w"}]' });
            await GlobalGameService.update('a', { manufacturer: null, year: 1979, platforms: ['fp'], image_url: 'https://x/mine.png' }, { source: 'super_admin' });
            const before = await read();
            await vps();
            await wizard(['https://x/w']);
            const after = await read();
            for (const f of ['name', 'manufacturer', 'year', 'type', 'platforms', 'image_url']) expect(after[f], f).toEqual(before[f]);
            expect(after.platforms).toBe('["fp"]');
            expect(after.manufacturer).toBeNull();
            expect(await downloads()).toEqual(['https://x/w', 'https://x/1', 'https://x/2']);
        });
    });

    it('the source that imported the row still replaces and prunes them', async () => {
        await row({ imported_from: 'vps' });
        await GlobalGameService.upsert({
            name: 'Future World', manufacturer: 'Zaccaria', year: 1978, vps_id: 'v1', imported_from: 'vps',
            table_download_urls: [{ format: 'vpx', url: 'https://x/9' }], tutorial_urls: [], rules_urls: [],
        });
        expect(await read()).toMatchObject({ table_download_urls: '[{"format":"vpx","url":"https://x/9","source":"vps"}]', tutorial_urls: null, rules_urls: null });
    });
});
