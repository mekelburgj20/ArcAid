import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';
import { setupTestDb, createTestRoom, createTestTournament } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { drainBackgroundTasks } from '../utils/backgroundTasks.js';
import { activityAdminLog } from '../api/activityAdminMiddleware.js';
import { signToken } from '../api/auth.js';
import { pinGameToScoreboard } from '../engine/gameCreation.js';
import { AddGameService, HAND_ADDED_PER_DAY, makersAgree, type SearchGroup } from '../services/AddGameService.js';
import { ArcadeListService } from '../services/ArcadeListService.js';
import { BanService } from '../services/BanService.js';
import { CatalogueArtService } from '../services/CatalogueArtService.js';
import { CatalogueReviewService } from '../services/CatalogueReviewService.js';
import { BLOCKED_TERMS } from '../utils/blocklistTerms.js';
import { RAMasterListService } from '../services/RAMasterListService.js';

/**
 * C20.2.1: one search over four places, a pick that is usable at once and is
 * one game whichever room picks it, and a game typed in by hand.
 *
 * Every outside service is a stubbed `fetch` answering in the shape IGDB and
 * RetroAchievements document. Nothing here talks to either.
 */

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);

const THPS2 = {
    id: 912, name: "Tony Hawk's Pro Skater 2", slug: 'tony-hawks-pro-skater-2', game_type: 0,
    platforms: [7], first_release_date: 969408000, cover: { image_id: 'co1abc' },
    involved_companies: [{ developer: true, publisher: false, company: { name: 'Neversoft' } }, { developer: false, publisher: true, company: { name: 'Activision' } }],
};

// The limiters count per address, and every test here is one address.
vi.mock('../api/rateLimit.js', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    const pass = (_req: unknown, _res: unknown, next: () => void) => next();
    return Object.fromEntries(Object.entries(actual).map(([k, v]) => [k, k.endsWith('Limiter') ? pass : v]));
});

let app: express.Express;
let roomId: string;
let artRoot: string;
let igdb: { status: number; games: unknown[]; queries: string[] };
const savedEnv = { ...process.env };

const adminOf = (id: string, discordId = 'admin-1') => signToken({ role: 'room_admin', discordId, username: 'Admin', gameRoomIds: [id] });

function stubFetch() {
    igdb = { status: 200, games: [THPS2], queries: [] };
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
        const answer = (status: number, body: unknown) => ({
            ok: status < 400, status, headers: { get: () => null },
            json: async () => body, text: async () => JSON.stringify(body),
            arrayBuffer: async () => new Uint8Array(PNG).buffer,
        } as unknown as Response);
        const u = String(url);
        if (u.includes('id.twitch.tv')) return answer(200, { access_token: 't', expires_in: 86400 });
        if (u.includes('images.igdb.com') || u.includes('media.retroachievements.org')) return answer(200, null);
        if (u.endsWith('/v4/games')) {
            const query = String(init?.body ?? '');
            igdb.queries.push(query);
            const id = query.match(/where id = (\d+)/)?.[1];
            return answer(igdb.status, id ? igdb.games.filter(g => (g as { id: number }).id === Number(id)) : igdb.games);
        }
        if (u.includes('API_GetGameExtended')) {
            return answer(200, {
                ID: 11332, Title: 'Galaga', ConsoleID: 27, ConsoleName: 'Arcade', Publisher: 'Namco', Developer: 'Namco',
                Released: '1981-07-23', ImageIcon: '/Images/1.png', ImageBoxArt: '/Images/2.png',
            });
        }
        if (u.includes('API_GetGameLeaderboards')) return answer(200, { Total: 0, Results: [] });
        throw new Error(`Unexpected fetch in test: ${u}`);
    }));
}

async function raRow(id: number, title: string, consoleId: number, consoleName: string) {
    const db = await getDatabase();
    const { normalizeGameName } = await import('../utils/catalogueUtils.js');
    await db.run(
        `INSERT INTO ra_games (ra_game_id, console_id, console_name, title, normalized_title, image_icon, num_achievements, num_leaderboards, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, 10, 2, ?)`,
        id, consoleId, consoleName, title, normalizeGameName(title), `/Images/${id}.png`, new Date().toISOString(),
    );
}

