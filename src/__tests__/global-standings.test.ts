import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import crypto from 'crypto';
import { setupTestDb, createTestRoom } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { installStandingsStamp } from '../database/standingsStamp.js';
import { signToken } from '../api/auth.js';
import { arcaidPoints, standingPlaces, POINTS_BEST_TABLES } from '../utils/arcaidPoints.js';
import { GlobalScoreService } from '../services/GlobalScoreService.js';
import { GlobalGameService } from '../services/GlobalGameService.js';
import { FriendsService } from '../services/FriendsService.js';
import { IdentityLinkService } from '../services/IdentityLinkService.js';
import { AnonymousIdentityService } from '../services/AnonymousIdentityService.js';
import { MergeService } from '../services/MergeService.js';
import { AccountDeletionService } from '../services/AccountDeletionService.js';
import { ScoreHistoryService } from '../services/ScoreHistoryService.js';

/** B32.2 — Arcaid Points and the Global Standings (ADR 0044, `.claude/rules/standings.md`). */

const ME = '100000000000000001';
const LEON = '100000000000000002';
const PETE = '100000000000000003';
const STRANGER = '100000000000000004';
const NOW = new Date('2026-12-13T12:00:00.000Z');

let app: express.Express;

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    await setupTestDb();
    app = express();
    app.use(express.json());
    const { default: globalRouter } = await import('../api/routes/global.js');
    app.use('/api', globalRouter);
});
afterEach(() => { vi.useRealTimers(); });

const auth = (id: string) => ({
    Authorization: `Bearer ${signToken({ role: 'player', discordId: id, username: 'Tester', gameRoomIds: [] })}`,
});

async function get(path: string, viewer?: string) {
    const req = request(app).get(`/api/global/standings${path}`);
    const res = await (viewer ? req.set(auth(viewer)) : req);
    expect(res.status).toBe(200);
    return res.body;
}
/** [place, name, points] of every row. */
const lines = (body: any) => body.data.map((r: any) => [r.place, r.name, r.points]);
const pointsOf = async (id: string, query = '') =>
    (await get(query)).data.find((r: any) => r.user_id === id)?.points ?? null;

async function makeGame(name: string, opts: { status?: string } = {}): Promise<string> {
    const db = await getDatabase();
    const id = crypto.randomUUID();
    await db.run(
        `INSERT INTO global_games (id, name, type, status, global_leaderboard, platforms, manufacturer, year)
         VALUES (?, ?, 'pinball', ?, 1, '["vpx"]', 'Williams', 1997)`,
        id, name, opts.status ?? 'approved',
    );
    return id;
}

interface ScoreOpts {
    at?: string; engine?: string; device?: string; source?: string; name?: string | null;
    by?: string | null; room?: string | null; anonymousName?: string;
}
async function addScore(gameId: string, player: string, score: number, opts: ScoreOpts = {}): Promise<string> {
    const db = await getDatabase();
    const id = crypto.randomUUID();
    await db.run(
        `INSERT INTO global_scores (
            id, global_game_id, player_id, submitted_by_user_id, iscored_username, score, submitted_at, origin_type,
            origin_game_room_id, submitted_from_room_id, submitted_by_anonymous_name, exclude_from_global, engine, device, source
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'game_room', ?, ?, ?, 0, ?, ?, ?)`,
        id, gameId, player, opts.by === undefined ? player : opts.by,
        opts.name === undefined ? `name-${player.slice(-2)}` : opts.name, score, opts.at ?? NOW.toISOString(),
        opts.room ?? null, opts.room ?? null, opts.anonymousName ?? null,
        opts.engine ?? 'vpx', opts.device ?? 'pc', opts.source ?? 'community',
    );
    return id;
}

async function addProfile(id: string, username: string | null, displayName: string | null = null) {
    const db = await getDatabase();
    await db.run('INSERT INTO user_profiles (discord_user_id, username, display_name) VALUES (?, ?, ?)', id, username, displayName);
}

