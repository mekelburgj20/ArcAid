import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import crypto from 'crypto';
import { setupTestDb, createTestRoom } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { signToken } from '../api/auth.js';
import { __clearGlobalScoreboardCache } from '../api/routes/global.js';
import { AccountDeletionService } from '../services/AccountDeletionService.js';
import { IdentityLinkService } from '../services/IdentityLinkService.js';
import { PlayerAttributesService, type StandingsProfilePatch } from '../services/PlayerAttributesService.js';
import * as logger from '../utils/logger.js';

/** B32.5 — country, state and birth decade, and the boards they make (ADR 0044 decision 6, plan section 6). */

const ME = '100000000000000001';
const LEON = '100000000000000002';
const PETE = '100000000000000003';
const ANA = '100000000000000004';
const GOOGLE = 'google:42';
const NOW = new Date('2026-12-13T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;

let app: express.Express;

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    await setupTestDb();
    __clearGlobalScoreboardCache();
    app = express();
    app.use(express.json());
    app.use('/api', (await import('../api/routes/global.js')).default);
    app.use('/api', (await import('../api/routes/standingsProfile.js')).default);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const auth = (id: string) => ({
    Authorization: `Bearer ${signToken({ role: 'player', discordId: id, username: 'Tester', gameRoomIds: [] })}`,
});
const read = async (path: string, viewer?: string) => {
    const req = request(app).get(`/api${path}`);
    const res = await (viewer ? req.set(auth(viewer)) : req);
    expect(res.status).toBe(200);
    return res.body;
};
const patch = (body: object, as = ME) => request(app).patch('/api/me/standings-profile').set(auth(as)).send(body);
const ok = async (body: object, as = ME) => {
    const res = await patch(body, as);
    expect(res.body.error).toBeUndefined();
    expect(res.status).toBe(200);
    return res.body;
};
const at = (days: number) => vi.setSystemTime(NOW.getTime() + days * DAY);
const row = async (id: string) => (await getDatabase()).get('SELECT * FROM player_attributes WHERE user_id = ?', id);
const set = (id: string, p: StandingsProfilePatch) => PlayerAttributesService.update(id, p);

async function makeGame(name: string): Promise<string> {
    const db = await getDatabase();
    const id = crypto.randomUUID();
    await db.run(
        `INSERT INTO global_games (id, name, type, status, global_leaderboard, platforms, manufacturer, year)
         VALUES (?, ?, 'pinball', 'approved', 1, '["vpx"]', 'Williams', 1997)`, id, name,
    );
    return id;
}
async function addScore(gameId: string, player: string, score: number, opts: { at?: string; engine?: string; source?: string } = {}) {
    await (await getDatabase()).run(
        `INSERT INTO global_scores (id, global_game_id, player_id, submitted_by_user_id, iscored_username, score, submitted_at,
            origin_type, exclude_from_global, engine, device, source)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'game_room', 0, ?, 'atgames', ?)`,
        crypto.randomUUID(), gameId, player, player, `name-${player.slice(-2)}`, score, opts.at ?? NOW.toISOString(),
        opts.engine ?? 'vpx', opts.source ?? 'community',
    );
}
/** [place, player, points] of a Standings page. */
const lines = (body: any) => body.data.map((r: any) => [r.place, r.user_id, r.points]);

describe('the profile', () => {
    it('starts empty with every switch off, and needs a login', async () => {
        expect((await request(app).get('/api/me/standings-profile')).status).toBe(401);
        expect((await request(app).patch('/api/me/standings-profile').send({ country: 'US' })).status).toBe(401);
        expect(await read('/me/standings-profile', ME)).toEqual({
            country: null, state: null, birth_decade: null, show_country: false, show_state: false, show_decade: false,
            country_change_at: null, state_change_at: null, decade_change_at: null, boards: [],
        });
        expect(await row(ME)).toBeUndefined();
    });

    it('stores what was sent and shows it on no board until a switch is on', async () => {
        const saved = await ok({ country: 'US', state: 'US-AL', birth_decade: 1970 });
        expect(saved).toMatchObject({ country: 'US', state: 'US-AL', birth_decade: 1970, show_country: false, show_state: false, show_decade: false });
        expect(saved.boards).toEqual(['country-US', 'state-US-AL', 'born-1970']);
        await addScore(await makeGame('Medieval Madness'), ME, 100);
        for (const slice of saved.boards) expect((await read(`/global/standings?slice=${slice}`, ME)).total).toBe(0);
        expect((await read('/global/board-groups')).boards).toEqual([]);

        await ok({ show_state: true });
        expect((await read('/global/standings?slice=state-US-AL')).total).toBe(1);
        // Each switch answers for its own board only.
        expect((await read('/global/standings?slice=country-US')).total).toBe(0);
        expect((await read('/global/board-groups')).boards).toEqual(['state-US-AL']);
    });

    it('refuses a place that is not on the list, and a switch with nothing behind it stays off', async () => {
        for (const body of [{ country: 'XK' }, { country: 'us' }, { state: 'US-AL' }, { country: 'CA', state: 'US-AL' }, { country: 'NO', state: 'NO-03' }, { show_country: 1 }]) {
            expect((await patch(body)).status).toBe(400);
        }
        expect(await row(ME)).toBeUndefined();
        expect(await ok({ show_country: true, show_state: true, show_decade: true })).toMatchObject({ show_country: false, show_state: false, show_decade: false });
    });

    it('turns a switch off with the value it was about', async () => {
        await ok({ country: 'US', state: 'US-AL', show_country: true, show_state: true });
        expect(await ok({ country: null })).toMatchObject({ country: null, state: null, show_country: false, show_state: false });
        at(31);
        expect(await ok({ country: 'US' })).toMatchObject({ country: 'US', show_country: false });
    });
});

describe('a birth year', () => {
    it('is refused and left in no row, no answer and no log line', async () => {
        const logged: unknown[][] = [];
        for (const fn of ['logInfo', 'logWarn', 'logError', 'logDebug'] as const) {
            vi.spyOn(logger, fn).mockImplementation((...args: unknown[]) => { logged.push(args); });
        }
        for (const fn of ['log', 'info', 'warn', 'error', 'debug'] as const) {
            vi.spyOn(console, fn).mockImplementation((...args: unknown[]) => { logged.push(args); });
        }
        const bodies = [{ birth_decade: 1974 }, { birth_year: 1974 }, { birth_decade: '1974' }, { birth_decade: 1970, birth_year: 1974 }, { country: '1974' }, { birth_decade: 1974.5 }];
        for (const body of bodies) {
            const res = await patch(body);
            expect(res.status).toBe(400);
            expect(JSON.stringify([res.body, res.headers])).not.toContain('1974');
        }
        const db = await getDatabase();
        const tables = await db.all<Array<{ name: string }>>("SELECT name FROM sqlite_master WHERE type = 'table'");
        for (const { name } of tables) {
            expect(JSON.stringify(await db.all(`SELECT * FROM "${name}"`)), name).not.toContain('1974');
        }
        expect(await row(ME)).toBeUndefined();
        expect(JSON.stringify(logged)).not.toContain('1974');
    });

    it('cannot be stored past the service either: the column takes a decade only', async () => {
        await expect((await getDatabase()).run('INSERT INTO player_attributes (user_id, birth_decade) VALUES (?, 1974)', ME)).rejects.toThrow(/CHECK/);
    });
});

describe('the 30-day limit', () => {
    it('holds a country and state for 30 days, and says until when', async () => {
        const first = await ok({ country: 'US', state: 'US-AL' });
        expect(first.country_change_at).toBe('2027-01-12T12:00:00.000Z');
        expect(first.state_change_at).toBe('2027-01-12T12:00:00.000Z');
        at(29.99);
        for (const body of [{ state: 'US-GA' }, { country: 'CA' }, { country: 'CA', state: 'CA-ON' }]) {
            const res = await patch(body);
            expect(res.status).toBe(409);
            expect(res.body).toEqual({ error: expect.any(String), code: 'CHANGE_TOO_SOON', change_at: '2027-01-12T12:00:00.000Z' });
        }
        // Saving what is already there is no change.
        await ok({ country: 'US', state: 'US-AL' });
        at(30);
        expect(await ok({ state: 'US-GA' })).toMatchObject({ state: 'US-GA', country_change_at: '2027-02-11T12:00:00.000Z' });
    });

    it('lets the first state be added to a country at any time, once', async () => {
        expect((await ok({ country: 'US' })).state_change_at).toBeNull();
        at(3);
        expect(await ok({ state: 'US-AL' })).toMatchObject({ state: 'US-AL', state_change_at: '2027-01-15T12:00:00.000Z', country_change_at: '2027-01-15T12:00:00.000Z' });
        expect((await patch({ state: 'US-GA' })).status).toBe(409);
        at(40);
        await ok({ country: 'CA' });
        at(41);
        await ok({ state: 'CA-ON' });
        expect((await patch({ state: 'CA-QC' })).status).toBe(409);
    });

    it('never holds back a switch or a clear, and a clear is no way round it', async () => {
        await ok({ country: 'US', state: 'US-AL', birth_decade: 1970, show_country: true });
        at(1);
        await ok({ show_country: false, show_state: true });
        await ok({ show_country: true });
        await ok({ state: null });
        expect((await patch({ state: 'US-GA' })).status).toBe(409);
        await ok({ country: null, birth_decade: null });
        for (const body of [{ country: 'CA' }, { country: 'US' }, { country: 'US', state: 'US-GA' }, { birth_decade: 1980 }, { birth_decade: 1970 }]) {
            expect((await patch(body)).status, JSON.stringify(body)).toBe(409);
        }
        // What was cleared is gone; only the date is kept, and clearing did not move it.
        expect(await row(ME)).toMatchObject({ country: null, state: null, birth_decade: null, country_changed_at: NOW.toISOString(), decade_changed_at: NOW.toISOString() });
        at(30);
        await ok({ country: 'CA', state: 'CA-ON', birth_decade: 1980 });
    });

    it('holds the decade on a clock of its own', async () => {
        await ok({ birth_decade: 1970 });
        at(10);
        expect((await ok({ country: 'US' })).decade_change_at).toBe('2027-01-12T12:00:00.000Z');
        expect((await patch({ birth_decade: 1980 })).status).toBe(409);
        at(30);
        await ok({ birth_decade: 1980 });
        expect((await patch({ country: 'CA' })).status).toBe(409);
    });

    it('saves nothing of a change when one part of it is refused', async () => {
        await ok({ birth_decade: 1970 });
        expect((await patch({ country: 'US', birth_decade: 1980, show_decade: true })).status).toBe(409);
        expect(await row(ME)).toMatchObject({ country: null, birth_decade: 1970, show_decade: 0 });
    });
});

describe('the boards', () => {
    let first: string;
    let second: string;

    beforeEach(async () => {
        first = await makeGame('Medieval Madness');
        second = await makeGame('Attack from Mars');
        for (const [player, score] of [[ANA, 400], [LEON, 300], [ME, 200], [PETE, 100]] as const) await addScore(first, player, score);
        await addScore(second, ME, 50);
        await set(ANA, { country: 'CA', state: 'CA-ON', birth_decade: 2010, show_country: true, show_state: true, show_decade: true });
        await set(LEON, { country: 'US', state: 'US-AL', birth_decade: 2000, show_country: true, show_state: true, show_decade: true });
        await set(ME, { country: 'US', state: 'US-AL', birth_decade: 1970, show_country: true, show_decade: true });
        await set(PETE, { country: 'US', state: 'US-GA', birth_decade: 1970, show_state: true });
    });

    it('filter the Standings and number them again, with the points everyone has', async () => {
        const everyone = await read('/global/standings', ME);
        const points = new Map(everyone.data.map((r: any) => [r.user_id, r.points]));
        expect([...points]).toEqual([[ME, 30], [ANA, 40], [LEON, 30], [PETE, 10]].sort((a, b) => Number(b[1]) - Number(a[1]) || (String(a[0]) < String(b[0]) ? -1 : 1)));

        const us = await read('/global/standings?slice=country-US', ME);
        expect(us.slice).toBe('country-US');
        expect(lines(us)).toEqual([[1, ME, 30], [1, LEON, 30]]);
        expect(us.me).toMatchObject({ place: 1, is_me: true });
        // Switched on for the state, not the country.
        expect(lines(await read('/global/standings?slice=state-US-GA'))).toEqual([[1, PETE, 10]]);
        // Own state set, switch off: their own board opens, without them.
        const al = await read('/global/standings?slice=state-US-AL', ME);
        expect([lines(al), al.me]).toEqual([[[1, LEON, 30]], null]);
    });

    it('filter a table, its drill-in and the Global Scoreboard, signed out too', async () => {
        for (const viewer of [undefined, ANA]) {
            const board = await read(`/global/scoreboard/${first}?slice=country-US`, viewer);
            expect(board.data.map((r: any) => [r.rank, r.score])).toEqual([[1, 300], [2, 200]]);
            expect(board.total).toBe(2);
            expect((await read(`/global/scoreboard/${first}/players/${ANA}/scores?slice=country-US`, viewer)).scores).toEqual([]);

            const list = await read('/global/scoreboard?slice=born-1970', viewer);
            expect(list.data.map((g: any) => [g.name, g.top_score, g.score_count]).sort()).toEqual([['Attack from Mars', 50, 1], ['Medieval Madness', 200, 1]]);
        }
        const mine = (await read('/global/scoreboard?slice=country-US', ME)).data.find((g: any) => g.global_game_id === first);
        expect(mine).toMatchObject({ my_rank: 2, my_score: 200, my_position: 2 });
    });

    it('combine with the windows, the type and Witness only', async () => {
        await addScore(second, LEON, 900, { at: '2025-06-01T00:00:00.000Z' });
        await addScore(second, PETE, 5, { engine: 'fx', source: 'vpx' });
        await set(PETE, { show_country: true });
        expect((await read(`/global/scoreboard/${second}?slice=country-US&window=year`)).data.map((r: any) => r.score)).toEqual([50]);
        expect((await read('/global/standings?slice=country-US&window=month')).total).toBe(3);
        expect(lines(await read('/global/standings?slice=country-US&view=witness&category=arcade_style'))).toEqual([[1, PETE, 10]]);
        expect((await read('/global/standings?slice=country-CA&view=witness')).total).toBe(0);
    });

    it('show the young decades as one group whichever is asked for', async () => {
        for (const slice of ['born-2000', 'born-2010', 'born-2020']) {
            const board = await read(`/global/standings?slice=${slice}`);
            expect(board.slice).toBe('born-2000');
            expect(lines(board)).toEqual([[1, ANA, 40], [2, LEON, 30]]);
            expect((await read(`/global/scoreboard/${first}?slice=${slice}`)).total).toBe(2);
        }
        expect((await read('/global/board-groups')).boards.filter((b: string) => b.startsWith('born'))).toEqual(['born-1970', 'born-2000']);

        // 2033: the 2000s are all adults by then and the 2010s lead the youngest group.
        vi.setSystemTime(new Date('2033-01-01T00:00:00.000Z'));
        expect(lines(await read('/global/standings?slice=born-2000'))).toEqual([[1, LEON, 30]]);
        expect(lines(await read('/global/standings?slice=born-2010'))).toEqual([[1, ANA, 40]]);
    });

    it('read anything unknown as everyone', async () => {
        for (const slice of ['country-XX', 'state-US-ZZ', 'born-1974', 'friends', 'born-70']) {
            const body = await read(`/global/standings?slice=${slice}`);
            expect([body.slice, body.total]).toEqual(['everyone', 4]);
        }
    });

    it('lose a player on the very next read once the switch is off, whatever was read before', async () => {
        const reads = [
            '/global/standings?slice=country-US',
            '/global/scoreboard?slice=country-US',
            `/global/scoreboard/${first}?slice=country-US`,
        ];
        const leonOn = async (path: string) => JSON.stringify(await read(path)).includes('name-02') || JSON.stringify(await read(path)).includes(LEON);
        for (const path of reads) expect(await leonOn(path), path).toBe(true);
        await ok({ show_country: false }, LEON);
        for (const path of reads) expect(await leonOn(path), path).toBe(false);
        // No browser or proxy may keep one either; the everyone board is as it was.
        for (const path of reads) expect((await request(app).get(`/api${path}`)).headers['cache-control']).toBe('no-store');
        expect((await request(app).get('/api/global/standings')).headers['cache-control']).toBeUndefined();
    });

    it('never serve the everyone board from, or into, the anonymous cache of a group board', async () => {
        const everyone = await read('/global/scoreboard');
        const group = await read('/global/scoreboard?slice=state-CA-ON');
        expect(group.total).toBe(1);
        expect(await read('/global/scoreboard')).toEqual(everyone);
    });

    it('ship no country, state or decade of another player, anywhere', async () => {
        const paths = [
            '/global/standings', '/global/standings?slice=born-2010', '/global/scoreboard', `/global/scoreboard/${first}`,
            `/global/scoreboard/${first}?slice=state-CA-ON`, `/global/standings/players/${ANA}`, `/global/scoreboard/${first}/players/${ANA}/scores`,
            '/global/recent-scores',
        ];
        for (const path of paths) {
            const { slice: _asked, ...body } = await read(path, ME);
            expect(JSON.stringify(body), path).not.toMatch(/"(country|state|birth_decade|show_\w+)":|CA-ON|born-|[:,[]"?2010"?[,\]}]/);
        }
        expect(await read('/me/standings-profile', ME)).not.toMatchObject({ country: 'CA' });
    });
});

