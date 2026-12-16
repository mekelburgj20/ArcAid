import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { setupTestDb, createTestRoom, createTestTournament } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { accountFollowsLink } from '../database/migrations/accountFollowsLink.js';
import { signToken } from '../api/auth.js';
import { IdentityLinkService } from '../services/IdentityLinkService.js';

/**
 * A54 - a player who used Arcaid under a Google login and linked it to Discord
 * later: their words, ratings, My Tables, requests and names are the linked
 * account's, and a browser still holding the Google login works on that account.
 */
const GOOGLE = 'google:200000000000000000054';
const ME = '540000000000000054';
const ANN = '230000000000000023';

const run = async (sql: string, ...params: unknown[]) => (await getDatabase()).run(sql, ...params);
const all = async (sql: string, ...params: unknown[]) => (await getDatabase()).all(sql, ...params);
const link = () => IdentityLinkService.createLink(GOOGLE, ME);

let roomId: string;

async function catalogueGame(name: string, platforms = ['vpx', 'real']): Promise<string> {
    const id = crypto.randomUUID();
    await run(`INSERT INTO global_games (id, name, type, platforms, status) VALUES (?, ?, 'pinball', ?, 'approved')`, id, name, JSON.stringify(platforms));
    return id;
}

beforeEach(async () => {
    await setupTestDb();
    roomId = await createTestRoom('a54-room', 'A54 Room');
});

