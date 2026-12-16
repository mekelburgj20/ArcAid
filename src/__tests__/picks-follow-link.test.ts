import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import crypto from 'crypto';
import { setupTestDb, createTestRoom, createTestTournament, createTestGame, createTestSubmission, seedCatalogueGames } from './helpers.js';
import { ID_LIKE, NOT_A_PERSON, schema, seedEverywhere, whereFound } from './schemaIds.js';
import { getDatabase } from '../database/database.js';
import { picksFollowLink } from '../database/migrations/picksFollowLink.js';
import { signToken } from '../api/auth.js';
import { CooldownOverrideService } from '../services/CooldownOverrideService.js';
import { IdentityLinkService } from '../services/IdentityLinkService.js';
import { PickDispositionService } from '../services/PickDispositionService.js';
import { PICK_QUEUE_MAX, checkPickQueueEligibility, getPlayerQueue } from '../services/PickQueueService.js';
import { resolveUserLabels } from '../services/PlayerProfileResolver.js';

/**
 * A53 - a player who picked tables under a Google login and linked it to
 * Discord later: the queue and everything around it is the linked account's.
 */
const GOOGLE = 'google:100000000000000000001';
const ME = '123456789012345678';
const ANN = '222222222222222222';

const run = async (sql: string, ...params: unknown[]) => (await getDatabase()).run(sql, ...params);
const all = async (sql: string, ...params: unknown[]) => (await getDatabase()).all(sql, ...params);
const link = () => IdentityLinkService.createLink(GOOGLE, ME);

let roomId: string;
let tournamentId: string;

async function queue(player: string, name: string, order: number, more: Record<string, unknown> = {}): Promise<string> {
    const row: Record<string, unknown> = {
        id: crypto.randomUUID(), tournament_id: tournamentId, game_room_id: roomId, name, status: 'QUEUED',
        picker_discord_id: player, queue_order: order, ...more,
    };
    await run(`INSERT INTO games (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`, ...Object.values(row));
    return row.id as string;
}
const stored = (player: string) => all(
    `SELECT name, queue_order AS n FROM games WHERE tournament_id = ? AND picker_discord_id = ? AND status = 'QUEUED' AND name != '[Pending Pick]' ORDER BY queue_order`,
    tournamentId, player);
const askedFor = (gameId: string, name: string, player: string, status = 'pending') => run(
    `INSERT INTO cooldown_override_requests (id, game_room_id, tournament_id, game_id, game_name, requester_user_id, days_remaining_at_request, status, requested_at)
     VALUES (?, ?, ?, ?, ?, ?, 5, ?, ?)`, `${player}-${name}`, roomId, tournamentId, gameId, name, player, status, new Date().toISOString());

beforeEach(async () => {
    await setupTestDb();
    roomId = await createTestRoom();
    tournamentId = await createTestTournament(roomId);
});

