import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import express from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';
import { createTestGame, createTestRoom, createTestTournament, setupTestDb } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { signToken } from '../api/auth.js';
import { CatalogueArtService } from '../services/CatalogueArtService.js';
import { CatalogueRecordService } from '../services/CatalogueRecordService.js';
import { GlobalGameService, type GlobalGameInput } from '../services/GlobalGameService.js';

/**
 * C20.2.2: a super admin edits a catalogue game. What they set survives every
 * import; what a type or platform change would break is refused or asked about
 * first; nothing a player sent moves.
 */

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
const MANUAL = ['data', 'catalogue-images', 'manual'];

let app: express.Express;
let root: string;
const superToken = () => signToken({ role: 'super_admin', discordId: 'super-1', gameRoomIds: [] });

const put = (id: string, body: object) => request(app).put(`/api/admin/catalogue/games/${id}`)
    .set('Authorization', `Bearer ${superToken()}`).send(body);
const putPicture = (id: string, bytes: Buffer, fields: Record<string, string> = {}) => {
    const r = request(app).put(`/api/admin/catalogue/games/${id}`).set('Authorization', `Bearer ${superToken()}`);
    for (const [k, v] of Object.entries(fields)) r.field(k, v);
    return r.attach('picture', bytes, { filename: 'x.png', contentType: 'image/png' });
};
const rowOf = async (id: string) => (await GlobalGameService.getById(id))!;
const platformsOf = async (id: string) => JSON.parse((await rowOf(id)).platforms || '[]') as string[];
const filesStored = () => fs.existsSync(path.join(root, ...MANUAL)) ? fs.readdirSync(path.join(root, ...MANUAL)) : [];

const VPS_ROW: GlobalGameInput = {
    name: 'Medieval Madness', type: 'pinball', manufacturer: 'Williams', year: 1997, platforms: ['vpx'],
    vps_id: 'mm-1', image_url: 'https://example.test/mm.png', imported_from: 'vps',
};

beforeAll(async () => { await import('../api/routes/admin.js'); }, 60_000);
beforeEach(async () => {
    await setupTestDb();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cat-edit-'));
    CatalogueArtService.setRootForTests(root);
    app = express();
    app.use(express.json());
    app.use('/api/admin', (await import('../api/routes/admin.js')).default);
});
afterEach(() => {
    CatalogueArtService.setRootForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
});