/** What a desktop Witness sends for a game on the table's own settings (`witness-integrity.test.ts`). */
const STOCK = {
    set: 0, set_name: null, flippers: false, stock: true, difficulty: 0.56, difficulty_override: null,
    slope: 6.2, nudge: 0.0008, legacy_nudge: false, nudge_filter: false, nudge_sensitivity: null,
    accel: true, accel_gain_x: 115, accel_gain_y: 115, accel_max_x: 100, accel_max_y: 100, accel_velocity: false,
    tilt_sens: 500, tilt_sens_set: true, options: {}, overrides: [], table_ini: true,
};
const OWN_PHYSICS = { ...STOCK, set: 3, set_name: 'Mine', stock: false };
const BUILD = {
    vpx: { version: '10.8.0.2078', known: null, family: 'official' },
    vpinmame: { version: '3, 7, 0, 222', known: null, family: 'official' },
    cheat: false,
};
async function addEvidence(scoreId: string, opts: { ini?: unknown; none?: boolean; verdict?: string } = {}) {
    const db = await getDatabase();
    await db.run(
        `INSERT INTO witness_evidence (device_id, canonical_user_id, outcome, global_score_id, table_name, score, played_at, vps_game, ini, build, verdict)
         VALUES ('device', ?, 'global', ?, 'Table', 1, ?, ?, ?, ?, ?)`,
        ME, scoreId, NOW.toISOString(),
        opts.none ? null : 'vps-game', opts.none ? null : JSON.stringify(opts.ini ?? STOCK),
        opts.none ? null : JSON.stringify(BUILD), opts.verdict ?? null,
    );
}
const DESKTOP: ScoreOpts = { source: 'vpx', device: 'pc' };
const CABINET: ScoreOpts = { source: 'vpx', device: 'atgames' };

describe('the formula', () => {
    it('pays first place in a field of one 10, of ten 100, and last place something', () => {
        expect(arcaidPoints(1, 1).points).toBe(10);
        expect(arcaidPoints(1, 5).points).toBe(50);
        expect(arcaidPoints(1, 10).points).toBe(100);
        expect(arcaidPoints(1, 40).points).toBe(100);
        expect(arcaidPoints(40, 40).points).toBe(3);
        // The plan's own example.
        expect(arcaidPoints(3, 12)).toEqual({ level_or_behind: 10, divisor: 12, points: 83 });
    });

    it('gives equal totals one place and skips the next', () => {
        expect(standingPlaces([{ points: 90 }, { points: 80 }, { points: 80 }, { points: 10 }])).toEqual([1, 2, 2, 4]);
    });
});

