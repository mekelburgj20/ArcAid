import { beforeEach, describe, expect, it } from 'vitest';
import type { Database } from 'sqlite';
import { getDatabase } from '../database/database.js';
import { splitZaccariaMixups, ZACCARIA_MIXUPS } from '../database/migrations/splitZaccariaMixups.js';
import { GlobalGameService } from '../services/GlobalGameService.js';
import { STEAM_PINBALL_PRODUCTS, SteamPinballImportService } from '../services/SteamPinballImportService.js';
import { setupTestDb } from './helpers.js';

/** C27 - Zaccaria Pinball tables filed on other makers' machines of the same name. */

let db: Database;
beforeEach(async () => { await setupTestDb(); db = await getDatabase(); });

async function game(id: string, name: string, set: Record<string, unknown> = {}) {
    const row = {
        id, name, normalized_name: name.toLowerCase(), type: 'pinball', status: 'approved', platforms: '["vpx","real"]',
        features: '[]', imported_from: 'vps', ...set,
    };
    await db.run(`INSERT INTO global_games (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`, ...Object.values(row));
}
const record = (source: string, key: string, id: string) =>
    db.run(`INSERT INTO catalogue_records (source, source_key, global_game_id, placed_by) VALUES (?, ?, ?, 'name')`, source, key, id);
const at = async (source: string, key: string) =>
    (await db.get(`SELECT global_game_id AS g FROM catalogue_records WHERE source = ? AND source_key = ?`, source, key))?.g;

describe('a store with one maker never lands on another maker\'s machine', () => {
    const atgames = (name: string, id: number) => GlobalGameService.upsert({
        name, type: 'pinball', platforms: ['atgames_native'], atgames_id: id, only_maker: 'Zaccaria', imported_from: 'atgames',
    });

    it('makes a game of its own beside it', async () => {
        await game('bally', 'Supersonic', { manufacturer: 'Bally', year: 1979, vps_id: 'V1', opdb_id: 'O1' });
        expect(await atgames('Supersonic', 50251)).toMatchObject({ action: 'inserted' });
    });

    it('still lands on Zaccaria\'s own machine, and on a row that names no maker', async () => {
        await game('bally', 'Supersonic', { manufacturer: 'Bally', year: 1979, vps_id: 'V1', opdb_id: 'O1' });
        await game('zac', 'Supersonic', { manufacturer: 'Zaccaria', year: 1977 });
        await game('blank', 'Moon Flight', { manufacturer: null });
        expect(await atgames('Supersonic', 50251)).toMatchObject({ action: 'updated', id: 'zac' });
        expect(await atgames('Moon Flight', 50001)).toMatchObject({ action: 'updated', id: 'blank' });
    });

    it('refuses by alias too', async () => {
        await game('bally', 'Super Sonic', { manufacturer: 'Bally', dedup_aliases: '["Supersonic"]' });
        expect(await atgames('Supersonic', 50251)).toMatchObject({ action: 'inserted' });
    });

    it('Steam\'s Zaccaria tables do the same, and never take another maker\'s "X Pinball" name', async () => {
        await game('bally', 'Supersonic', { manufacturer: 'Bally', year: 1979, vps_id: 'V1' });
        await game('zen', 'Strike Pinball', { manufacturer: 'Zen Studios' });
        const product = STEAM_PINBALL_PRODUCTS.find(p => p.appId === 444930)!;
        const upsert = (name: string) => (SteamPinballImportService as unknown as {
            upsertTable(n: string, p: typeof product, i?: string, u?: string): Promise<string>;
        }).upsertTable(name, product);
        expect(await upsert('Supersonic')).toBe('imported');
        expect(await upsert('Strike')).toBe('imported');
        expect(await db.all(`SELECT name FROM global_games WHERE manufacturer = 'Zaccaria' ORDER BY name`)).toEqual([{ name: 'Strike' }, { name: 'Supersonic' }]);
    });
});