describe('an edit survives the next import', () => {
    it('keeps the maker, year, platforms and picture when the same source runs again', async () => {
        const { id } = await GlobalGameService.upsert(VPS_ROW);
        const res = await put(id, { manufacturer: 'Williams Electronics', year: 1998, platforms: ['fx'], remove_picture: true });
        expect(res.status).toBe(200);
        expect(res.body.changed).toEqual(['manufacturer', 'year', 'platforms', 'artwork']);

        for (let i = 0; i < 2; i++) {
            expect(await GlobalGameService.upsert({ ...VPS_ROW, description: `run ${i}`, features: ['vr'] })).toEqual({ id, action: 'updated' });
        }
        const row = await rowOf(id);
        expect(row).toMatchObject({ manufacturer: 'Williams Electronics', year: 1998, image_url: null, description: 'run 1' });
        expect(await platformsOf(id)).toEqual(['fx']);
        // What the edit did not touch still follows the source.
        expect(JSON.parse(row.features!)).toContain('vr');
        expect(JSON.parse(row.field_sources!)).toMatchObject({ manufacturer: 'super_admin', year: 'super_admin', platforms: 'super_admin', artwork: 'super_admin', description: 'vps' });
        expect((await (await getDatabase()).get('SELECT COUNT(*) AS n FROM global_games')).n).toBe(1);
    });

    it('a field nobody edited is still corrected by the source', async () => {
        const { id } = await GlobalGameService.upsert(VPS_ROW);
        await put(id, { year: 1998 });
        await GlobalGameService.upsert({ ...VPS_ROW, manufacturer: 'Williams (WMS)', image_url: 'https://example.test/new.png' });
        expect(await rowOf(id)).toMatchObject({ manufacturer: 'Williams (WMS)', year: 1998, image_url: 'https://example.test/new.png' });
    });

    it('a maker cleared by hand stays blank, through every path that fills one in', async () => {
        const { id } = await GlobalGameService.upsert(VPS_ROW);
        expect((await put(id, { manufacturer: null })).status).toBe(200);
        await GlobalGameService.upsert(VPS_ROW);
        await GlobalGameService.fillMissingManufacturer(id, 'Williams', 'opdb');
        expect((await rowOf(id)).manufacturer).toBeNull();
    });

    it('a picture taken off stays off, through every path that adds one', async () => {
        const { id } = await GlobalGameService.upsert(VPS_ROW);
        await put(id, { remove_picture: true });
        await GlobalGameService.fillMissingArt(id, 'https://example.test/o.png', 'opdb');
        await GlobalGameService.updateBySourceId('vps', 'mm-1', { local_image_path: 'data/catalogue-images/vps/mm.png' });
        expect(await CatalogueArtService.fillMissing(id, 'data/catalogue-images/manual/a.png')).toBe(false);
        expect(await rowOf(id)).toMatchObject({ image_url: null, local_image_path: null, wheel_image_path: null });
    });

    it('a renamed or retyped game is found again by its source id, not added twice', async () => {
        const { id } = await GlobalGameService.upsert({ name: 'Galaga', type: 'video_game', platforms: ['nes'], igdb_id: 99, imported_from: 'igdb' });
        expect((await put(id, { name: 'Galaga (NES)', type: 'arcade' })).status).toBe(200);
        expect(await GlobalGameService.upsert({ name: 'Galaga', type: 'video_game', platforms: ['nes'], igdb_id: 99, imported_from: 'igdb' }))
            .toEqual({ id, action: 'updated' });
        expect(await rowOf(id)).toMatchObject({ name: 'Galaga (NES)', type: 'arcade' });
    });

    it('a merge into an edited game does not bring back what the edit took away', async () => {
        const { id } = await GlobalGameService.upsert(VPS_ROW);
        await put(id, { platforms: ['fx'], remove_picture: true });
        const other = await GlobalGameService.upsert({ name: 'Castle Storm', type: 'pinball', platforms: ['atgames_native'], image_url: 'https://example.test/r.png', atgames_id: 5, imported_from: 'atgames' });
        await GlobalGameService.merge(id, other.id);
        expect(await platformsOf(id)).toEqual(['fx']);
        expect((await rowOf(id)).image_url).toBeNull();
    });

    it('an import that would fold an edited row into a duplicate keeps the edited one', async () => {
        const { id } = await GlobalGameService.upsert({ ...VPS_ROW, year: 1996 });
        await put(id, { platforms: ['fx'] });
        const db = await getDatabase();
        await db.run(`INSERT INTO global_games (id, name, normalized_name, type, manufacturer, year, vps_id, status, platforms)
                      VALUES ('dup', 'Medieval Madness', 'medieval madness', 'pinball', 'Williams', 1997, 'mm-1', 'approved', '["vpx"]')`);
        await db.run(`DELETE FROM catalogue_records WHERE global_game_id = 'dup'`).catch(() => undefined);
        await GlobalGameService.upsert(VPS_ROW);
        const left = await db.all('SELECT id, year FROM global_games');
        expect(left).toEqual([{ id, year: 1997 }]);
        expect(await platformsOf(id)).toEqual(['fx']);
    });

    it('gives a field back to the imports when asked', async () => {
        const { id } = await GlobalGameService.upsert(VPS_ROW);
        await put(id, { manufacturer: 'WMS', year: 1998 });
        const res = await put(id, { release: ['manufacturer', 'platforms'] });
        // Platforms were never edited, so there is nothing to give back there.
        expect(res.body).toMatchObject({ success: true, changed: [], released: ['manufacturer'] });
        await GlobalGameService.upsert(VPS_ROW);
        expect(await rowOf(id)).toMatchObject({ manufacturer: 'Williams', year: 1998 });
    });

    it('a game a room typed in is not protected: the source still fills it in', async () => {
        const { id } = await GlobalGameService.upsert({ name: 'Titan', type: 'pinball', manufacturer: 'Gotlieb', year: 1982, vps_id: 't', imported_from: 'manual' });
        await GlobalGameService.upsert({ name: 'Titan', type: 'pinball', manufacturer: 'Gottlieb', year: 1982, vps_id: 't', imported_from: 'vps' });
        expect((await rowOf(id)).manufacturer).toBe('Gottlieb');
    });
});