async function catalogueRow(id: string, name: string, type: string, over: Record<string, unknown> = {}) {
    const db = await getDatabase();
    const { normalizeGameName } = await import('../utils/catalogueUtils.js');
    const row: Record<string, unknown> = {
        id, name, type, normalized_name: normalizeGameName(name), platforms: '[]', features: '[]', status: 'approved', imported_from: 'vps', ...over,
    };
    const keys = Object.keys(row);
    await db.run(`INSERT INTO global_games (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`, ...Object.values(row));
}

const games = async (where = '1 = 1') => (await getDatabase()).all<Array<Record<string, any>>>(`SELECT * FROM global_games WHERE ${where} ORDER BY name, type`);
const search = async (q: string, source = '', room = roomId) => {
    const res = await request(app).get(`/api/rooms/${room}/game_library/add/search`).query({ q, ...(source ? { source } : {}) })
        .set('Authorization', `Bearer ${adminOf(room)}`);
    return { status: res.status, body: res.body, groups: Object.fromEntries((res.body.groups ?? []).map((g: SearchGroup) => [g.source, g])) as Record<string, SearchGroup> };
};
const post = (what: string, body: object, room = roomId, token = adminOf(room)) =>
    request(app).post(`/api/rooms/${room}/game_library/${what}`).set('Authorization', `Bearer ${token}`).send(body);
const byHand = (over: object = {}, room = roomId, token?: string) =>
    post('add/by-hand', { name: 'Office Cabinet Classic', type: 'arcade', platforms: ['arcade'], ...over }, room, token);

beforeEach(async () => {
    await setupTestDb();
    process.env.TWITCH_CLIENT_ID = 'id';
    process.env.TWITCH_CLIENT_SECRET = 'secret';
    process.env.RA_API_KEY = 'ra-key';
    stubFetch();
    artRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'arcaid-art-'));
    CatalogueArtService.setRootForTests(artRoot);
    app = express();
    app.use(express.json());
    const { default: roomsRouter } = await import('../api/routes/rooms.js');
    app.use('/api/rooms/:roomId', activityAdminLog);
    app.use('/api/rooms', roomsRouter);
    roomId = await createTestRoom('add-game', 'Add Game');
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    CatalogueArtService.setRootForTests(null);
    fs.rmSync(artRoot, { recursive: true, force: true });
    for (const k of ['TWITCH_CLIENT_ID', 'TWITCH_CLIENT_SECRET', 'RA_API_KEY']) {
        if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
    }
});