describe('linking Google and Discord', () => {
    const link = () => IdentityLinkService.createLink(GOOGLE, ME);

    it('keeps a switch only when both accounts had it on, and the Discord value when both have one', async () => {
        await set(GOOGLE, { country: 'CA', state: 'CA-ON', birth_decade: 1980, show_country: true, show_state: true, show_decade: true });
        at(2);
        await set(ME, { country: 'US', birth_decade: 1970, show_country: true });
        at(3);
        await link();
        expect(await row(GOOGLE)).toBeUndefined();
        expect(await row(ME)).toMatchObject({
            // Ontario is no state of the country that won.
            country: 'US', state: null, birth_decade: 1970, show_country: 1, show_state: 0, show_decade: 0,
            country_changed_at: new Date(NOW.getTime() + 2 * DAY).toISOString(),
        });
    });

    it('keeps what only the Google account had, off until it is switched on again, and its clock', async () => {
        await set(GOOGLE, { country: 'US', state: 'US-AL', birth_decade: 1970, show_country: true, show_decade: true });
        at(5);
        await link();
        expect(await row(ME)).toMatchObject({ country: 'US', state: 'US-AL', birth_decade: 1970, show_country: 0, show_state: 0, show_decade: 0 });
        await expect(set(ME, { state: 'US-GA' })).rejects.toMatchObject({ code: 'CHANGE_TOO_SOON' });
        await set(ME, { show_country: true });
        // Linking again (every later Google login can) changes nothing.
        await link();
        expect(await row(ME)).toMatchObject({ country: 'US', show_country: 1 });
    });

    it('adds the Google state to the same country', async () => {
        await set(GOOGLE, { country: 'US', state: 'US-AL', show_state: true });
        await set(ME, { country: 'US', show_country: true });
        await link();
        expect(await row(ME)).toMatchObject({ country: 'US', state: 'US-AL', show_country: 0, show_state: 0 });
    });

    it('leaves the Discord profile alone when the Google account never had one', async () => {
        await set(ME, { country: 'US', show_country: true });
        await link();
        expect(await row(ME)).toMatchObject({ country: 'US', show_country: 1 });
    });

    it('is one profile from then on, under either id, and finds scores under both', async () => {
        await link();
        await set(GOOGLE, { country: 'US', show_country: true });
        expect(await row(GOOGLE)).toBeUndefined();
        expect(await PlayerAttributesService.playersIn({ kind: 'country', country: 'US' })).toEqual(expect.arrayContaining([ME, GOOGLE]));
    });

    it('rolls back with the link', async () => {
        await set(GOOGLE, { country: 'US' });
        await (await getDatabase()).exec("CREATE TRIGGER no_profiles BEFORE DELETE ON game_room_admins BEGIN SELECT RAISE(ABORT, 'stop'); END");
        const room = await createTestRoom();
        await (await getDatabase()).run("INSERT INTO game_room_admins (game_room_id, discord_user_id, role) VALUES (?, ?, 'admin')", room, GOOGLE);
        await expect(link()).rejects.toThrow('stop');
        expect(await row(GOOGLE)).toMatchObject({ country: 'US' });
        expect(await row(ME)).toBeUndefined();
    });
});

describe('deleting the account', () => {
    it('erases the profile and nobody else’s', async () => {
        await set(ME, { country: 'US', birth_decade: 1970, show_country: true });
        await set(LEON, { country: 'US', show_country: true });
        const result = await AccountDeletionService.anonymizeUser(ME, { actor: 'self' });
        expect(result.tablesAffected).toContain('player_attributes');
        expect(await row(ME)).toBeUndefined();
        expect(await PlayerAttributesService.playersIn({ kind: 'country', country: 'US' })).toEqual([LEON]);
    });
});

describe('two saves at once', () => {
    it('never turn a switch back on that was just turned off', async () => {
        await set(ME, { country: 'US', show_country: true });
        await Promise.all([set(ME, { show_country: false }), set(ME, { birth_decade: 1970 }), set(ME, { state: 'US-AL' })]);
        expect(await row(ME)).toMatchObject({ show_country: 0, birth_decade: 1970, state: 'US-AL' });
    });
});