describe('two queues become one', () => {
    it('puts the Discord account\'s picks first, in their order, and numbers them 1 to N', async () => {
        await queue(GOOGLE, 'Taxi', 1);
        await queue(GOOGLE, 'Firepower', 2);
        await queue(ME, 'Gorgar', 2);
        await queue(ME, 'Xenon', 1);
        await queue(ANN, 'Taxi', 1);
        await link();
        expect(await stored(ME)).toEqual([{ name: 'Xenon', n: 1 }, { name: 'Gorgar', n: 2 }, { name: 'Taxi', n: 3 }, { name: 'Firepower', n: 4 }]);
        expect(await stored(GOOGLE)).toEqual([]);
        expect(await stored(ANN)).toEqual([{ name: 'Taxi', n: 1 }]);
    });

    it('joins a game queued under both, and keeps its hold, its exception, its table and its request', async () => {
        const kept = await queue(ME, 'Firepower', 2);
        await queue(ME, 'Xenon', 1);
        const gone = await queue(GOOGLE, 'FIREPOWER', 1, {
            queue_held_at: '2026-12-01T00:00:00.000Z', queue_wait_chosen: 1, cooldown_override_granted_at: '2026-12-02T00:00:00.000Z',
            global_game_id: 'gg-fire', picked_vps_table_id: 'vps-1',
        });
        await askedFor(gone, 'FIREPOWER', GOOGLE, 'approved');
        await link();
        expect(await stored(ME)).toEqual([{ name: 'Xenon', n: 1 }, { name: 'Firepower', n: 2 }]);
        expect(await all('SELECT * FROM games WHERE id = ?', kept)).toMatchObject([{
            queue_held_at: '2026-12-01T00:00:00.000Z', queue_wait_chosen: 1, cooldown_override_granted_at: '2026-12-02T00:00:00.000Z',
            global_game_id: 'gg-fire', picked_vps_table_id: 'vps-1',
        }]);
        expect(await all('SELECT game_id, game_name, requester_user_id FROM cooldown_override_requests'))
            .toEqual([{ game_id: kept, game_name: 'Firepower', requester_user_id: ME }]);
        expect(await all('SELECT id FROM games WHERE id = ?', gone)).toEqual([]);
    });

    it('asked for under both: one request stays open, the other closes', async () => {
        await run('UPDATE tournaments SET cooldown_overrides_enabled = 1, eligibility_days = 10 WHERE id = ?', tournamentId);
        const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
        await createTestGame(tournamentId, { name: 'Firepower', status: 'COMPLETED', startDate: day(3), endDate: day(2) });
        const held = { queue_held_at: day(1) };
        const kept = await queue(ME, 'Firepower', 1, held);
        await askedFor(kept, 'Firepower', ME);
        await askedFor(await queue(GOOGLE, 'Firepower', 1, held), 'Firepower', GOOGLE);
        await link();
        await CooldownOverrideService.settle();
        expect(await all('SELECT id, game_id, status, close_reason FROM cooldown_override_requests ORDER BY status')).toEqual([
            { id: `${GOOGLE}-Firepower`, game_id: null, status: 'expired', close_reason: 'left_queue' },
            { id: `${ME}-Firepower`, game_id: kept, status: 'pending', close_reason: null },
        ]);
    });

    it('keeps two different games of one name, and a pick that has scores on it', async () => {
        await queue(ME, 'Star Trek', 1, { global_game_id: 'gg-1979' });
        await queue(GOOGLE, 'Star Trek', 1, { global_game_id: 'gg-2013' });
        await queue(ME, 'Taxi', 2);
        await createTestSubmission(await queue(GOOGLE, 'Taxi', 2), { username: 'Ann' });
        await link();
        expect((await stored(ME)).map(r => r.name)).toEqual(['Star Trek', 'Taxi', 'Star Trek', 'Taxi']);
    });

    it('over the limit: every pick stays, and only a new one is refused', async () => {
        const mine = Array.from({ length: 20 }, (_, i) => `Mine ${i + 1}`);
        const theirs = Array.from({ length: 20 }, (_, i) => `Theirs ${i + 1}`);
        for (const [i, n] of mine.entries()) await queue(ME, n, i + 1);
        for (const [i, n] of theirs.entries()) await queue(GOOGLE, n, i + 1);
        await seedCatalogueGames('One More');
        await link();
        const both = await getPlayerQueue(tournamentId, ME);
        expect(both.length).toBeGreaterThan(PICK_QUEUE_MAX);
        expect(both.map(r => r.name)).toEqual([...mine, ...theirs]);
        expect(await checkPickQueueEligibility({ roomId, tournamentId, gameName: 'One More', forUserId: ME })).toMatchObject({ ok: false, reason: 'QUEUE_FULL' });
    });

    it('an open pick under each login is two wins: both stay open', async () => {
        const open = { name: '[Pending Pick]', picker_type: 'WINNER', picker_designated_at: '2026-12-10T00:00:00.000Z', queue_order: null };
        const ids = [await queue(ME, '', 0, open), await queue(GOOGLE, '', 0, open)];
        await link();
        expect((await all(`SELECT id, picker_designated_at AS at FROM games WHERE name = '[Pending Pick]' AND picker_discord_id = ?`, ME))
            .map(r => r.id).sort()).toEqual(ids.sort());
    });

    it('the runs they picked stay theirs too, and a second link changes nothing', async () => {
        const id = await createTestGame(tournamentId, { name: 'Old Pick', status: 'COMPLETED' });
        await run('UPDATE games SET picker_discord_id = ? WHERE id = ?', GOOGLE, id);
        await queue(GOOGLE, 'Taxi', 1);
        await queue(ME, 'Taxi', 1);
        await link();
        const dump = async () => JSON.stringify(await all('SELECT * FROM games ORDER BY id'));
        const after = await dump();
        expect(await all('SELECT picker_discord_id AS p FROM games')).toEqual([{ p: ME }, { p: ME }]);
        await link();
        expect(await dump()).toBe(after);
        await IdentityLinkService.deleteLink(GOOGLE);
        expect(await dump()).toBe(after);
    });
});