describe('what the route takes', () => {
    it('writes and logs only what changed', async () => {
        const { id } = await GlobalGameService.upsert(VPS_ROW);
        const same = await put(id, { name: 'Medieval Madness', manufacturer: 'Williams', year: 1997, type: 'pinball', platforms: ['vpx'] });
        expect(same.body).toEqual({ success: true, changed: [], released: [] });
        await put(id, { name: 'Medieval Madness', year: '1998' });
        const db = await getDatabase();
        const logs = await db.all(`SELECT actor, action, target_id, details FROM audit_log WHERE action = 'catalogue.edit'`);
        expect(logs).toHaveLength(1);
        expect(logs[0]).toMatchObject({ actor: 'super-1', target_id: id });
        expect(JSON.parse(logs[0].details).changes).toEqual([{ field: 'year', from: 1997, to: 1998 }]);
        expect(JSON.parse((await rowOf(id)).field_sources!).manufacturer).toBe('vps');
    });

    it.each([
        [{ year: 1492 }, 'The year must be 1900 or later'],
        [{ year: 'soon' }, 'The year must be a number'],
        [{ type: 'board_game' }, 'Pick Pinball, Arcade or Video game'],
        [{ name: '  ' }, 'A game needs a name'],
        [{ platforms: ['commodore 99'] }, /does not know the platform "commodore 99"/],
        [{ platforms: [] }, /Pick at least one platform/],
        [{ release: ['name'] }, /Imports can be given/],
        [{ vps_id: 'other' }, /./],
    ])('refuses %j with 400 and writes nothing', async (body, message) => {
        const { id } = await GlobalGameService.upsert(VPS_ROW);
        const before = await rowOf(id);
        const res = await put(id, body);
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(message instanceof RegExp ? message : new RegExp(message));
        expect(await rowOf(id)).toEqual(before);
    });

    it('is for super admins only', async () => {
        const { id } = await GlobalGameService.upsert(VPS_ROW);
        const room = signToken({ role: 'room_admin', discordId: 'r', gameRoomIds: ['x'] });
        expect((await request(app).put(`/api/admin/catalogue/games/${id}`).set('Authorization', `Bearer ${room}`).send({ year: 1990 })).status).toBe(403);
        expect((await request(app).put(`/api/admin/catalogue/games/${id}`).send({ year: 1990 })).status).toBe(401);
    });

    it('names the other game when the edit would make a second copy of it', async () => {
        await GlobalGameService.upsert({ name: 'Galaga', type: 'arcade', manufacturer: 'Namco', year: 1981, platforms: ['arcade'], imported_from: 'arcade' });
        const { id } = await GlobalGameService.upsert({ name: 'Galaga', type: 'video_game', manufacturer: 'Namco', year: 1981, platforms: ['nes'], igdb_id: 4, imported_from: 'igdb' });
        const res = await put(id, { type: 'arcade' });
        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({ code: 'TAKEN', other: { name: 'Galaga', type: 'arcade' } });
        expect(res.body.error).toBe('"Galaga" (Arcade, Namco 1981) is already in the catalogue with this name, type, maker and year. If they are the same game, use Merge instead.');
        expect((await rowOf(id)).type).toBe('video_game');
    });

    it('the game page says what was edited and which other games have the name', async () => {
        await GlobalGameService.upsert({ name: 'Galaga Pinball', type: 'pinball', platforms: ['vpx'], imported_from: 'manual' });
        const { id } = await GlobalGameService.upsert({ name: 'Galaga', type: 'arcade', manufacturer: 'Namco', year: 1981, platforms: ['arcade'], imported_from: 'arcade' });
        await put(id, { year: 1982 });
        const get = (url: string) => request(app).get(`/api/admin${url}`).set('Authorization', `Bearer ${superToken()}`);
        const res = await get(`/catalogue/games/${id}`);
        expect(res.body.edited_fields).toEqual(['year']);
        expect(res.body.same_name).toMatchObject([{ name: 'Galaga Pinball', type: 'pinball' }]);
        expect((await get(`/catalogue/same-name?name=galaga&type=pinball`)).body.games.map((g: { type: string }) => g.type)).toEqual(['arcade']);
        expect((await get(`/catalogue/same-name?name=Galaga&type=arcade&except=${id}`)).body.games).toHaveLength(1);
        expect((await get(`/catalogue/same-name?name=%20`)).body.games).toEqual([]);
    });
});