describe('GET /global/standings', () => {
    it('adds up the points of every table, and equal scores share a rank', async () => {
        const [a, b] = [await makeGame('Attack from Mars'), await makeGame('Medieval Madness')];
        await addScore(a, ME, 500);
        await addScore(a, ME, 200); // only the best counts, and only one line in the field
        await addScore(a, LEON, 500);
        await addScore(a, PETE, 100);
        await addScore(b, PETE, 900);
        const body = await get('');
        // Attack from Mars: field 3, so 30 / 30 / 10. Medieval Madness: field 1, 10.
        expect(lines(body)).toEqual([[1, 'name-01', 30], [1, 'name-02', 30], [3, 'name-03', 20]]);
        expect(body.data[2]).toMatchObject({ tables_counted: 2, tables_played: 2 });
        expect(body).toMatchObject({ view: 'all', window: 'all', slice: 'everyone', category: null, total: 3, me: null });
    });

    it('counts a player’s best 20 tables and no more', async () => {
        for (let i = 0; i < POINTS_BEST_TABLES + 2; i++) await addScore(await makeGame(`Table ${i}`), ME, 100);
        const row = (await get('')).data[0];
        expect(row).toMatchObject({ points: 200, tables_counted: 20, tables_played: 22 });
        const breakdown = await get(`/players/${ME}`);
        expect(breakdown.tables).toHaveLength(22);
        expect(breakdown.tables.filter((t: any) => t.counts)).toHaveLength(20);
        expect(breakdown.tables.filter((t: any) => t.counts).reduce((sum: number, t: any) => sum + t.points, 0)).toBe(row.points);
    });

    it('ranks the same table once per category, and a category filters the tables', async () => {
        const g = await makeGame('Attack from Mars');
        await addScore(g, ME, 500, { engine: 'vpx' });
        await addScore(g, ME, 900, { engine: 'real', device: 'real' });
        await addScore(g, LEON, 700, { engine: 'vpx' });
        expect(await pointsOf(ME)).toBe(20); // 2nd of 2 (10) and 1st of 1 (10)
        expect(await pointsOf(ME, '?category=simulation')).toBe(10);
        expect(lines(await get('?category=real'))).toEqual([[1, 'name-01', 10]]);
        expect((await get('?category=nonsense')).category).toBeNull();
    });

    it('counts a name with no account in the field, as the table board does, and gives it no points', async () => {
        const g = await makeGame('Attack from Mars');
        await addScore(g, 'ANON', 900, { by: null, name: 'Guest' });
        await addScore(g, 'iscored:Bob', 800, { by: null, name: 'Bob' });
        await addScore(g, ME, 500);
        expect(lines(await get(''))).toEqual([[1, 'name-01', 10]]);
        const [table] = (await get(`/players/${ME}`)).tables;
        expect(table).toMatchObject({ rank: 3, field: 3, points: 10 });
        const board = (await request(app).get(`/api/global/scoreboard/${g}`)).body;
        expect(board.total ?? board.data.length).toBe(3);
    });

    it('leaves out what the Global Scoreboard leaves out', async () => {
        await addScore(await makeGame('Waiting', { status: 'pending' }), ME, 1);
        const g = await makeGame('Listed');
        const db = await getDatabase();
        for (const column of ['deleted_at', 'orphaned_at', 'exclude_from_global']) {
            const id = await addScore(g, ME, 5);
            await db.run(`UPDATE global_scores SET ${column} = ${column === 'exclude_from_global' ? 1 : "'2026-12-01'"} WHERE id = ?`, id);
        }
        expect((await get('')).data).toEqual([]);
    });

    it('answers for the window it is asked for, and a new month starts empty', async () => {
        const g = await makeGame('Attack from Mars');
        await addScore(g, ME, 500, { at: '2026-12-01 00:00:00' });
        await addScore(g, LEON, 900, { at: '2026-11-30T23:59:59.999Z' });
        await addScore(g, PETE, 100, { at: '2025-12-31T23:59:59.000Z' });
        expect(lines(await get('?window=month'))).toEqual([[1, 'name-01', 10]]);
        expect(lines(await get('?window=year'))).toEqual([[1, 'name-02', 20], [2, 'name-01', 10]]);
        expect((await get('?window=decade')).total).toBe(3);
        // Nothing is written at midnight, so only the dates in the key can tell the months apart.
        vi.setSystemTime(new Date('2027-01-01T00:00:00.000Z'));
        expect((await get('?window=month')).data).toEqual([]);
        expect((await get('?window=year')).data).toEqual([]);
        expect((await get('')).total).toBe(3);
    });

    it('narrows to the people you follow and numbers them again, never re-scoring them', async () => {
        const g = await makeGame('Attack from Mars');
        for (const [id, score] of [[STRANGER, 900], [LEON, 800], [PETE, 700], [ME, 600]] as const) {
            await addProfile(id, `user-${id.slice(-1)}`);
            await addScore(g, id, score);
        }
        await FriendsService.addFriendById(ME, LEON);
        const friends = await get('?slice=friends', ME);
        expect(lines(friends)).toEqual([[1, 'user-2', 30], [2, 'user-1', 10]]);
        expect(friends.me).toMatchObject({ place: 2, points: 10, is_me: true });
        // The next caller gets everyone, and a visitor cannot ask for friends.
        expect((await get('?slice=friends'))).toMatchObject({ slice: 'everyone', total: 4, me: null });
    });

    it('pages, and always says where the viewer stands', async () => {
        const g = await makeGame('Attack from Mars');
        for (const [id, score] of [[LEON, 900], [PETE, 800], [ME, 700]] as const) await addScore(g, id, score);
        const first = await get('?limit=1', ME);
        expect(first).toMatchObject({ total: 3, hasMore: true });
        expect(first.data.map((r: any) => r.is_me)).toEqual([false]);
        expect(first.me).toMatchObject({ user_id: ME, place: 3, points: 10 });
        expect(lines(await get('?limit=2&offset=2'))).toEqual([[3, 'name-01', 10]]);
        expect((await get('?limit=abc&offset=-4')).limit).toBe(50);
    });

    it('names players at read and never sends an id as a name', async () => {
        const g = await makeGame('Attack from Mars');
        await addProfile(ME, 'leon_discord', 'Leon');
        await addScore(g, ME, 900);
        await addScore(g, PETE, 800, { name: PETE });
        await addScore(g, STRANGER, 700, { name: `atgames:99` });
        expect((await get('')).data.map((r: any) => r.name)).toEqual(['Leon', 'A player', 'A player']);
        const db = await getDatabase();
        const cached = await db.all<Array<{ players: string }>>('SELECT players FROM global_standings_cache');
        expect(cached.map(c => c.players).join()).not.toMatch(/Leon|leon_discord/);
        // A rename needs no new compute.
        await db.run("UPDATE user_profiles SET display_name = 'Leona' WHERE discord_user_id = ?", ME);
        expect((await get('')).data[0].name).toBe('Leona');
    });
});