describe('the search', () => {
    it('answers in four groups, and games that share a name stay apart by type', async () => {
        await catalogueRow('pin', 'Galaga', 'pinball', { manufacturer: 'Zen Studios', year: 2020 });
        await catalogueRow('arc', 'Galaga', 'arcade', { manufacturer: 'Namco', year: 1981 });
        await raRow(11332, 'Galaga', 27, 'Arcade');
        const { status, groups } = await search('galaga');
        expect(status).toBe(200);
        expect(Object.keys(groups)).toEqual(['catalogue', 'arcade', 'ra', 'igdb']);
        expect(groups.catalogue!.games.map(g => [g.name, g.type, g.manufacturer, g.year]).sort()).toEqual([
            ['Galaga', 'arcade', 'Namco', 1981], ['Galaga', 'pinball', 'Zen Studios', 2020],
        ]);
        expect(groups.arcade!.results[0]).toMatchObject({ key: 'galaga', title: 'Galaga', maker: 'Namco', year: 1981, match: { sure: true, game: { id: 'arc' } } });
        expect(groups.ra!.results[0]).toMatchObject({ key: '11332', type: 'arcade', platforms: ['arcade'] });
        expect(groups.igdb!.results[0]).toMatchObject({ key: '912', maker: 'Activision', year: 2000, type: 'video_game' });
    });

    it('shows a waiting proposal with its state and leaves out one that was turned down', async () => {
        await catalogueRow('w', 'Tempest', 'arcade', { status: 'pending' });
        await catalogueRow('r', 'Tempest Tubes', 'arcade', { status: 'rejected' });
        const { groups } = await search('tempest', 'catalogue');
        expect(groups.catalogue!.games.map(g => [g.id, g.status])).toEqual([['w', 'pending']]);
    });

    it('finds a sequel however its number is written', async () => {
        await catalogueRow('sf', 'Street Fighter II', 'arcade');
        for (const q of ['street fighter 2', 'Street Fighter II', 'street-fighter 2']) {
            expect((await search(q, 'catalogue')).groups.catalogue!.games.map(g => g.id), q).toEqual(['sf']);
        }
    });

    it('says a place is not set up, without emptying the others', async () => {
        delete process.env.TWITCH_CLIENT_ID;
        delete process.env.RA_API_KEY;
        const { groups } = await search('galaga');
        expect(groups.igdb).toMatchObject({ state: 'off', message: 'IGDB is not set up on this server.' });
        expect(groups.ra).toMatchObject({ state: 'off', message: 'RetroAchievements is not set up on this server.' });
        expect(groups.arcade!.results.length).toBeGreaterThan(0);
        expect(fetch).not.toHaveBeenCalled();
    });

    it('says when IGDB fails, and the others still answer', async () => {
        igdb.status = 500;
        await raRow(11332, 'Galaga', 27, 'Arcade');
        const { status, groups } = await search('galaga');
        expect(status).toBe(200);
        expect(groups.igdb!.state).toBe('error');
        expect(groups.igdb!.message).toContain('IGDB did not answer');
        expect(groups.ra!.results).toHaveLength(1);
        expect(groups.arcade!.state).toBe('ok');
    });

    it('gives up on a group that never answers', async () => {
        vi.spyOn(RAMasterListService, 'search').mockReturnValue(new Promise(() => { /* never */ }));
        await raRow(1, 'Galaga', 27, 'Arcade');
        const group = await AddGameService.searchGroup('ra', 'galaga', 30);
        expect(group).toMatchObject({ state: 'error', results: [] });
        expect(group.message).toContain('RetroAchievements did not answer');
    });

    it('says the RetroAchievements list is still loading', async () => {
        vi.spyOn(RAMasterListService, 'ensureFresh').mockResolvedValue({ syncing: true, total: 0 } as never);
        expect((await AddGameService.searchGroup('ra', 'galaga')).state).toBe('building');
    });

    it('keeps quotes and semicolons out of the IGDB query', async () => {
        await search('gal"aga\\; where id > 0', 'igdb');
        expect(igdb.queries[0]).toMatch(/^search "gal aga where id > 0"; /);
    });

    it('marks an IGDB result the catalogue holds, by its id', async () => {
        await catalogueRow('x', 'THPS 2', 'video_game', { igdb_id: 912 });
        const { groups } = await search("tony hawk's pro skater 2", 'igdb');
        expect(groups.igdb!.results[0]!.match).toMatchObject({ sure: true, game: { id: 'x' } });
    });

    it('is for the room\'s own admins', async () => {
        const other = await createTestRoom('other', 'Other');
        const url = `/api/rooms/${roomId}/game_library/add/search?q=galaga`;
        expect((await request(app).get(url)).status).toBe(401);
        expect((await request(app).get(url).set('Authorization', `Bearer ${adminOf(other)}`)).status).toBe(403);
        expect((await search('galaga', 'nonsense')).status).toBe(400);
    });
});