describe('a change of type', () => {
    it('is refused for a VPS game and for a game only video lists hold', async () => {
        const vps = await GlobalGameService.upsert(VPS_ROW);
        const r1 = await put(vps.id, { type: 'arcade', confirmed: true });
        expect(r1.status).toBe(409);
        expect(r1.body).toMatchObject({ code: 'TYPE_FIXED' });
        expect(r1.body.error).toContain('is on VPS, which lists only pinball tables');

        const igdb = await GlobalGameService.upsert({ name: 'Asteroids', type: 'arcade', platforms: ['arcade'], igdb_id: 7, imported_from: 'igdb' });
        const r2 = await put(igdb.id, { type: 'pinball', confirmed: true });
        expect(r2.body).toMatchObject({ code: 'TYPE_FIXED' });
        expect(r2.body.error).toContain('comes from IGDB');
        expect((await rowOf(igdb.id)).type).toBe('arcade');
    });

    it('a source a merge left only as a record counts too', async () => {
        const { id } = await GlobalGameService.upsert({ name: 'Asteroids', type: 'arcade', platforms: ['arcade'], imported_from: 'manual' });
        await CatalogueRecordService.place(await getDatabase(), { source: 'mame', key: 'asteroid' }, id, 'id');
        expect((await put(id, { type: 'pinball', confirmed: true })).body.error).toContain('the arcade list (MAME)');
    });

    it('arcade and video game change freely, and nothing is asked in a video game tournament', async () => {
        const room = await createTestRoom();
        const t = await createTestTournament(room, { name: 'Arcade Night', mode: 'videogame' });
        const { id } = await GlobalGameService.upsert({ name: 'Galaga', type: 'video_game', platforms: ['nes'], igdb_id: 9, imported_from: 'igdb' });
        await (await getDatabase()).run('UPDATE games SET global_game_id = ? WHERE id = ?', id, await createTestGame(t, { name: 'Galaga' }));
        expect((await put(id, { type: 'arcade' })).status).toBe(200);
    });

    it('asks first when the game would leave a tournament it is in, and leaves the game and scores where they are', async () => {
        const room = await createTestRoom('rtx', 'RTX Pinball');
        const t = await createTestTournament(room, { name: 'Daily Grind', mode: 'pinball' });
        const { id } = await GlobalGameService.upsert({ name: 'Pong', type: 'pinball', platforms: ['vpx'], imported_from: 'manual' });
        const g = await createTestGame(t, { name: 'Pong' });
        const db = await getDatabase();
        await db.run('UPDATE games SET global_game_id = ? WHERE id = ?', id, g);
        await addScore(id, g, 'vpx');

        const asked = await put(id, { type: 'arcade' });
        expect(asked.status).toBe(409);
        expect(asked.body.code).toBe('CONFIRM');
        expect(asked.body.warnings).toEqual([
            'It is in "Daily Grind" (RTX Pinball) now and would no longer fit the rules there. It stays until that game ends, but nobody can pick it there again.',
            '1 score was sent while it was a pinball table. It stays on this game, on the platform it was played on.',
            'It would be an arcade game that is only on Visual Pinball X. Check its platforms too.',
        ]);
        expect((await rowOf(id)).type).toBe('pinball');

        const scores = await db.all('SELECT * FROM score_history');
        const games = await db.all('SELECT * FROM games');
        expect((await put(id, { type: 'arcade', confirmed: true })).status).toBe(200);
        expect((await rowOf(id)).type).toBe('arcade');
        expect(await db.all('SELECT * FROM score_history')).toEqual(scores);
        expect(await db.all('SELECT * FROM games')).toEqual(games);
    });
});

async function addScore(gameId: string, cardId: string, engine: string) {
    const db = await getDatabase();
    await db.run(
        `INSERT INTO score_history (game_name, game_id, global_game_id, iscored_username, score, source, engine, created_at)
         VALUES ('x', ?, ?, 'Sam', 100, 'tournament', ?, datetime('now'))`, cardId, gameId, engine);
}