describe('Witness only', () => {
    it('keeps machine scores that pass the Arcaid standard, and nothing else', async () => {
        const g = await makeGame('Attack from Mars');
        await addScore(g, STRANGER, 999, { source: 'community' });
        await addScore(g, LEON, 900, CABINET);
        await addScore(g, PETE, 800, { source: 'atgames', device: 'atgames' });
        await addEvidence(await addScore(g, ME, 700, DESKTOP));
        expect(lines(await get('?view=witness'))).toEqual([[1, 'name-02', 30], [2, 'name-03', 20], [3, 'name-01', 10]]);
        expect((await get('')).total).toBe(4);
    });

    it('does not count a desktop score whose settings never arrived (R9)', async () => {
        const g = await makeGame('Attack from Mars');
        await addScore(g, ME, 700, DESKTOP);
        await addScore(g, LEON, 800, { source: 'vpx', device: 'vr_headset' });
        // A row that carries only the midnight clock is a row with no evidence.
        await addEvidence(await addScore(g, PETE, 600, DESKTOP), { none: true });
        expect((await get('?view=witness')).data).toEqual([]);
        expect((await get('')).total).toBe(3);
    });

    it('lets a lower score that passes count when a higher one does not', async () => {
        const g = await makeGame('Attack from Mars');
        await addEvidence(await addScore(g, ME, 900, DESKTOP), { ini: OWN_PHYSICS });
        await addEvidence(await addScore(g, ME, 400, DESKTOP));
        await addScore(g, LEON, 500, CABINET);
        expect(lines(await get('?view=witness'))).toEqual([[1, 'name-02', 20], [2, 'name-01', 10]]);
        expect(lines(await get(''))).toEqual([[1, 'name-01', 20], [2, 'name-02', 10]]);
        const [table] = (await get(`/players/${ME}?view=witness`)).tables;
        expect(table).toMatchObject({ score: 400, rank: 2, field: 2 });
    });

    it('never reads the verdict a tournament stored', async () => {
        const g = await makeGame('Attack from Mars');
        await addEvidence(await addScore(g, ME, 900, DESKTOP), { verdict: 'flagged' });
        await addEvidence(await addScore(g, LEON, 800, DESKTOP), { ini: OWN_PHYSICS, verdict: 'pass' });
        expect(lines(await get('?view=witness'))).toEqual([[1, 'name-01', 10]]);
    });

    it('tells only the player which of their scores were left out, and why', async () => {
        const g = await makeGame('Attack from Mars');
        await addEvidence(await addScore(g, ME, 900, DESKTOP), { ini: OWN_PHYSICS });
        await addScore(await makeGame('Medieval Madness'), ME, 300, DESKTOP);
        await addScore(await makeGame('Typed in'), ME, 300);
        const mine = await get(`/players/${ME}?view=witness`, ME);
        expect(mine.standing).toBeNull();
        expect(mine.not_verified.map((s: any) => [s.name, s.score]).sort()).toEqual([['Attack from Mars', 900], ['Medieval Madness', 300]]);
        for (const s of mine.not_verified) expect(s.reasons.length).toBeGreaterThan(0);
        expect(JSON.stringify(mine)).not.toMatch(/cheat/i);
        expect(await get(`/players/${ME}?view=witness`, LEON)).not.toHaveProperty('not_verified');
        expect(await get(`/players/${ME}?view=witness`)).not.toHaveProperty('not_verified');
        expect(await get(`/players/${ME}`, ME)).not.toHaveProperty('not_verified');
    });
});