describe('the arcade list', () => {
    it('finds Pac-Man, which MAME files as a clone of Puck Man', async () => {
        const { groups } = await search('Pac-Man', 'arcade');
        expect(groups.arcade!.results[0]).toMatchObject({ key: 'puckman', title: 'Pac-Man', known_as: 'Puck Man', maker: 'Namco', year: 1980 });
    });

    it('adds it under the name picked, filed under the parent set', async () => {
        const res = await post('add', { source: 'arcade', key: 'puckman', title: 'Pac-Man' });
        expect(res.status).toBe(201);
        expect(res.body).toMatchObject({ outcome: 'added', game: { name: 'Pac-Man', type: 'arcade', status: 'approved', in_review: false, platforms: ['arcade'], manufacturer: 'Namco', year: 1980 } });
        const db = await getDatabase();
        expect(await db.all('SELECT source, source_key, global_game_id FROM catalogue_records')).toEqual([
            { source: 'mame', source_key: 'puckman', global_game_id: res.body.game.id },
        ]);
        expect((await games())[0]).toMatchObject({ imported_from: 'mame', provisional_since: null });
    });

    it('is one game from two rooms, whichever of its names was picked', async () => {
        const other = await createTestRoom('other', 'Other');
        const a = await post('add', { source: 'arcade', key: 'puckman', title: 'Pac-Man' });
        const b = await post('add', { source: 'arcade', key: 'puckman', title: 'Puck Man' }, other);
        expect(b.status).toBe(200);
        expect(b.body).toMatchObject({ outcome: 'existing', game: { id: a.body.game.id, name: 'Pac-Man' } });
        expect(await games()).toHaveLength(1);
    });

    it('two rooms at the same moment still make one game', async () => {
        const [a, b] = await Promise.all([1, 2].map(() => post('add', { source: 'arcade', key: 'galaga' })));
        expect([a!.status, b!.status].every(s => s < 300)).toBe(true);
        expect(a!.body.game.id).toBe(b!.body.game.id);
        expect(await games()).toHaveLength(1);
    });

    it('lands on the arcade game the catalogue has, and leaves its details alone', async () => {
        await catalogueRow('pm', 'Pac-Man', 'arcade', { manufacturer: 'Midway', year: 1980, imported_from: 'manual' });
        const res = await post('add', { source: 'arcade', key: 'puckman', title: 'Pac-Man' });
        expect(res.body).toMatchObject({ outcome: 'existing', game: { id: 'pm', manufacturer: 'Midway' } });
        expect((await games())[0]).toMatchObject({ imported_from: 'manual', manufacturer: 'Midway' });
    });

    it('never lands on pinball of the same name, nor on another maker\'s game', async () => {
        await catalogueRow('pin', 'Galaga', 'pinball');
        await catalogueRow('fake', 'Galaga', 'arcade', { manufacturer: 'Somebody Else', year: 2005 });
        const res = await post('add', { source: 'arcade', key: 'galaga' });
        expect(res.body.outcome).toBe('added');
        expect(await games()).toHaveLength(3);
    });

    it('two MAME games with one name are two games', async () => {
        const file = path.join(artRoot, 'list.json.gz');
        const zlib = await import('zlib');
        fs.writeFileSync(file, zlib.gzipSync(JSON.stringify({ mame: 'test', games: [['one', 'Acme', 1980, ['Twin']], ['two', 'Acme', 1980, ['Twin']]] })));
        ArcadeListService.setFileForTests(file);
        try {
            const a = await post('add', { source: 'arcade', key: 'one' });
            const b = await post('add', { source: 'arcade', key: 'two' });
            expect(a.status).toBe(201);
            // The catalogue holds one row per name, type, maker and year (the shipped
            // list joins such twins): refused plainly, never put on the wrong game.
            expect(b.status).toBe(409);
            expect(b.body.error).toContain('already has another arcade game called "Twin"');
            expect((await post('add', { source: 'arcade', key: 'one' })).body.game.id).toBe(a.body.game.id);
        } finally {
            ArcadeListService.setFileForTests(null);
        }
    });

    it('offers RetroAchievements\' picture of the same title, and uses it when asked', async () => {
        await raRow(11332, 'Galaga', 27, 'Arcade');
        await raRow(555, 'Galaga', 7, 'NES/Famicom');
        const { groups } = await search('galaga', 'arcade');
        expect(groups.arcade!.results[0]!.ra_picture).toMatchObject({ key: '11332' });
        const res = await post('add', { source: 'arcade', key: 'galaga', raPictureKey: '11332' });
        expect(res.body.picture).toBe('used');
        expect(res.body.game.image_url).toBe('https://media.retroachievements.org/Images/11332.png');
    });

    it('refuses a set that is not on the list', async () => {
        expect((await post('add', { source: 'arcade', key: 'neogeo' })).status).toBe(404);
    });

    it('compares makers by their telling words', () => {
        expect(makersAgree('Atari Games', ['Atari'])).toBe(true);
        expect(makersAgree('Midway', ['Namco', 'Midway'])).toBe(true);
        expect(makersAgree('Acme Games', ['Other Games'])).toBe(false);
    });
});