describe('"If I win next"', () => {
    const choice = async (player: string) => {
        const row = await PickDispositionService.get(tournamentId, player);
        return row ? [row.disposition, row.nominee_discord_id] : null;
    };

    it('comes along, but not over the Discord account\'s own choice', async () => {
        await PickDispositionService.set(tournamentId, GOOGLE, 'forfeit');
        const other = await createTestTournament(roomId, { name: 'Other' });
        await PickDispositionService.set(other, GOOGLE, 'forfeit');
        await PickDispositionService.set(other, ME, 'auto');
        await PickDispositionService.set(other, ANN, 'nominate', GOOGLE);
        await link();
        expect(await choice(ME)).toEqual(['forfeit', null]);
        expect((await PickDispositionService.get(other, ME))!.disposition).toBe('auto');
        expect((await PickDispositionService.get(other, ANN))!.nominee_discord_id).toBe(ME);
        expect(await all('SELECT 1 FROM picker_dispositions WHERE discord_user_id = ?', GOOGLE)).toEqual([]);
    });

    it('a pick given to their own other login is simply their pick', async () => {
        await PickDispositionService.set(tournamentId, ME, 'nominate', GOOGLE);
        await link();
        expect(await choice(ME)).toBeNull();
    });
});

describe('votes, reminders and the log', () => {
    async function poll(status: string): Promise<string> {
        const id = crypto.randomUUID();
        await run(
            `INSERT INTO season_polls (id, tournament_id, slot_no, status, opens_at, closes_at) VALUES (?, ?, (SELECT COUNT(*) + 1 FROM season_polls), ?, ?, ?)`,
            id, tournamentId, status, '2026-12-01T00:00:00.000Z', '2026-12-20T00:00:00.000Z');
        return id;
    }
    const vote = (pollId: string, player: string, position: number, source: string, at: string) => run(
        'INSERT INTO season_poll_votes (poll_id, user_id, position, source, voted_at) VALUES (?, ?, ?, ?, ?)', pollId, player, position, source, at);
    const votes = (pollId: string) => all('SELECT user_id AS who, position AS n FROM season_poll_votes WHERE poll_id = ? ORDER BY user_id', pollId);

    it('one vote in an open poll: a vote here beats a Discord one, then the later one counts', async () => {
        const [alone, web, later, earlier] = [await poll('open'), await poll('open'), await poll('open'), await poll('open')];
        await vote(alone, GOOGLE, 3, 'web', '2026-12-02 10:00:00');
        await vote(web, ME, 1, 'discord', '2026-12-05 10:00:00');
        await vote(web, GOOGLE, 2, 'web', '2026-12-02 10:00:00');
        await vote(later, ME, 1, 'web', '2026-12-02 10:00:00');
        await vote(later, GOOGLE, 2, 'web', '2026-12-03 10:00:00');
        await vote(earlier, ME, 1, 'web', '2026-12-03 10:00:00');
        await vote(earlier, GOOGLE, 2, 'web', '2026-12-02 10:00:00');
        await link();
        expect(await votes(alone)).toEqual([{ who: ME, n: 3 }]);
        expect(await votes(web)).toEqual([{ who: ME, n: 2 }]);
        expect(await votes(later)).toEqual([{ who: ME, n: 2 }]);
        expect(await votes(earlier)).toEqual([{ who: ME, n: 1 }]);
    });

    it('a decided poll keeps its count, and the second vote still has a name', async () => {
        const done = await poll('resolved');
        await vote(done, ME, 1, 'web', '2026-12-02 10:00:00');
        await vote(done, GOOGLE, 2, 'web', '2026-12-03 10:00:00');
        await run(`INSERT INTO user_profiles (discord_user_id, username, display_name) VALUES (?, 'me', 'Tiltmaster')`, ME);
        await link();
        expect(await votes(done)).toEqual([{ who: ME, n: 1 }, { who: GOOGLE, n: 2 }]);
        expect(await resolveUserLabels([GOOGLE, 'google:999'])).toEqual({ [GOOGLE]: 'Tiltmaster' });
    });

    it('a reminder already sent is not sent again', async () => {
        for (const [who, at] of [[GOOGLE, '2026-12-09'], [ME, '2026-12-01']]) {
            await run(`INSERT INTO rotation_nudges (tournament_id, discord_user_id, rotation_key) VALUES (?, ?, 'tonight')`, tournamentId, who);
            await run(`INSERT INTO queue_low_nudges (user_id, tournament_id, last_count, sent_at) VALUES (?, ?, 2, ?)`, who, tournamentId, at);
            await run(`INSERT INTO engagement_reminders (user_id, kind, dedupe_key) VALUES (?, 'halfway', 'g1')`, who);
            await run(`INSERT INTO podium_sightings (game_id, user_id, last_on_podium_at) VALUES ('g1', ?, ?)`, who, at);
        }
        await run(`INSERT INTO engagement_reminders (user_id, kind, dedupe_key) VALUES (?, 'halfway', 'g2')`, GOOGLE);
        await link();
        expect(await all('SELECT discord_user_id AS who FROM rotation_nudges')).toEqual([{ who: ME }]);
        expect(await all('SELECT user_id AS who FROM queue_low_nudges')).toEqual([{ who: ME }]);
        expect(await all('SELECT user_id AS who, dedupe_key AS k FROM engagement_reminders ORDER BY k')).toEqual([{ who: ME, k: 'g1' }, { who: ME, k: 'g2' }]);
        expect(await all('SELECT user_id AS who, last_on_podium_at AS at FROM podium_sightings')).toEqual([{ who: ME, at: '2026-12-09' }]);
    });

    it('the rotation log names the linked account', async () => {
        await run(
            `INSERT INTO rotation_events (game_room_id, tournament_id, event_type, actor, queue_owner, details) VALUES (?, ?, 'game_activated', ?, ?, ?)`,
            roomId, tournamentId, `player:${GOOGLE}`, GOOGLE,
            JSON.stringify({ picker: GOOGLE, by: `admin:${GOOGLE}`, autoPick: { contributors: [ANN, GOOGLE] }, other: `${GOOGLE}9` }));
        await link();
        const [row] = await all('SELECT actor, queue_owner, details FROM rotation_events');
        expect(row).toMatchObject({ actor: `player:${ME}`, queue_owner: ME });
        expect(JSON.parse(row.details)).toEqual({ picker: ME, by: `admin:${ME}`, autoPick: { contributors: [ANN, ME] }, other: `${GOOGLE}9` });
    });
});