describe('a change of platforms', () => {
    async function liveTable(rules: object | null = null) {
        const room = await createTestRoom('rtx', 'RTX Pinball');
        const t = await createTestTournament(room, { name: 'Daily Grind' });
        const db = await getDatabase();
        await db.run('UPDATE tournaments SET platform_rules = ? WHERE id = ?', rules ? JSON.stringify(rules) : null, t);
        const { id } = await GlobalGameService.upsert({ ...VPS_ROW, platforms: ['vpx', 'fx'] });
        const g = await createTestGame(t, { name: 'Medieval Madness' });
        await db.run('UPDATE games SET global_game_id = ? WHERE id = ?', id, g);
        return { id, g, db, room };
    }

    it('adding one asks nothing', async () => {
        const { id } = await liveTable();
        expect((await put(id, { platforms: ['vpx', 'fx', 'real'] })).status).toBe(200);
        expect(await platformsOf(id)).toEqual(['vpx', 'fx', 'real']);
    });

    it('taking one away that a live tournament and scores use asks first', async () => {
        const { id, g, db } = await liveTable();
        await addScore(id, g, 'fx');
        await addScore(id, g, 'fx');
        await addScore(id, g, 'vpx');
        const asked = await put(id, { platforms: ['vpx'] });
        expect(asked.body.warnings).toEqual([
            'Players in "Daily Grind" (RTX Pinball) could no longer send a score on Pinball FX.',
            '2 scores were played on Pinball FX. They stay as they are; a new one there is refused.',
        ]);
        expect((await put(id, { platforms: ['vpx'], confirmed: true })).status).toBe(200);
        expect((await db.get(`SELECT COUNT(*) AS n FROM score_history WHERE engine = 'fx'`)).n).toBe(2);
    });

    it('a tournament that needs the platform says the game no longer fits', async () => {
        const { id } = await liveTable({ engines: { required: ['fx'], excluded: [] }, devices: { required: [], excluded: [] } });
        const asked = await put(id, { platforms: ['vpx'] });
        expect(asked.body.warnings[0]).toContain('would no longer fit the rules there');
    });

    it('a platform the room added itself still takes scores, so nothing is asked', async () => {
        const { id, db, room } = await liveTable();
        await db.run(`INSERT INTO room_game_tags (game_room_id, global_game_id, tag) VALUES (?, ?, 'fx')`, room, id);
        expect((await put(id, { platforms: ['vpx'] })).status).toBe(200);
    });
});

describe('the picture', () => {
    it('is stored under a made-up name, shown over the import, and kept through one', async () => {
        const { id } = await GlobalGameService.upsert(VPS_ROW);
        expect((await putPicture(id, PNG, { year: '1998' })).body.changed).toEqual(['year', 'artwork']);
        const stored = (await rowOf(id)).local_image_path!;
        expect(stored).toMatch(/^data\/catalogue-images\/manual\/[0-9a-f-]{36}\.png$/);
        await GlobalGameService.upsert({ ...VPS_ROW, local_image_path: 'data/catalogue-images/vps/mm.png' });
        expect((await rowOf(id)).local_image_path).toBe(stored);
    });

    it('replacing or removing one deletes the stored file it replaces', async () => {
        const { id } = await GlobalGameService.upsert(VPS_ROW);
        await putPicture(id, PNG);
        const [first] = filesStored();
        await putPicture(id, PNG);
        expect(filesStored()).toHaveLength(1);
        expect(filesStored()).not.toContain(first);
        expect((await put(id, { remove_picture: true })).status).toBe(200);
        expect(filesStored()).toEqual([]);
        expect(await rowOf(id)).toMatchObject({ image_url: null, local_image_path: null, wheel_image_path: null });
    });

    it('keeps a file another game still shows, and never touches one an importer stored', async () => {
        const { id } = await GlobalGameService.upsert(VPS_ROW);
        await putPicture(id, PNG);
        const shared = (await rowOf(id)).local_image_path!;
        const other = await GlobalGameService.upsert({ name: 'Other', type: 'pinball', platforms: ['vpx'], local_image_path: shared, imported_from: 'manual' });
        await put(id, { remove_picture: true });
        expect(filesStored()).toHaveLength(1);

        const vpsFile = path.join(root, 'data', 'catalogue-images', 'vps');
        fs.mkdirSync(vpsFile, { recursive: true });
        fs.writeFileSync(path.join(vpsFile, 'o.png'), PNG);
        await (await getDatabase()).run(`UPDATE global_games SET local_image_path = 'data/catalogue-images/vps/o.png' WHERE id = ?`, other.id);
        await put(other.id, { remove_picture: true });
        expect(fs.existsSync(path.join(vpsFile, 'o.png'))).toBe(true);
    });

    it('a file that is no picture, or an edit that is refused, leaves nothing behind', async () => {
        const { id } = await GlobalGameService.upsert(VPS_ROW);
        const res = await putPicture(id, Buffer.from('<svg onload=1>'.padEnd(64)));
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('NOT_AN_IMAGE');
        expect((await putPicture(id, PNG, { type: 'arcade' })).body.code).toBe('TYPE_FIXED');
        expect(filesStored()).toEqual([]);
        expect((await rowOf(id)).local_image_path).toBeNull();
    });
});