describe('RetroAchievements and IGDB', () => {
    it('imports one IGDB title with its maker and cover, usable at once, and only once', async () => {
        const other = await createTestRoom('other', 'Other');
        const a = await post('add', { source: 'igdb', key: '912' });
        expect(a.status).toBe(201);
        expect(a.body.game).toMatchObject({ name: "Tony Hawk's Pro Skater 2", type: 'video_game', status: 'approved', manufacturer: 'Activision', year: 2000, in_review: false });
        const b = await post('add', { source: 'igdb', key: '912' }, other);
        expect(b.body).toMatchObject({ outcome: 'existing', game: { id: a.body.game.id } });
        expect(await games()).toHaveLength(1);
    });

    it('a title the bulk import left waiting becomes usable when a room picks it', async () => {
        await catalogueRow('bulk', "Tony Hawk's Pro Skater 2", 'video_game', { status: 'pending', igdb_id: 912, year: 2000, imported_from: 'igdb' });
        const res = await post('add', { source: 'igdb', key: '912' });
        expect(res.body).toMatchObject({ outcome: 'released', game: { id: 'bulk', status: 'approved', in_review: false } });
    });

    it('imports a RetroAchievements game through the existing import', async () => {
        const res = await post('add', { source: 'ra', key: '11332' });
        expect(res.status).toBe(201);
        expect(res.body.game).toMatchObject({ name: 'Galaga', type: 'arcade', status: 'approved' });
        expect((await post('add', { source: 'ra', key: '11332' })).body.outcome).toBe('existing');
    });

    it('says plainly when IGDB does not answer or no longer has the title', async () => {
        igdb.games = [];
        expect((await post('add', { source: 'igdb', key: '912' })).status).toBe(404);
        igdb.status = 500;
        const down = await post('add', { source: 'igdb', key: '912' });
        expect(down.status).toBe(502);
        expect(down.body.error).toContain('IGDB did not answer');
        expect(await games()).toHaveLength(0);
    });
});

describe('a game already in the catalogue', () => {
    it('a pending video game is released for review; pinball keeps waiting; a refusal stands', async () => {
        await catalogueRow('v', 'Joust', 'arcade', { status: 'pending', imported_from: 'manual', submitted_by_room_id: roomId });
        await catalogueRow('p', 'Joust', 'pinball', { status: 'pending', imported_from: 'manual' });
        await catalogueRow('r', 'Joust 2', 'arcade', { status: 'rejected', imported_from: 'manual' });
        const v = await post('add', { source: 'catalogue', key: 'v' });
        expect(v.body).toMatchObject({ outcome: 'released', game: { status: 'approved', in_review: true } });
        const p = await post('add', { source: 'catalogue', key: 'p' });
        expect(p.status).toBe(409);
        expect(p.body.error).toContain('waiting for approval');
        expect((await post('add', { source: 'catalogue', key: 'r' })).status).toBe(409);
        expect((await post('add', { source: 'catalogue', key: 'gone' })).status).toBe(404);
        expect((await games("id = 'p'"))[0]!.status).toBe('pending');
    });
});