/** A browser keeps its Google token for up to a day after the link. */
it('a browser still signed in with the Google login works on the linked account\'s queue', async () => {
    await run('UPDATE tournaments SET winner_picks = 1 WHERE id = ?', tournamentId);
    await seedCatalogueGames('One More');
    for (let i = 1; i <= 25; i++) await queue(i % 2 ? GOOGLE : ME, `Game ${i}`, i);
    await link();
    const app = express();
    app.use(express.json());
    const { default: roomsRouter } = await import('../api/routes/rooms.js');
    app.use('/api/rooms', roomsRouter);
    const auth = `Bearer ${signToken({ role: 'player', gameRoomIds: [], discordId: GOOGLE, username: 'Tester' } as never)}`;

    const status = await request(app).get(`/api/rooms/${roomId}/pick-status`).set('Authorization', auth);
    expect(status.body.queuedGames).toHaveLength(25);
    const ids = status.body.queuedGames.map((g: { id: string }) => g.id).reverse();
    const put = await request(app).put(`/api/rooms/${roomId}/queue/reorder`).set('Authorization', auth).send({ gameIds: ids });
    expect(put.status).toBe(200);
    expect((await getPlayerQueue(tournamentId, ME)).map(g => g.id)).toEqual(ids);

    const picked = await request(app).post(`/api/rooms/${roomId}/pick-game`).set('Authorization', auth).send({ tournamentId, gameName: 'One More' });
    expect(picked.status).toBe(200);
    expect(await stored(GOOGLE)).toEqual([]);
    expect((await stored(ME)).map(r => r.name)).toContain('One More');
});