describe('migration 279', () => {
    const only = (name: string) => ZACCARIA_MIXUPS.filter(m => m.name === name);
    const SUPERSONIC = 'b5b64889-59cb-4ced-8598-cacbae51ee11';

    async function supersonic(set: Record<string, unknown> = {}) {
        await game(SUPERSONIC, 'Supersonic', {
            manufacturer: 'Bally', year: 1979, vps_id: 'CptTUpen', opdb_id: 'G4xyV-MJK7V', atgames_id: 50251, studio: 'Magic Pixel',
            platforms: '["real","vpx","atgames_native","zaccaria"]', features: '["display_reels","display_alphanumeric","atgames","atgames_4k","vr"]',
            image_url: 'https://shared.akamai.steamstatic.com/a.jpg', external_url: 'https://store.steampowered.com/app/485142/',
            merged_from_sources: '["wizard","atgames","vps","steam-pinball"]', field_sources: '{"artwork":"steam-pinball"}', ...set,
        });
        await record('atgames', '50251', SUPERSONIC);
        await record('steam', '444930:supersonic', SUPERSONIC);
        await record('opdb', 'G4xyV-MJK7V', SUPERSONIC);
        await record('opdb', 'GRLXd-ME07p', SUPERSONIC);
        await record('vps', 'CptTUpen', SUPERSONIC);
    }
    const zaccaria = (name: string) => db.get(`SELECT * FROM global_games WHERE name = ? AND manufacturer = 'Zaccaria'`, name);

    it('gives each table its own row and the machine its own facts back, once', async () => {
        await supersonic();
        expect(await splitZaccariaMixups(db)).toEqual({ split: ['Supersonic'], movedGames: 0, failed: [] });

        const z = await zaccaria('Supersonic');
        expect(z).toMatchObject({
            year: 1977, opdb_id: 'G4xyV-MJK7V', atgames_id: 50251, studio: 'Magic Pixel', vps_id: null, provisional_since: null,
            platforms: '["real","atgames_native","zaccaria"]', image_url: 'https://shared.akamai.steamstatic.com/a.jpg',
            external_url: 'https://store.steampowered.com/app/485142/', ipdb_url: 'https://www.ipdb.org/machine.cgi?id=3419',
        });
        const b = await db.get('SELECT * FROM global_games WHERE id = ?', SUPERSONIC);
        expect(b).toMatchObject({
            manufacturer: 'Bally', vps_id: 'CptTUpen', opdb_id: 'GRLXd-ME07p', atgames_id: null, studio: null,
            platforms: '["real","vpx"]', features: '["display_alphanumeric","vr"]', merged_from_sources: '["wizard","vps"]',
        });
        expect(b.image_url).toContain('vps-db/img/');
        expect(b.external_url).toContain('game=CptTUpen');
        expect(await at('atgames', '50251')).toBe(z.id);
        expect(await at('steam', '444930:supersonic')).toBe(z.id);
        expect(await at('opdb', 'G4xyV-MJK7V')).toBe(z.id);
        expect(await at('opdb', 'GRLXd-ME07p')).toBe(SUPERSONIC);
        expect(await at('vps', 'CptTUpen')).toBe(SUPERSONIC);
        const log = await db.get(`SELECT target_id, details FROM audit_log WHERE action = 'catalogue.split_zaccaria_mixup'`);
        expect(log.target_id).toBe(z.id);
        expect(JSON.parse(log.details).from[0]).toMatchObject({ id: SUPERSONIC, opdb_id: 'G4xyV-MJK7V' });

        expect(await splitZaccariaMixups(db)).toEqual({ split: [], movedGames: 0, failed: [] });
    });

    it('moves only the scores and room games that are certainly the Zaccaria table\'s', async () => {
        await supersonic();
        const rules = (required: string[]) => JSON.stringify({ engines: { required, excluded: [] }, devices: { required: [], excluded: [] } });
        for (const [id, required] of [['at', ['atgames_native']], ['vpx', ['vpx']], ['both', ['vpx', 'atgames_native']], ['any', []]] as const) {
            await db.run(`INSERT INTO tournaments (id, name, type, mode, platform_rules) VALUES (?, ?, 'custom', 'pinball', ?)`, id, id, rules([...required]));
            await db.run(`INSERT INTO games (id, tournament_id, name, status, global_game_id) VALUES (?, ?, 'Supersonic', 'QUEUED', ?)`, `g-${id}`, id, SUPERSONIC);
        }
        for (const p of ['vpx', 'atgames_native']) await db.run(
            `INSERT INTO global_scores (id, global_game_id, player_id, score, origin_type, platform) VALUES (?, ?, 'p', 5, 'global', ?)`, `s-${p}`, SUPERSONIC, p,
        );
        expect(await splitZaccariaMixups(db)).toMatchObject({ movedGames: 1 });
        const z = await zaccaria('Supersonic');
        expect(await db.all(`SELECT id FROM games WHERE global_game_id = ?`, z.id)).toEqual([{ id: 'g-at' }]);
        expect(await db.all(`SELECT id FROM global_scores WHERE global_game_id = ?`, z.id)).toEqual([{ id: 's-atgames_native' }]);
    });

    it('uses the row OPDB already made, under the plain name', async () => {
        await game('c38cdbcf-b9a5-44c7-bb13-076e37c69330', 'Top Hand', {
            manufacturer: 'Gottlieb', year: 1973, vps_id: 'eGwKwPtQ', opdb_id: 'GRYbJ-MQo4P', atgames_id: 50259, dedup_aliases: '["Top Hand Table"]',
        });
        await game('opdb-row', 'Top Hand (Zaccaria, 1973)', { manufacturer: 'Zaccaria', year: 1973, opdb_id: 'Gd28q-M5R6K', platforms: '["real"]' });
        await splitZaccariaMixups(db, only('Top Hand'));
        expect(await zaccaria('Top Hand')).toMatchObject({
            id: 'opdb-row', atgames_id: 50259, dedup_aliases: '["Top Hand (Zaccaria, 1973)","Top Hand Table"]',
        });
        expect((await db.get(`SELECT dedup_aliases AS a FROM global_games WHERE manufacturer = 'Gottlieb'`)).a).toBe('[]');
    });

    it('one table from two rows; a row that is no longer that machine, and what a super admin set, stay', async () => {
        await game('4c5707f8-42ba-4fcc-8e86-2220c04800eb', 'Space Shuttle', { manufacturer: 'Williams', year: 1984, vps_id: 'b3ADIOaj', opdb_id: 'G4jyz-MDyYE', atgames_id: 50238 });
        await game('9bedd651-cc6f-4573-ad8e-73ac78c96414', 'Space Shuttle', { manufacturer: 'Taito do Brasil', year: 1985, vps_id: 'nsuhjPvo0f' });
        await record('steam', '444930:space shuttle', '9bedd651-cc6f-4573-ad8e-73ac78c96414');
        await supersonic({ field_sources: '{"platforms":"super_admin","artwork":"super_admin"}' });
        await game('8bf19b05-3c31-4dce-a5f4-47ecff33db3e', 'Nautilus', { vps_id: 'ANOTHER', atgames_id: 50220 });
        expect((await splitZaccariaMixups(db)).split).toEqual(['Space Shuttle', 'Supersonic']);
        const z = await db.all(`SELECT id FROM global_games WHERE name = 'Space Shuttle' AND manufacturer = 'Zaccaria'`);
        expect(z).toHaveLength(1);
        expect(await at('steam', '444930:space shuttle')).toBe(z[0].id);
        expect(await db.get(`SELECT platforms, image_url FROM global_games WHERE id = ?`, SUPERSONIC)).toEqual({
            platforms: '["real","vpx","atgames_native","zaccaria"]', image_url: 'https://shared.akamai.steamstatic.com/a.jpg',
        });
    });

    it('rolls one failure back whole and goes on', async () => {
        await supersonic();
        await game('taken', 'Supersonic', { manufacturer: 'Zaccaria', year: 1977 });
        await game('e241b0af-476e-4d73-830b-3ea5e2f8fb0d', 'Wizard', { manufacturer: 'Gottlieb', year: 1971, opdb_id: 'G5W6N-MLe6V-A9Y63', atgames_id: 50267 });
        const r = await splitZaccariaMixups(db);
        expect(r.split).toEqual(['Wizard']);
        expect(r.failed).toHaveLength(1);
        expect((await db.get('SELECT atgames_id AS a FROM global_games WHERE id = ?', SUPERSONIC)).a).toBe(50251);
    });
});