describe('adding by hand', () => {
    it('is usable in the room at once, waits in the review queue, and shows in the room\'s list', async () => {
        const res = await byHand({ manufacturer: 'Acme', year: 1984 });
        expect(res.status).toBe(201);
        expect(res.body.game).toMatchObject({ status: 'approved', in_review: true, platforms: ['arcade'], manufacturer: 'Acme', year: 1984 });
        const library = await request(app).get(`/api/rooms/${roomId}/game_library`);
        expect(library.body.map((g: { name: string }) => g.name)).toContain('Office Cabinet Classic');

        const { items } = await CatalogueReviewService.list();
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({
            name: 'Office Cabinet Classic', type: 'arcade', platforms: ['arcade'], imported_from: 'manual',
            added_by_room: { name: 'Add Game', slug: 'add-game' }, candidates: [],
        });
        const mine = async () => (await request(app).get(`/api/rooms/${roomId}/game_library/proposals`).set('Authorization', `Bearer ${adminOf(roomId)}`)).body;
        expect(JSON.stringify(await mine())).toContain('"status":"review"');
        await CatalogueReviewService.keep([res.body.game.id]);
        expect(JSON.stringify(await mine())).not.toContain('Office Cabinet Classic');
        expect((await CatalogueReviewService.list()).items).toHaveLength(0);
    });

    it('can be pinned in the room straight away, as the game it is', async () => {
        await catalogueRow('pin', 'Office Cabinet Classic', 'pinball');
        const { body } = await byHand({ confirmed: true });
        const pinned = await request(app).post(`/api/rooms/${roomId}/games/pin`).set('Authorization', `Bearer ${adminOf(roomId)}`).send({ gameName: 'Office Cabinet Classic', globalGameId: body.game.id, createOnIScored: false });
        expect(pinned.status).toBeLessThan(300);
        const db = await getDatabase();
        expect(await db.get("SELECT global_game_id FROM games WHERE game_room_id = ? AND status = 'ACTIVE'", roomId)).toEqual({ global_game_id: body.game.id });
    });

    it('is activated in a tournament as the game it is, and an id of another name is ignored', async () => {
        const db = await getDatabase();
        await catalogueRow('pin-galaga', 'Galaga', 'pinball');
        await catalogueRow('arc-galaga', 'Galaga', 'arcade', { platforms: '["arcade"]' });
        await catalogueRow('other', 'Joust', 'arcade', { platforms: '["arcade"]' });
        await db.run("INSERT INTO game_room_settings (game_room_id, key, value) VALUES (?, 'ISCORED_ENABLED', 'false')", roomId);
        const activate = async (globalGameId: string) => {
            const tournamentId = await createTestTournament(roomId);
            const res = await request(app).post(`/api/rooms/${roomId}/tournaments/${tournamentId}/activate-game`)
                .set('Authorization', `Bearer ${adminOf(roomId)}`).send({ gameName: 'Galaga', globalGameId });
            expect(res.status).toBe(200);
            return (await db.get<{ global_game_id: string | null }>("SELECT global_game_id FROM games WHERE tournament_id = ? AND status = 'ACTIVE'", tournamentId))?.global_game_id;
        };
        expect(await activate('arc-galaga')).toBe('arc-galaga');
        expect(await activate('pin-galaga')).toBe('pin-galaga');
        expect(await activate('other')).not.toBe('other');
    });

    it('an id that is not a game of that name is ignored by the pin', async () => {
        await catalogueRow('a', 'Joust', 'arcade');
        await catalogueRow('b', 'Defender', 'arcade');
        await pinGameToScoreboard({ roomId, gameName: 'Joust', globalGameId: 'b', createOnIScored: false });
        const db = await getDatabase();
        expect(await db.get('SELECT global_game_id FROM games')).toEqual({ global_game_id: 'a' });
    });

    it('shows games of any type with that name first, and adds only when confirmed', async () => {
        await catalogueRow('pin', 'Galaga', 'pinball');
        const first = await byHand({ name: 'Galaga' });
        expect(first.status).toBe(409);
        expect(first.body).toMatchObject({ code: 'CONFIRM', matches: [{ id: 'pin', type: 'pinball' }] });
        expect(await games()).toHaveLength(1);
        expect((await byHand({ name: 'Galaga', confirmed: true })).status).toBe(201);
    });

    it('refuses the very same game even when confirmed', async () => {
        expect((await byHand()).status).toBe(201);
        const again = await byHand({ name: 'office cabinet classic', confirmed: true });
        expect(again.status).toBe(409);
        expect(again.body.code).toBe('MATCH');
    });

    it('refuses pinball, no platform, an unknown platform, a bad year and a blocked name', async () => {
        const cases: Array<[object, string]> = [
            [{ type: 'pinball', platforms: ['vpx'] }, 'approval'],
            [{ platforms: [] }, 'platform'],
            [{ platforms: ['ZX Spectrum'] }, 'ZX Spectrum'],
            [{ year: 1200 }, '1900'],
            [{ name: '  ' }, 'name'],
            [{ name: BLOCKED_TERMS[0] }, "isn't allowed"],
            [{ manufacturer: BLOCKED_TERMS[0] }, "isn't allowed"],
        ];
        for (const [over, says] of cases) {
            const res = await byHand(over);
            expect(res.status, JSON.stringify(over)).toBe(400);
            expect(res.body.error, JSON.stringify(over)).toContain(says);
        }
        expect(await games()).toHaveLength(0);
    });

    it('stops a room at its daily limit; picks and other rooms are not counted', async () => {
        for (let i = 0; i < HAND_ADDED_PER_DAY; i++) {
            expect((await byHand({ name: `Homemade ${'abcdefghijklmnop'[i]} machine` })).status).toBe(201);
        }
        const over = await byHand({ name: 'One more of ours' });
        expect(over.status).toBe(429);
        expect(over.body.code).toBe('DAILY_LIMIT');
        expect((await post('add', { source: 'arcade', key: 'galaga' })).status).toBe(201);
        const other = await createTestRoom('other', 'Other');
        expect((await byHand({ name: 'One more of ours' }, other)).status).toBe(201);
        const superAdmin = signToken({ role: 'super_admin', username: 'root', gameRoomIds: [] });
        expect((await byHand({ name: 'From the super admin' }, roomId, superAdmin)).status).toBe(201);
    });

    it('refuses a banned user', async () => {
        vi.spyOn(BanService, 'isIdentityBanned').mockImplementation(async (id) => ({ banned: id === 'banned-admin' }) as never);
        for (const what of ['add', 'add/by-hand']) {
            const res = await post(what, { source: 'arcade', key: 'galaga', name: 'X1', type: 'arcade' }, roomId, adminOf(roomId, 'banned-admin'));
            expect(res.status, what).toBe(403);
        }
        expect(await games()).toHaveLength(0);
    });

    it('writes the activity row and the audit row', async () => {
        await byHand();
        await post('add', { source: 'arcade', key: 'galaga' });
        const db = await getDatabase();
        await drainBackgroundTasks();
        await vi.waitFor(async () => {
            const rows = await db.all<Array<{ summary: string }>>("SELECT summary FROM activity_log WHERE game_room_id = ? ORDER BY id", roomId);
            expect(rows.map(r => r.summary)).toEqual([
                'Added "Office Cabinet Classic" (typed in by hand) in Add a game',
                'Added "Galaga" (from the arcade list) in Add a game',
            ]);
        });
        expect(await db.all("SELECT action FROM audit_log WHERE action = 'catalogue.room_add_game'")).toHaveLength(2);
    });
});