describe('GET /global/standings/players/:id', () => {
    it('is a 404 for an id that is nobody’s account', async () => {
        for (const id of ['555', 'iscored:Bob', 'SYSTEM']) {
            expect((await request(app).get(`/api/global/standings/players/${encodeURIComponent(id)}`)).status).toBe(404);
        }
    });

    it('shows no standing and no tables to a player with no scores in the window', async () => {
        await addProfile(ME, 'leon');
        expect(await get(`/players/${ME}?window=month`)).toMatchObject({ player: { name: 'leon' }, standing: null, tables: [] });
    });
});

describe('the cache follows every writer', () => {
    /** Reads (which fills the cache), runs the write, and reads again. */
    async function around(write: () => Promise<unknown>, id = ME): Promise<[number | null, number | null]> {
        const before = await pointsOf(id);
        const db = await getDatabase();
        expect((await db.get('SELECT COUNT(*) AS n FROM global_standings_cache')).n).toBeGreaterThan(0);
        await write();
        return [before, await pointsOf(id)];
    }
    let game: string;
    let mine: string;
    beforeEach(async () => {
        game = await makeGame('Attack from Mars');
        mine = await addScore(game, ME, 500);
        await addScore(game, LEON, 400);
    });

    it('is read, not recomputed, while nothing changes', async () => {
        await get('');
        const db = await getDatabase();
        await db.run(`UPDATE global_standings_cache SET players = '[]' WHERE view = 'all' AND category = 'all'`);
        expect((await get('')).data).toEqual([]);
    });

    it('a new score', async () => {
        expect(await around(() => GlobalScoreService.submit({
            globalGameId: game, playerId: PETE, submittedByUserId: PETE, iscoredUsername: 'pete', score: 900, originType: 'global', engine: 'vpx', device: 'pc',
        } as any))).toEqual([20, 20]);
        expect((await get('')).total).toBe(3);
        expect(await pointsOf(PETE)).toBe(30);
    });
    it('a soft delete and its restore', async () => {
        expect(await around(() => GlobalScoreService.softDelete(mine, 'admin', 'test'))).toEqual([20, null]);
        expect(await around(() => GlobalScoreService.restore(mine))).toEqual([null, 20]);
    });
    it('a hard delete', async () => {
        expect(await around(() => GlobalScoreService.hardDelete(mine))).toEqual([20, null]);
    });
    it('the player’s own sharing switch', async () => {
        expect(await around(() => GlobalScoreService.setShareToGlobal({ scoreId: mine, viewerId: ME, share: false }))).toEqual([20, null]);
    });
    it('a score correction', async () => {
        const roomId = await createTestRoom();
        const db = await getDatabase();
        await db.run('UPDATE global_scores SET origin_game_room_id = ? WHERE id = ?', roomId, mine);
        const { lastID } = await db.run(
            `INSERT INTO score_history (game_name, game_room_id, iscored_username, discord_user_id, submitted_by_user_id, score, source)
             VALUES ('Attack from Mars', ?, 'name-01', ?, ?, 500, 'community')`, roomId, ME, ME);
        expect(await around(async () => {
            const row = await ScoreHistoryService.getDeletableRow(lastID!);
            await ScoreHistoryService.correctScore(row!, 100, 'admin');
        })).toEqual([20, 10]);
    });
    it('a catalogue merge', async () => {
        const other = await makeGame('Attack From Mars (copy)');
        await addScore(other, ME, 100);
        expect(await around(() => GlobalGameService.merge(game, other))).toEqual([30, 20]);
    });
    it('a catalogue delete, and a game taken off the scoreboard', async () => {
        const db = await getDatabase();
        expect(await around(() => db.run(`UPDATE global_games SET status = 'rejected' WHERE id = ?`, game))).toEqual([20, null]);
        expect(await around(() => db.run(`UPDATE global_games SET status = 'approved' WHERE id = ?`, game))).toEqual([null, 20]);
        expect(await around(() => GlobalGameService.delete(game))).toEqual([20, null]);
    });
    it('an anonymous merge and its reversal', async () => {
        const roomId = await createTestRoom();
        await addScore(game, 'ANON', 900, { by: null, name: 'Nick', room: roomId, anonymousName: 'Nick' });
        const anonymousIdentityId = await AnonymousIdentityService.upsert({ roomId, guildId: null, serverNickname: 'Nick' });
        let mergeId = 0;
        expect(await around(async () => {
            const { previewHash } = await MergeService.previewMerge(roomId, anonymousIdentityId, PETE);
            mergeId = (await MergeService.recordMerge({
                roomId, anonymousIdentityId, targetDiscordUserId: PETE, adminDiscordUserId: 'admin', previewHash,
            })).mergeId;
        }, PETE)).toEqual([null, 30]);
        expect(await around(() => MergeService.reverseMerge({ mergeId, reversalAdminId: 'admin' }), PETE)).toEqual([30, null]);
    });
    it('linking a second login, whose scores become one player’s', async () => {
        const google = 'google:abc';
        await addScore(await makeGame('Medieval Madness'), google, 100);
        expect(await around(() => IdentityLinkService.createLink(google, ME))).toEqual([20, 30]);
        expect((await get('')).data.map((r: any) => r.user_id)).not.toContain(google);
    });
    it('an account deletion', async () => {
        await addProfile(ME, 'leon');
        expect(await around(() => AccountDeletionService.anonymizeUser(ME, { hardDeletePhotos: false } as any))).toEqual([20, null]);
        // Their score stays on the table's board, so it stays in the field.
        expect((await get(`/players/${LEON}`)).tables[0]).toMatchObject({ rank: 2, field: 2 });
    });
    it('evidence that arrives after its score', async () => {
        const id = await addScore(game, PETE, 900, DESKTOP);
        expect(await pointsOf(PETE, '?view=witness')).toBeNull();
        await addEvidence(id);
        expect(await pointsOf(PETE, '?view=witness')).toBe(10);
    });
    it('a write that is rolled back leaves nothing of itself behind', async () => {
        const db = await getDatabase();
        await db.exec('BEGIN');
        await db.run('DELETE FROM global_scores WHERE id = ?', mine);
        expect(await pointsOf(ME)).toBeNull(); // the one shared connection sees inside the transaction
        await db.exec('ROLLBACK');
        expect(await pointsOf(ME)).toBe(20);
    });
    it('a write that lands during a compute', async () => {
        const slow = get('');
        await GlobalScoreService.softDelete(mine, 'admin', 'test');
        await slow;
        expect(await pointsOf(ME)).toBeNull();
    });
    it('a boot, so a release with other rules starts clean', async () => {
        await get('');
        const db = await getDatabase();
        await installStandingsStamp(db);
        expect((await db.get('SELECT COUNT(*) AS n FROM global_standings_cache')).n).toBe(0);
    });
});