describe('what linking moves', () => {
    it('comments and tips, room and Global: both logins\' words stay, all the account\'s', async () => {
        const gg = await catalogueGame('Taxi');
        for (const who of [GOOGLE, ME, ANN]) {
            await run(`INSERT INTO game_comments (game_name, game_room_id, user_id, display_name, body) VALUES ('Taxi', ?, ?, 'x', ?)`, roomId, who, `from ${who}`);
            await run(`INSERT INTO global_game_comments (global_game_id, discord_user_id, display_name, body, deleted_by) VALUES (?, ?, 'x', ?, ?)`, gg, who, `from ${who}`, who === GOOGLE ? GOOGLE : null);
        }
        await link();
        expect(await all('SELECT user_id AS who, body FROM game_comments ORDER BY id')).toEqual([
            { who: ME, body: `from ${GOOGLE}` }, { who: ME, body: `from ${ME}` }, { who: ANN, body: `from ${ANN}` }]);
        expect(await all('SELECT discord_user_id AS who, deleted_by AS del FROM global_game_comments ORDER BY id')).toEqual([
            { who: ME, del: ME }, { who: ME, del: null }, { who: ANN, del: null }]);
    });

    it('a rating both logins gave: the newer one stands, whichever login gave it (ADR 0035)', async () => {
        const [older, newer, alone] = [await catalogueGame('A'), await catalogueGame('B'), await catalogueGame('C')];
        const rate = (g: string, who: string, r: number, at: string, platform = '') => run(
            'INSERT INTO global_game_ratings (global_game_id, discord_user_id, platform, rating, updated_at) VALUES (?, ?, ?, ?, ?)', g, who, platform, r, at);
        await rate(older, ME, 5, '2026-12-05 10:00:00');
        await rate(older, GOOGLE, 1, '2026-12-01 10:00:00');
        await rate(newer, ME, 5, '2026-12-01 10:00:00');
        await rate(newer, GOOGLE, 2, '2026-12-05 10:00:00');
        await rate(alone, GOOGLE, 3, '2026-12-01 10:00:00', 'vpx');
        await rate(alone, ANN, 4, '2026-12-01 10:00:00', 'vpx');
        await link();
        const ratings = await all('SELECT global_game_id AS g, discord_user_id AS who, platform AS p, rating AS r FROM global_game_ratings ORDER BY global_game_id, who');
        expect(ratings).toEqual(expect.arrayContaining([
            { g: older, who: ME, p: '', r: 5 }, { g: newer, who: ME, p: '', r: 2 }, { g: alone, who: ME, p: 'vpx', r: 3 }, { g: alone, who: ANN, p: 'vpx', r: 4 }]));
        expect(ratings).toHaveLength(4);
    });

    it('a room rating: the newer one too, and a live rating beats one already folded into the catalogue', async () => {
        const rate = (game: string, who: string, r: number, at: string, movedTo: string | null = null) => run(
            'INSERT INTO game_ratings (game_room_id, game_name, user_id, rating, updated_at, moved_to) VALUES (?, ?, ?, ?, ?, ?)', roomId, game, who, r, at, movedTo);
        await rate('Taxi', ME, 4, '2026-12-01 10:00:00');
        await rate('Taxi', GOOGLE, 2, '2026-12-03 10:00:00');
        await rate('Xenon', ME, 4, '2026-12-05 10:00:00', 'gg-x');
        await rate('Xenon', GOOGLE, 3, '2026-12-01 10:00:00');
        await link();
        expect(await all('SELECT game_name AS g, user_id AS who, rating AS r, moved_to AS m FROM game_ratings ORDER BY game_name')).toEqual([
            { g: 'Taxi', who: ME, r: 2, m: null }, { g: 'Xenon', who: ME, r: 3, m: null }]);
    });

    it('My Tables: one row for a table both logins own, and the rest come along', async () => {
        const [both, mine] = [await catalogueGame('Both'), await catalogueGame('Theirs')];
        await run(`INSERT INTO player_tables (user_id, global_game_id, platform) VALUES (?, ?, 'vpx'), (?, ?, 'vpx'), (?, ?, 'real'), (?, ?, '')`,
            ME, both, GOOGLE, both, GOOGLE, both, GOOGLE, mine);
        await link();
        expect(await all('SELECT user_id AS who, global_game_id AS g, platform AS p FROM player_tables ORDER BY global_game_id, platform')).toEqual(
            [{ who: ME, g: both, p: 'real' }, { who: ME, g: both, p: 'vpx' }, { who: ME, g: mine, p: '' }].sort((a, b) => (a.g + a.p).localeCompare(b.g + b.p)));
    });

    it('join requests: asked under both is one request, waiting since the first; asking for a room the account is in is answered', async () => {
        const [other, joined] = [await createTestRoom('a54-other', 'Other'), await createTestRoom('a54-joined', 'Joined')];
        const ask = (room: string, who: string, at: string, status = 'pending') => run(
            'INSERT INTO join_requests (game_room_id, user_id, status, requested_at) VALUES (?, ?, ?, ?)', room, who, status, at);
        await ask(roomId, ME, '2026-12-05 10:00:00');
        await ask(roomId, GOOGLE, '2026-12-01 10:00:00');
        await ask(other, GOOGLE, '2026-12-02 10:00:00');
        await ask(other, GOOGLE, '2026-11-01 10:00:00', 'denied');
        await ask(joined, GOOGLE, '2026-12-03 10:00:00');
        await run(`INSERT INTO room_members (user_id, room_id, source) VALUES (?, ?, 'claim')`, ME, joined);
        await link();
        expect(await all('SELECT game_room_id AS room, user_id AS who, status, requested_at AS at, resolved_by AS by FROM join_requests ORDER BY requested_at')).toEqual([
            { room: other, who: ME, status: 'denied', at: '2026-11-01 10:00:00', by: null },
            { room: roomId, who: ME, status: 'pending', at: '2026-12-01 10:00:00', by: null },
            { room: other, who: ME, status: 'pending', at: '2026-12-02 10:00:00', by: null },
            { room: joined, who: ME, status: 'approved', at: '2026-12-03 10:00:00', by: 'auto:link' },
        ]);
    });

    it('iScored names come along, with what linking a name does (the user_mappings writer rule)', async () => {
        await run(`INSERT INTO user_mappings (discord_user_id, iscored_username) VALUES (?, 'Krobs99')`, GOOGLE);
        // A synced score under the name that nobody owned yet.
        await run(
            `INSERT INTO score_history (game_name, game_room_id, iscored_username, discord_user_id, score, source) VALUES ('Taxi', ?, 'Krobs99', 'iscored:krobs99', 100, 'sync')`, roomId);
        await link();
        expect(await all('SELECT discord_user_id AS who FROM user_mappings')).toEqual([{ who: ME }]);
        expect(await all('SELECT submitted_by_user_id AS who FROM score_history')).toEqual([{ who: ME }]);
    });

    it('a finished event names the account, unless both logins stand in it', async () => {
        const one = await createTestTournament(roomId, { name: 'One' });
        const two = await createTestTournament(roomId, { name: 'Two' });
        await run('UPDATE tournaments SET event_result = ? WHERE id = ?', JSON.stringify({ standings: [{ userId: GOOGLE, place: 1 }, { userId: ANN, place: 2 }] }), one);
        const both = JSON.stringify({ standings: [{ userId: GOOGLE, place: 1 }, { userId: ME, place: 2 }] });
        await run('UPDATE tournaments SET event_result = ? WHERE id = ?', both, two);
        await link();
        expect(JSON.parse((await all('SELECT event_result AS r FROM tournaments WHERE id = ?', one))[0].r)).toEqual({ standings: [{ userId: ME, place: 1 }, { userId: ANN, place: 2 }] });
        expect((await all('SELECT event_result AS r FROM tournaments WHERE id = ?', two))[0].r).toBe(both);
    });

    it('saved room looks: a name both used is kept twice, and the account\'s default stays the default', async () => {
        const look = (id: string, who: string, name: string, isDefault: number) => run(
            'INSERT INTO style_profiles (id, owner_user_id, name, is_default) VALUES (?, ?, ?, ?)', id, who, name, isDefault);
        await look('a', ME, 'Neon', 1);
        await look('b', GOOGLE, 'neon', 1);
        await look('c', GOOGLE, 'Retro', 0);
        await link();
        expect(await all('SELECT id, owner_user_id AS who, name, is_default AS d FROM style_profiles ORDER BY id')).toEqual([
            { id: 'a', who: ME, name: 'Neon', d: 1 }, { id: 'b', who: ME, name: 'neon (2)', d: 0 }, { id: 'c', who: ME, name: 'Retro', d: 0 }]);
    });
});