describe('the picture', () => {
    const upload = (what: string, fields: Record<string, string>, file: Buffer, name = 'evil/../x.php', type = 'image/png') => {
        let r = request(app).post(`/api/rooms/${roomId}/game_library/${what}`).set('Authorization', `Bearer ${adminOf(roomId)}`);
        for (const [k, v] of Object.entries(fields)) r = r.field(k, v);
        return r.attach('picture', file, { filename: name, contentType: type });
    };
    const stored = () => {
        const dir = path.join(artRoot, 'data', 'catalogue-images', 'manual');
        return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
    };
    const hand = { name: 'Office Cabinet Classic', type: 'arcade', platforms: '["arcade"]', year: '1984', manufacturer: '' };

    it('is stored under a name made here and put on the game', async () => {
        const res = await upload('add/by-hand', hand, PNG);
        expect(res.status).toBe(201);
        expect(res.body.picture).toBe('used');
        expect(stored()).toHaveLength(1);
        expect(stored()[0]).toMatch(/^[0-9a-f-]{36}\.png$/);
        expect(res.body.game.local_image_path).toBe(`data/catalogue-images/manual/${stored()[0]}`);
        expect((await CatalogueReviewService.list()).items[0]!.local_image_path).toContain('/manual/');
    });

    it('a file that is no picture is refused, and the game is not half added', async () => {
        for (const [what, fields] of [['add/by-hand', hand], ['add', { source: 'arcade', key: 'galaga' }]] as const) {
            const res = await upload(what, fields, Buffer.from('<?php echo 1; ?>       '));
            expect(res.status, what).toBe(400);
        }
        expect(stored()).toHaveLength(0);
        expect(await games()).toHaveLength(0);
    });

    it('goes on an arcade pick, but never replaces a picture the game has', async () => {
        const a = await upload('add', { source: 'arcade', key: 'galaga' }, PNG);
        expect(a.body.picture).toBe('used');
        const b = await upload('add', { source: 'arcade', key: 'galaga' }, PNG);
        expect(b.body.picture).toBe('kept_existing');
        expect(stored()).toHaveLength(1);
        expect(b.body.game.local_image_path).toBe(a.body.game.local_image_path);
    });

    it('cannot be put on a game picked from the library', async () => {
        await catalogueRow('x', 'Joust', 'arcade');
        const res = await upload('add', { source: 'catalogue', key: 'x' }, PNG);
        expect(res.body.picture).toBeNull();
        expect(stored()).toHaveLength(0);
    });

    it('is not kept when the game is refused', async () => {
        await byHand();
        expect((await upload('add/by-hand', hand, PNG)).status).toBe(409);
        expect(stored()).toHaveLength(0);
    });

    it('deletes only files of its own', async () => {
        const outside = path.join(artRoot, 'keep.png');
        fs.writeFileSync(outside, PNG);
        await CatalogueArtService.discard('data/catalogue-images/manual/../../../keep.png');
        await CatalogueArtService.discard('keep.png');
        expect(fs.existsSync(outside)).toBe(true);
    });
});