describe('migration 269', () => {
    const migrate = async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        try {
            await picksFollowLink(await getDatabase() as never);
            return String(log.mock.calls.find(c => String(c[0]).includes('[migration] 269'))?.[0]);
        } finally { log.mockRestore(); }
    };
    const linked = (login: string, account: string) =>
        run('INSERT INTO user_identity_links (provider_user_id, canonical_user_id) VALUES (?, ?)', login, account);

    it('repairs older links, says so without naming anyone, and a second run changes nothing', async () => {
        await queue(GOOGLE, 'Taxi', 1);
        await queue(GOOGLE, 'Xenon', 2);
        await queue(ME, 'Taxi', 1);
        await linked(GOOGLE, ME);
        expect(await migrate()).toBe('[migration] 269: 1 linked Google logins; 1 pick records moved to the linked account, 1 picks queued under both joined.');
        expect(await stored(ME)).toEqual([{ name: 'Taxi', n: 1 }, { name: 'Xenon', n: 2 }]);
        expect(await migrate()).toMatch(/; 0 pick records .* 0 picks/);
    });

    it('leaves a login that is not linked, and a link that does not end at a Discord account, alone', async () => {
        await queue(GOOGLE, 'Taxi', 1);
        expect(await migrate()).toMatch(/: 0 linked/);
        await linked(GOOGLE, 'google:2');
        await linked('google:3', '333333333333333333');
        await linked('333333333333333333', ME);
        expect(await migrate()).toMatch(/: 0 linked/);
        expect(await stored(GOOGLE)).toEqual([{ name: 'Taxi', n: 1 }]);
    });

    it('is recorded on a fresh database', async () => {
        expect(await all(`SELECT name FROM schema_migrations WHERE name = '269_picks_follow_link'`)).toHaveLength(1);
    });
});

/** Every pick table of the MIGRATED schema: a new player column fails here until `PickAccountLinkService` moves it. */
describe('every player id in a pick table', () => {
    const pickColumns = async () => (await schema()).filter(c => /^games$|pick|queue|rotation|nudge|reminder|podium|poll|cooldown/.test(c.table));
    const isId = (key: string) => ID_LIKE.test(key.split('.')[1]!) && !(key in NOT_A_PERSON);

    it('the Google login is gone from all of them', async () => {
        const columns = await pickColumns();
        const seeded = await seedEverywhere(columns, [ANN, GOOGLE], isId);
        expect(seeded).toEqual(expect.arrayContaining([
            'games.picker_discord_id', 'picker_dispositions.nominee_discord_id', 'season_poll_votes.user_id', 'cooldown_override_requests.requester_user_id',
        ]));
        await link();
        expect(await whereFound(columns, [GOOGLE]), 'add these to PickAccountLinkService').toEqual([]);
        expect((await whereFound(columns, [ME])).sort()).toEqual([...seeded].sort());
        expect((await whereFound(columns, [ANN])).sort()).toEqual([...seeded].sort());
    });
});
