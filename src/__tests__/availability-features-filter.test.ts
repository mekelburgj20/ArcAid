import { describe, it, expect, beforeEach } from 'vitest';
import { getDatabase } from '../database/database.js';
import { setupTestDb } from './helpers.js';
import { GlobalGameService } from '../services/GlobalGameService.js';
import { atgamesVariantsForFeatures, factsForFeatures, featureTokensFor } from '../utils/availabilityFacts.js';

async function seed(id: string, name: string, features: string[]): Promise<void> {
    const db = await getDatabase();
    await db.run(
        `INSERT INTO global_games (id, name, type, status, platforms, features, image_url)
         VALUES (?, ?, 'pinball', 'approved', '["vpx"]', ?, 'x.png')`,
        id, name, JSON.stringify(features),
    );
}

describe('availability facts', () => {
    it('derives facts from stored feature tokens', () => {
        expect(factsForFeatures(['vpxs_manual', 'has_backglass'])).toEqual(['vpxs']);
        expect(factsForFeatures(['atgames', 'atgames_4k', 'fx_vr', 'bam'])).toEqual(['atgames', 'vr', 'bam']);
        expect(factsForFeatures(['wizard_auto', 'fps_60'])).toEqual([]);
        expect(factsForFeatures(null)).toEqual([]);
        expect(atgamesVariantsForFeatures(['atgames_4k', 'atgames_hd'])).toEqual(['HD', '4K']);
    });
    it('maps a requested name to tokens, refusing junk', () => {
        expect(featureTokensFor('VPXS')).toEqual(['vpxs', 'vpxs_manual']);
        expect(featureTokensFor('atgames_4k')).toEqual(['atgames_4k']);
        expect(featureTokensFor('a%"b')).toEqual([]);
    });
});

describe('GlobalGameService.search features filter', () => {
    beforeEach(async () => {
        await setupTestDb();
        await seed('a', 'Alpha', ['vpxs', 'atgames']);
        await seed('b', 'Bravo', ['vpxs_manual']);
        await seed('c', 'Charlie', ['atgames', 'atgames_4k', 'vr']);
        await seed('d', 'Delta', []);
    });
    const names = async (features: string[]) =>
        (await GlobalGameService.search('', { status: 'approved', features })).data.map(g => g.name).sort();

    it('one fact matches any of its tokens', async () => {
        expect(await names(['vpxs'])).toEqual(['Alpha', 'Bravo']);
    });
    it('several facts AND together', async () => {
        expect(await names(['vpxs', 'atgames'])).toEqual(['Alpha']);
    });
    it('a raw variant token works, a junk name matches nothing', async () => {
        expect(await names(['atgames_4k'])).toEqual(['Charlie']);
        expect(await names(['nope%'])).toEqual([]);
    });
    it('combines with a name search', async () => {
        const r = await GlobalGameService.search('char', { status: 'approved', features: ['atgames'] });
        expect(r.data.map(g => g.name)).toEqual(['Charlie']);
    });
});