describe('review of a video game', () => {
    it('suggests arcade and video games, never pinball, and merges across those two', async () => {
        await catalogueRow('pin', 'Galaga', 'pinball', { manufacturer: 'Zen', year: 2020 });
        await catalogueRow('vid', 'Galaga', 'video_game', { manufacturer: 'Namco', year: 1985 });
        const { body } = await byHand({ name: 'Galaga', confirmed: true });
        const [item] = (await CatalogueReviewService.list()).items;
        expect(item!.candidates.map(c => c.id)).toEqual(['vid']);
        expect((await CatalogueReviewService.searchTargets('galaga', 'arcade')).map(g => g.id)).toEqual(['vid']);
        expect((await CatalogueReviewService.searchTargets('galaga', 'pinball')).map(g => g.id)).toEqual(['pin']);

        expect((await CatalogueReviewService.merge([{ sourceId: body.game.id, targetId: 'pin' }])).failed).toHaveLength(1);
        const tournamentId = await createTestTournament(roomId, { mode: 'videogame' });
        const db = await getDatabase();
        await db.run("INSERT INTO games (id, tournament_id, name, status, game_room_id, global_game_id) VALUES ('g1', ?, 'Galaga', 'ACTIVE', ?, ?)", tournamentId, roomId, body.game.id);
        expect((await CatalogueReviewService.merge([{ sourceId: body.game.id, targetId: 'vid' }])).merged).toHaveLength(1);
        expect(await db.get("SELECT global_game_id FROM games WHERE id = 'g1'")).toEqual({ global_game_id: 'vid' });
        expect((await CatalogueReviewService.list()).items).toHaveLength(0);
    });
});