describe('migration 270', () => {
    const migrate = async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        try {
            await accountFollowsLink(await getDatabase() as never);
            return String(log.mock.calls.find(c => String(c[0]).includes('[migration] 270'))?.[0]);
        } finally { log.mockRestore(); }
    };

    it('repairs a link made before A54, where rows sit under both ids, and a second run changes nothing', async () => {
        const gg = await catalogueGame('Taxi');
        // A link made by older code: the row only, nothing moved.
        await run('INSERT INTO user_identity_links (provider_user_id, canonical_user_id) VALUES (?, ?)', GOOGLE, ME);
        await run(`INSERT INTO game_comments (game_name, game_room_id, user_id, display_name, body) VALUES ('Taxi', ?, ?, 'x', 'hi')`, roomId, GOOGLE);
        await run(`INSERT INTO player_tables (user_id, global_game_id, platform) VALUES (?, ?, 'vpx'), (?, ?, 'vpx')`, ME, gg, GOOGLE, gg);
        await run(`INSERT INTO global_game_ratings (global_game_id, discord_user_id, rating, updated_at) VALUES (?, ?, 4, '2026-12-01'), (?, ?, 2, '2026-12-02')`, gg, ME, gg, GOOGLE);
        // A score posted by a browser that kept the Google login after the link.
        await run(`INSERT INTO community_scores (game_name, game_room_id, iscored_username, discord_user_id, submitted_by_user_id, score) VALUES ('Taxi', ?, 'Me', ?, ?, 500)`, roomId, GOOGLE, GOOGLE);

        expect(await migrate()).toBe('[migration] 270: 1 linked Google logins; 2 score columns and 2 other records moved to the linked account, 2 held under both joined.');
        expect(await all('SELECT user_id AS who FROM game_comments')).toEqual([{ who: ME }]);
        expect(await all('SELECT user_id AS who FROM player_tables')).toEqual([{ who: ME }]);
        expect(await all('SELECT discord_user_id AS who, rating AS r FROM global_game_ratings')).toEqual([{ who: ME, r: 2 }]);
        expect(await all('SELECT discord_user_id AS a, submitted_by_user_id AS b FROM community_scores')).toEqual([{ a: ME, b: ME }]);
        expect(await migrate()).toBe('[migration] 270: 1 linked Google logins; 0 score columns and 0 other records moved to the linked account, 0 held under both joined.');
    });

    it('leaves a login that is not linked, and a link that does not end at a Discord account, alone', async () => {
        await run(`INSERT INTO game_comments (game_name, game_room_id, user_id, display_name, body) VALUES ('Taxi', ?, ?, 'x', 'hi')`, roomId, GOOGLE);
        expect(await migrate()).toMatch(/: 0 linked/);
        await run('INSERT INTO user_identity_links (provider_user_id, canonical_user_id) VALUES (?, ?)', GOOGLE, 'google:other');
        expect(await migrate()).toMatch(/: 0 linked/);
        expect(await all('SELECT user_id AS who FROM game_comments')).toEqual([{ who: GOOGLE }]);
    });

    it('is recorded on a fresh database, after the migrations that come later in the list', async () => {
        const rows = await all(`SELECT name FROM schema_migrations WHERE name IN ('270_account_follows_link', '271_event_table_scoring') ORDER BY id`);
        expect(rows.map(r => r.name)).toEqual(['271_event_table_scoring', '270_account_follows_link']);
    });
});

