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
        expect(JSON.parse((await read()).tutorial_urls)).toEqual([{ url: 'https://x/2' }, { url: 'https://x/4' }]);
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
            table_download_urls: '[{"format":"wizard","url":"https://x/w"}]',
            tutorial_urls: links.tutorial_urls, rules_urls: links.rules_urls,
        });
    });

    it('the source that imported the row still replaces and prunes them', async () => {
        await row({ imported_from: 'vps' });
        await GlobalGameService.upsert({
            name: 'Future World', manufacturer: 'Zaccaria', year: 1978, vps_id: 'v1', imported_from: 'vps',
            table_download_urls: [{ format: 'vpx', url: 'https://x/9' }], tutorial_urls: [], rules_urls: [],
        });
        expect(await read()).toMatchObject({ table_download_urls: '[{"format":"vpx","url":"https://x/9"}]', tutorial_urls: null, rules_urls: null });
    });
});