/** A browser keeps its Google token for up to a day after the link. */
describe('a browser still signed in with the Google login', () => {
    const googleToken = () => `Bearer ${signToken({ role: 'player', gameRoomIds: [], discordId: GOOGLE, username: 'Tester' } as never)}`;
    async function app() {
        const a = express();
        a.use(express.json());
        const { default: roomsRouter } = await import('../api/routes/rooms.js');
        const { default: globalRouter } = await import('../api/routes/global.js');
        const { default: authRouter } = await import('../api/routes/auth.js');
        a.use('/api/rooms', roomsRouter);
        a.use('/api/auth', authRouter);
        a.use('/api', globalRouter);
        return a;
    }

    it('posts scores, comments, ratings and My Tables under the linked account', async () => {
        await link();
        const a = await app();
        const gg = await catalogueGame('Taxi', ['real', 'vpx']);
        const auth = googleToken();

        const room = await request(a).post(`/api/rooms/${roomId}/community-scores/Taxi`).set('Authorization', auth)
            .send({ score: 2000, platform: 'real', engine: 'real', device: 'real_cabinet' });
        expect(room.status).toBe(201);
        const global = await request(a).post('/api/global/scores').set('Authorization', auth)
            .field('globalGameId', gg).field('score', '4000').field('engine', 'real').field('device', 'real_cabinet')
            .attach('photo', Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)]), { filename: 's.png', contentType: 'image/png' });
        expect(global.status).toBe(201);
        expect((await request(a).post(`/api/rooms/${roomId}/games/Taxi/comments`).set('Authorization', auth)
            .send({ display_name: 'Me', type: 'tip', body: 'Hit the ramp' })).status).toBe(201);
        expect((await request(a).post(`/api/global/games/${gg}/rating`).set('Authorization', auth).send({ rating: 5 })).status).toBe(200);
        expect((await request(a).put(`/api/me/tables/${gg}`).set('Authorization', auth).send({ platforms: ['vpx'] })).status).toBe(200);

        for (const [table, column] of [
            ['community_scores', 'submitted_by_user_id'], ['global_scores', 'player_id'], ['score_history', 'submitted_by_user_id'],
            ['game_comments', 'user_id'], ['global_game_ratings', 'discord_user_id'], ['player_tables', 'user_id'],
        ]) {
            const owners = (await all(`SELECT DISTINCT ${column} AS who FROM ${table}`)).map(r => r.who);
            expect(owners, `${table}.${column}`).toEqual([ME]);
        }
        expect((await request(a).get('/api/me/tables').set('Authorization', auth)).body.tables).toHaveLength(1);
        expect((await request(a).get('/api/auth/me').set('Authorization', auth)).body.discordId).toBe(ME);
    });

    it('a Google login that is not linked still works as itself', async () => {
        const a = await app();
        const gg = await catalogueGame('Taxi');
        expect((await request(a).put(`/api/me/tables/${gg}`).set('Authorization', googleToken()).send({ platforms: [] })).status).toBe(200);
        expect(await all('SELECT user_id AS who FROM player_tables')).toEqual([{ who: GOOGLE }]);
    });
});

/**
 * Only a route about the login ITSELF takes the raw login (`requireDiscordUser`);
 * every other player route takes `requireLinkedUser`, so a stale Google token
 * acts as the account it is linked to.
 */
it('every player route resolves a linked login, except the ones about the login itself', () => {
    const RAW: Record<string, string> = {
        "auth.ts: router.post('/link/discord/start'": 'starts linking THIS login to Discord',
        "auth.ts: router.post('/link/google/start'": 'starts linking a Google login to THIS one',
        "auth.ts: router.get('/discord/connect-notifications'": 'refuses anything but a Discord login, by design',
        "auth.ts: router.post('/discord/connect-notifications/callback'": 'as above, and matches the nonce to the login that started it',
    };
    const dir = path.join(__dirname, '..', 'api', 'routes');
    const found: string[] = [];
    for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.ts'))) {
        for (const line of fs.readFileSync(path.join(dir, file), 'utf8').split(/\r?\n/)) {
            if (/^router\.\w+\(/.test(line) && /\brequireDiscordUser\b/.test(line)) {
                found.push(`${file}: ${line.slice(0, line.indexOf(',')).trim()}`);
            }
        }
    }
    expect(found.sort()).toEqual(Object.keys(RAW).sort());
});
