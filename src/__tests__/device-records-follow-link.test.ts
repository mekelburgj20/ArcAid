import { describe, it, expect, beforeEach, vi } from 'vitest';
import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import { setupTestDb, createTestRoom, seedCatalogueGames } from './helpers.js';
import { ID_LIKE, NOT_A_PERSON, schema, seedEverywhere, whereFound } from './schemaIds.js';
import { getDatabase } from '../database/database.js';
import { signToken } from '../api/auth.js';
import { ActivityLogService } from '../services/ActivityLogService.js';
import { AutoScoreSuppressionService } from '../services/AutoScoreSuppressionService.js';
import { EventLobbyService } from '../services/EventLobbyService.js';
import { EventService } from '../services/EventService.js';
import { IdentityLinkService } from '../services/IdentityLinkService.js';
import { WitnessAdminViewService } from '../services/WitnessAdminViewService.js';
import { WitnessDevicePlayersService } from '../services/WitnessDevicePlayersService.js';
import { WitnessLogService } from '../services/WitnessLogService.js';
import { WitnessNowhereService } from '../services/WitnessNowhereService.js';
import { WitnessPlayMoveService } from '../services/WitnessPlayMoveService.js';
import { WitnessPlaySessionService } from '../services/WitnessPlaySessionService.js';
import { WitnessPrivatePlayService } from '../services/WitnessPrivatePlayService.js';
import { WitnessService } from '../services/WitnessService.js';

/**
 * D30 - a player who paired a cabinet under a Google login and linked it to
 * Discord later: the device, and everything kept about it, is the linked account's.
 */
const GOOGLE = 'google:100000000000000000001';
const ME = '123456789012345678';
const ANN = '222222222222222222';
const CAB = 'cab-d30';
const now = () => Math.floor(Date.now() / 1000);
let token: string;
let roomId: string;

const run = async (sql: string, ...p: unknown[]) => (await getDatabase()).run(sql, ...p);
const all = async (sql: string, ...p: unknown[]): Promise<any[]> => (await getDatabase()).all(sql, ...p);
const link = () => IdentityLinkService.createLink(GOOGLE, ME);

async function pair(user: string, device = CAB): Promise<void> {
    const { code } = await WitnessService.createPairingCode(user);
    token = (await WitnessService.redeemPairingCode(code, device, null, 'atgames')).token;
    await run(`UPDATE witness_devices SET clock_offset_at = datetime('now'), app_version = '1.4.0'`);
}
/** Somebody's place on the cabinet, written by hand. `over` = column values in SQL. */
async function place(user: string, role: 'owner' | 'player', slot: string, over: Record<string, string> = {}): Promise<void> {
    const cols = { added_at: `datetime('now', '-1 day')`, ...over };
    await run(
        `INSERT INTO witness_device_players (device_id, canonical_user_id, role, slot, ${Object.keys(cols).join(', ')})
         VALUES (?, ?, ?, ?, ${Object.values(cols).join(', ')})`, CAB, user, role, slot);
}
const places = () => all('SELECT canonical_user_id AS id, role, removed_at IS NULL AS live FROM witness_device_players ORDER BY canonical_user_id');
const play = (score: number, over: Record<string, unknown> = {}) => WitnessService.recordVpxScore({
    atgamesUniqueId: CAB, token, tableName: 'Bad Cats (Williams 1989)', score, startedTs: now() - 600, endedTs: now() - 300, ...over,
});
const owners = async () => Object.fromEntries((await all('SELECT score, player_id AS id FROM global_scores')).map(r => [r.score, r.id]));
const session = (user: string, from: string, to: string | null = null) => run(
    `INSERT INTO witness_play_sessions (device_id, canonical_user_id, started_by, started_at, ended_at)
     VALUES (?, ?, ?, datetime('now', ?), ${to ? `datetime('now', '${to}')` : 'NULL'})`, CAB, user, user, from);

async function tournament(format: 'rotation' | 'event', limit: number | null = null): Promise<{ tournamentId: string; gameId: string }> {
    const [tournamentId, gameId] = [crypto.randomUUID(), crypto.randomUUID()];
    await run(
        `INSERT INTO tournaments (id, name, type, mode, cadence, is_active, game_room_id, format, max_attempts, checkin_opens_at)
         VALUES (?, 'Weekly', 'WG', 'pinball', '{}', 1, ?, ?, ?, ?)`,
        tournamentId, roomId, format, limit, new Date(Date.now() - 600_000).toISOString());
    await run(
        `INSERT INTO games (id, tournament_id, name, status, game_room_id, start_date, round_no, scheduled_start_at, scheduled_end_at)
         VALUES (?, ?, 'Bad Cats', ?, ?, ?, ?, ?, ?)`,
        gameId, tournamentId, format === 'event' ? 'SCHEDULED' : 'ACTIVE', roomId, new Date(Date.now() - 86_400_000).toISOString(),
        ...(format === 'event' ? [1, new Date(Date.now() + 600_000).toISOString(), new Date(Date.now() + 1_200_000).toISOString()] : [null, null, null]));
    return { tournamentId, gameId };
}

beforeEach(async () => {
    await setupTestDb();
    roomId = await createTestRoom();
    await seedCatalogueGames('Bad Cats');
    await run('INSERT INTO user_profiles (discord_user_id, username) VALUES (?, ?)', GOOGLE, 'Google Name');
    await run('INSERT INTO user_profiles (discord_user_id, display_name) VALUES (?, ?)', ME, 'Pinball Pat');
    await run('INSERT INTO user_profiles (discord_user_id, display_name) VALUES (?, ?)', ANN, 'Ann');
    await pair(GOOGLE);
});

describe('what a player who paired first and linked later can do', () => {
    it('sees the device and sets where its scores go', async () => {
        await run(`INSERT INTO room_members (user_id, room_id, source) VALUES (?, ?, 'claim')`, GOOGLE, roomId);
        await WitnessService.setDeviceTarget(GOOGLE, CAB, { roomId });
        await link();
        expect(await WitnessService.listDevices(ME)).toMatchObject([
            { atgamesUniqueId: CAB, role: 'owner', pairedByYou: true, targetRoomId: roomId, playingAs: { userId: ME, isYou: true } }]);
        expect(await WitnessService.setDeviceTarget(ME, CAB, { globalOnly: true })).toMatchObject({ globalOnly: true });
        expect(await WitnessService.listDevices(GOOGLE)).toEqual([]);
    });

    it('keeps the token, and pairs the device again without it looking taken over', async () => {
        await link();
        expect((await play(1000))!.status).toBe('global');
        const before = await all('SELECT paired_at, taken_over_at FROM witness_devices');
        expect(before[0].taken_over_at).toBeNull();
        await pair(ME);
        expect(await all('SELECT paired_at, taken_over_at FROM witness_devices')).toEqual(before);
        await play(2000, { startedTs: now() - 5000, endedTs: now() - 4000, clockOffset: '0' });
        expect(await owners()).toEqual({ 1000: ME, 2000: ME });
    });

    it('reaches the games kept privately before, and a re-send does not bring one back', async () => {
        // A re-send carries the same times, whatever second it arrives in.
        const times = { startedTs: now() - 600, endedTs: now() - 300 };
        await WitnessNowhereService.start(CAB, GOOGLE);
        await run('UPDATE witness_nowhere_periods SET started_ts = started_ts - 3600');
        await play(1000, times);
        await play(2000, times);
        const ids = (await WitnessPrivatePlayService.listForUser(GOOGLE)).map(p => p.privatePlay!.id);
        await WitnessPrivatePlayService.remove(GOOGLE, ids.find((_, i) => i === 0)!);
        await link();
        const kept = await WitnessPrivatePlayService.listForUser(ME);
        expect(kept).toHaveLength(1);
        expect(await WitnessNowhereService.isOn(CAB, ME)).toBe(true);
        await play(1000, times);
        await play(2000, times);
        expect(await WitnessPrivatePlayService.listForUser(ME)).toHaveLength(1);
        expect(await owners()).toEqual({});

        // The boards it can be posted to are the linked account's.
        await run(`INSERT INTO room_members (user_id, room_id, source) VALUES (?, ?, 'claim')`, ME, roomId);
        const { gameId } = await tournament('rotation');
        const { boards } = await WitnessPrivatePlayService.options(ME, kept[0]!.privatePlay!.id);
        expect(boards.map(b => b.gameId)).toEqual([gameId]);
    });

    it('answers a move request and reaches a log request from before', async () => {
        await place(ANN, 'player', 'aaaaaaaa');
        await run(`UPDATE witness_device_players SET added_at = datetime('now', '-1 day')`);
        await play(1000, { player: (await all('SELECT slot FROM witness_device_players WHERE canonical_user_id = ?', GOOGLE))[0].slot });
        const [{ id }] = await all('SELECT id FROM witness_evidence');
        const move = await WitnessPlayMoveService.request({ deviceId: CAB, actorId: ANN, playIds: [id] });
        const { request: log } = await WitnessLogService.request(GOOGLE, CAB);
        await link();
        expect((await WitnessPlayMoveService.listForUser(ME)).incoming).toMatchObject([{ id: move.id, answerByYou: true, fromLabel: 'Pinball Pat' }]);
        expect((await WitnessPlayMoveService.accept(move.id, ME)).status).toBe('accepted');
        expect((await WitnessLogService.list(ME)).map(r => r.id)).toEqual([log.id]);
        expect(await WitnessLogService.remove(ME, log.id)).toBe(true);
    });

    it('is matched to the device by the event lobby and the room admin', async () => {
        const { tournamentId } = await tournament('event');
        await link();
        await run(`INSERT INTO room_members (user_id, room_id, source) VALUES (?, ?, 'claim')`, ME, roomId);
        await run(`INSERT INTO tournament_participants (tournament_id, user_id, checked_in_at) VALUES (?, ?, datetime('now'))`, tournamentId, ME);
        await run(`INSERT INTO witness_checkins (atgames_unique_id, canonical_user_id) VALUES (?, ?)`, CAB, ME);
        const event = (await EventService.getEvent(tournamentId))!;
        expect(await EventLobbyService.roster(event, await EventService.getRounds(tournamentId))).toMatchObject([{ userId: ME, status: 'ready' }]);
        expect((await WitnessAdminViewService.roomDevices(roomId)).devices).toMatchObject([
            { deviceId: CAB, userId: ME, playerName: 'Pinball Pat', member: true }]);
    });

    it('reaches it from a browser still signed in with the Google login', async () => {
        await link();
        const app = express();
        app.use(express.json());
        app.use('/api', (await import('../api/routes/global.js')).default);
        const old = signToken({ role: 'player', gameRoomIds: [], discordId: GOOGLE, username: 'x' } as never);
        const res = await request(app).get('/api/me/witness/devices').set('Authorization', `Bearer ${old}`);
        expect(res.body).toMatchObject([{ atgamesUniqueId: CAB }]);
        await request(app).post('/api/me/witness/pairing-code').set('Authorization', `Bearer ${old}`).expect(r => expect(r.status).toBeLessThan(300));
        expect((await all('SELECT DISTINCT canonical_user_id AS id FROM witness_pairing_codes'))).toEqual([{ id: ME }]);
    });

    it('a deleted cabinet score stays deleted when the cabinet sends it again', async () => {
        const endedTs = now() - 300;
        await AutoScoreSuppressionService.record({
            source: 'vpx', ownerKey: GOOGLE, gameName: 'Bad Cats', score: 1000,
            playedAt: new Date(endedTs * 1000).toISOString(), deletedBy: GOOGLE,
        });
        await link();
        await run(`INSERT INTO room_members (user_id, room_id, source) VALUES (?, ?, 'claim')`, ME, roomId);
        await tournament('rotation');
        expect((await play(1000, { endedTs }))!.status).toBe('suppressed');
        expect((await play(2000, { endedTs }))!.status).toBe('ingested');
    });

    it('its activity rows keep a name', async () => {
        await ActivityLogService.record({ roomId, category: 'device', eventType: 'device_paired', userId: GOOGLE, deviceId: CAB, summary: 'x' });
        await link();
        expect(await all('SELECT DISTINCT canonical_user_id AS id FROM activity_log')).toEqual([{ id: ME }]);
    });
});

describe('both logins on the same device', () => {
    const slotOf = async (user: string) => (await all('SELECT slot FROM witness_device_players WHERE canonical_user_id = ?', user))[0].slot as string;
    const late = (hours: number) => ({ startedTs: now() - hours * 3600, endedTs: now() - hours * 3600 + 600, clockOffset: '0' });

    it('becomes one place: the higher role, the earlier date, the open session', async () => {
        await place(ME, 'player', 'bbbbbbbb', { added_at: `'2020-01-01 00:00:00'` });
        await session(GOOGLE, '-1 hours');
        await link();
        expect(await all('SELECT canonical_user_id AS id, role, added_at, removed_at, slot, merged_slots AS m FROM witness_device_players')).toEqual([
            { id: ME, role: 'owner', added_at: '2020-01-01 00:00:00', removed_at: null, slot: 'bbbbbbbb', m: expect.stringMatching(/^[0-9a-f]{8}$/) }]);
        expect(await all('SELECT canonical_user_id AS id, started_by AS s FROM witness_play_sessions WHERE ended_at IS NULL')).toEqual([{ id: ME, s: ME }]);
    });

    it('a game or a switch sent with either old slot is still theirs, not the other player\'s', async () => {
        await place(ME, 'player', 'bbbbbbbb');
        await place(ANN, 'player', 'aaaaaaaa');
        const old = await slotOf(GOOGLE);
        await session(ANN, '-5 hours');
        await link();
        await play(1, { player: old });
        await play(2, { player: 'bbbbbbbb', ...late(2) });
        await play(3, { player: old, ...late(3) });
        await play(4, { player: 'aaaaaaaa', ...late(4) });
        expect(await owners()).toEqual({ 1: ME, 2: ME, 3: ME, 4: ANN });
        expect(await WitnessPlaySessionService.userForSlot(CAB, old)).toBe(ME);
        expect(await WitnessPlaySessionService.userForSlot(CAB, 'aaaaaaaa')).toBe(ANN);
        expect(await WitnessPlaySessionService.userForSlot(CAB, 'cccccccc')).toBeNull();
    });

    it('keeps the routing the linked account chose, else the one the other login chose', async () => {
        await run('UPDATE witness_device_players SET target_room_id = ?', roomId);
        await place(ME, 'player', 'bbbbbbbb', { global_only: '1' });
        await link();
        expect(await all('SELECT target_room_id AS room, global_only AS g FROM witness_device_players')).toEqual([{ room: null, g: 1 }]);

        await run('DELETE FROM user_identity_links');
        await run('DELETE FROM witness_device_players');
        await place(GOOGLE, 'owner', 'cccccccc', { target_room_id: `'${roomId}'` });
        await place(ME, 'player', 'bbbbbbbb');
        await link();
        expect(await all('SELECT target_room_id AS room, global_only AS g FROM witness_device_players')).toEqual([{ room: roomId, g: 0 }]);
    });

    it('Nowhere stays on when either had it on, once', async () => {
        await place(ME, 'player', 'bbbbbbbb');
        await WitnessNowhereService.start(CAB, GOOGLE);
        await link();
        expect(await WitnessNowhereService.isOn(CAB, ME)).toBe(true);

        await run('DELETE FROM user_identity_links');
        await place(GOOGLE, 'owner', 'cccccccc');
        await WitnessNowhereService.start(CAB, GOOGLE);
        await link();
        expect(await all('SELECT canonical_user_id AS id FROM witness_nowhere_periods WHERE ended_ts IS NULL')).toEqual([{ id: ME }]);
        await run('UPDATE witness_nowhere_periods SET started_ts = started_ts - 3600');
        await play(1000);
        expect(await owners()).toEqual({});
    });

    it('a place they left gives nothing back on a device that is somebody else\'s now', async () => {
        await run(`UPDATE witness_device_players SET added_at = '2020-01-01 00:00:00', removed_at = datetime('now', '-3 days')`);
        await WitnessNowhereService.start(CAB, GOOGLE);
        await run('UPDATE witness_devices SET canonical_user_id = ?', ANN);
        await place(ANN, 'owner', 'aaaaaaaa');
        await place(ME, 'player', 'bbbbbbbb', { added_at: `'2026-01-01 00:00:00'` });
        const ann = await all('SELECT * FROM witness_device_players WHERE canonical_user_id = ?', ANN);
        await link();
        expect(await all('SELECT role, added_at, removed_at FROM witness_device_players WHERE canonical_user_id = ?', ME))
            .toEqual([{ role: 'player', added_at: '2026-01-01 00:00:00', removed_at: null }]);
        expect(await WitnessNowhereService.isOn(CAB, ME)).toBe(false);
        expect(await all('SELECT * FROM witness_device_players WHERE canonical_user_id = ?', ANN)).toEqual(ann);
        expect(await WitnessDevicePlayersService.isOwner(CAB, ME)).toBe(false);
    });

    it('the Google login is still on it, the linked account left: they stay on it', async () => {
        await place(ME, 'player', 'bbbbbbbb', { removed_at: `datetime('now', '-1 hour')`, global_only: '1' });
        await link();
        expect(await places()).toEqual([{ id: ME, role: 'owner', live: 1 }]);
        expect(await WitnessService.listDevices(ME)).toMatchObject([{ globalOnly: false, pairedByYou: true }]);
    });

    it('does not change who plays when nobody chose', async () => {
        // The Google login paired it and left; Ann is the first owner, so she plays by default.
        await place(ANN, 'owner', 'aaaaaaaa', { added_at: `datetime('now', '-3 days')` });
        await place(ME, 'player', 'bbbbbbbb');
        await WitnessDevicePlayersService.removePlayer(GOOGLE, CAB, GOOGLE);
        expect(await WitnessPlaySessionService.defaultPlayer(CAB)).toBe(ANN);
        await link();
        expect(await WitnessPlaySessionService.defaultPlayer(CAB)).toBe(ANN);
        await play(1000);
        expect(await owners()).toEqual({ 1000: ANN });
    });

    it('a late game from before the other login paired it is theirs', async () => {
        await WitnessService.revokeDevice(GOOGLE, CAB);
        await pair(ME);
        await run(`UPDATE witness_devices SET taken_over_at = datetime('now', '-1 hours')`);
        await run(`UPDATE witness_device_players SET removed_at = datetime('now', '-1 hours') WHERE canonical_user_id = ?`, GOOGLE);
        await link();
        await play(1000, late(2));
        expect(await owners()).toEqual({ 1000: ME });
    });

    it('... but not once somebody else has been on it', async () => {
        await WitnessService.revokeDevice(GOOGLE, CAB);
        await place(ANN, 'owner', 'aaaaaaaa', { removed_at: `datetime('now', '-1 hours')` });
        await pair(ME);
        await run(`UPDATE witness_devices SET taken_over_at = datetime('now', '-1 hours')`);
        await link();
        expect((await play(1000, late(2)))!.status).toBe('no_match');
        expect(await owners()).toEqual({});
    });

    it('a move waiting between the two is cancelled; one with somebody else still waits', async () => {
        for (const [id, from, to] of [[1, GOOGLE, ME], [2, ME, GOOGLE], [3, GOOGLE, ANN], [4, ANN, ME]] as const) {
            await run('INSERT INTO witness_play_moves (id, device_id, from_user_id, to_user_id, initiated_by) VALUES (?, ?, ?, ?, ?)', id, CAB, from, to, from);
        }
        await link();
        expect(await all('SELECT id, from_user_id AS f, to_user_id AS t, status FROM witness_play_moves ORDER BY id')).toEqual([
            { id: 1, f: ME, t: ME, status: 'cancelled' }, { id: 2, f: ME, t: ME, status: 'cancelled' },
            { id: 3, f: ME, t: ANN, status: 'pending' }, { id: 4, f: ANN, t: ME, status: 'pending' }]);
        expect((await WitnessPlayMoveService.listForUser(ME)).recent).toHaveLength(2);
    });

    it('a private play kept under both logins is kept once', async () => {
        const input = { canonicalUserId: GOOGLE, deviceId: CAB, deviceType: 'atgames', tableName: 'Bad Cats', rom: null, score: 1000, startedTs: 1, endedTs: now() };
        for (const canonicalUserId of [GOOGLE, ME]) await WitnessPrivatePlayService.hold({ ...input, canonicalUserId } as never, { via: null, partial: null });
        expect(await all('SELECT id FROM witness_private_plays')).toHaveLength(2);
        await link();
        expect(await WitnessPrivatePlayService.listForUser(ME)).toHaveLength(1);
        expect(await all('SELECT id FROM witness_private_plays')).toHaveLength(1);
    });

    it('never unpairs anything, however many devices the two have together', async () => {
        for (let i = 0; i < 12; i++) {
            await run(`INSERT INTO witness_devices (atgames_unique_id, canonical_user_id, token_hash) VALUES (?, ?, 'h')`, `m${i}`, i % 2 ? ME : GOOGLE);
            await run(`INSERT INTO witness_device_players (device_id, canonical_user_id, role, slot) VALUES (?, ?, 'owner', 'aaaaaaaa')`, `m${i}`, i % 2 ? ME : GOOGLE);
        }
        await link();
        expect(await WitnessService.listDevices(ME)).toHaveLength(13);
    });
});

describe('migration 264: people who linked before', () => {
    const migrate = async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        await (await import('../database/migrations/witnessRecordsFollowLink.js')).witnessRecordsFollowLink(await getDatabase());
        const said = log.mock.calls.flat().join(' ');
        log.mockRestore();
        return said;
    };
    const linkedLongAgo = () => run('INSERT INTO user_identity_links (provider_user_id, canonical_user_id) VALUES (?, ?)', GOOGLE, ME);
    const attempt = (user: string, gameId: string, tournamentId: string, key: string) => run(
        `INSERT INTO attempts (device_id, attempt_key, game_id, tournament_id, canonical_user_id, started_ts, status, attempt_no)
         VALUES (?, ?, ?, ?, ?, 1, 'scored', 1)`, CAB, key, gameId, tournamentId, user);

    it('gives them their device, and a second run changes nothing', async () => {
        await linkedLongAgo();
        await run(`INSERT INTO user_identity_links (provider_user_id, canonical_user_id) VALUES ('atgames:77', ?)`, ANN);
        const said = await migrate();
        expect(said).toMatch(/1 linked Google logins; [1-9]\d* Witness records/);
        expect(said).not.toMatch(/\d{17}|cab-d30/);
        expect(await WitnessService.listDevices(ME)).toMatchObject([{ role: 'owner', pairedByYou: true }]);
        expect((await play(1000))!.status).toBe('global');
        const dump = async () => JSON.stringify([await all('SELECT * FROM witness_devices'), await all('SELECT * FROM witness_device_players')]);
        const after = await dump();
        expect(await migrate()).toMatch(/; 0 Witness records and 0 tournament/);
        expect(await dump()).toBe(after);
    });

    it('leaves the device of somebody who never linked alone', async () => {
        await migrate();
        expect(await places()).toEqual([{ id: GOOGLE, role: 'owner', live: 1 }]);
    });

    it('moves tournament places and attempts only where the linked account has none', async () => {
        const a = await tournament('rotation', 3);
        const b = await tournament('rotation', 3);
        for (const t of [a, b]) {
            await run(`INSERT INTO tournament_participants (tournament_id, user_id, checked_in_at) VALUES (?, ?, 'google')`, t.tournamentId, GOOGLE);
            await run(`INSERT INTO tournament_roster (tournament_id, user_id, source) VALUES (?, ?, 'invite')`, t.tournamentId, GOOGLE);
            await run(`INSERT INTO attempt_starts (game_id, canonical_user_id, tournament_id, started_ts) VALUES (?, ?, ?, 1)`, t.gameId, GOOGLE, t.tournamentId);
            for (const k of ['1', '2']) {
                await attempt(GOOGLE, t.gameId, t.tournamentId, `g${k}`);
                await run(`INSERT INTO attempt_pauses (game_id, canonical_user_id, tournament_id, paused_ts, resumed_ts) VALUES (?, ?, ?, 1, 2)`, t.gameId, GOOGLE, t.tournamentId);
            }
        }
        await run(`INSERT INTO tournament_participants (tournament_id, user_id, checked_in_at) VALUES (?, ?, 'mine')`, b.tournamentId, ME);
        await run(`INSERT INTO tournament_roster (tournament_id, user_id, source) VALUES (?, ?, 'host')`, b.tournamentId, ME);
        await run(`INSERT INTO attempt_starts (game_id, canonical_user_id, tournament_id, started_ts) VALUES (?, ?, ?, 9)`, b.gameId, ME, b.tournamentId);
        await attempt(ME, b.gameId, b.tournamentId, 'm1');
        await attempt(ME, b.gameId, b.tournamentId, 'm2');
        await run(`INSERT INTO attempt_pauses (game_id, canonical_user_id, tournament_id, paused_ts) VALUES (?, ?, ?, 5)`, b.gameId, ME, b.tournamentId);
        await linkedLongAgo();
        expect(await migrate()).toMatch(/7 tournament places or attempts moved to the linked account, 7 left/);

        const { AttemptService } = await import('../services/AttemptService.js');
        expect(await AttemptService.usedByPlayer(ME, [a.gameId, b.gameId])).toEqual({ [a.gameId]: 2, [b.gameId]: 2 });
        const mine = async (table: string, column: string) => all(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`, ME).then(r => r[0].n);
        expect([await mine('tournament_participants', 'user_id'), await mine('tournament_roster', 'user_id'),
            await mine('attempt_starts', 'canonical_user_id'), await mine('attempt_pauses', 'canonical_user_id')]).toEqual([2, 2, 2, 3]);
        expect(await all(`SELECT checked_in_at AS at FROM tournament_participants WHERE tournament_id = ? AND user_id = ?`, b.tournamentId, ME)).toEqual([{ at: 'mine' }]);
    });

    it('is recorded on a fresh database', async () => {
        expect(await all(`SELECT name FROM schema_migrations WHERE name = '264_witness_records_follow_link'`)).toHaveLength(1);
    });
});

/**
 * Every device table of the MIGRATED schema: a new one with a user id column
 * fails here until `WitnessAccountLinkService` moves it. (What account deletion
 * does with the same columns is `account-deletion-coverage.test.ts`.)
 */
describe('linking covers every device column that can name a person', () => {
    /** Device records whose table does not say which device. */
    const NO_DEVICE_COLUMN = ['auto_score_suppressions', 'standings_flag_alerts'];
    const deviceColumns = async () => {
        const columns = await schema();
        const tables = new Set(columns.filter(c => c.table.startsWith('witness_') || /^(device_id|atgames_unique_id)$/.test(c.name)
            || NO_DEVICE_COLUMN.includes(c.table)).map(c => c.table));
        return columns.filter(c => tables.has(c.table));
    };
    const isId = (key: string) => ID_LIKE.test(key.split('.')[1]!) && !(key in NOT_A_PERSON);
    const everyRow = async () => (await Promise.all([...new Set((await deviceColumns()).map(c => c.table))]
        .map(async t => (await all(`SELECT * FROM ${t}`)).map(r => `${t} ${JSON.stringify(r)}`)))).flat();

    it('the Google login is gone from all of them, and nobody else\'s rows changed', async () => {
        const columns = await deviceColumns();
        await run('DELETE FROM witness_devices');
        await run('DELETE FROM witness_device_players');
        const seeded = await seedEverywhere(columns, [ANN, GOOGLE], isId);
        expect(seeded.length).toBeGreaterThan(25);
        expect(seeded).toContain('attempts.canonical_user_id');
        const others = (await everyRow()).filter(r => !r.includes(GOOGLE));
        await link();
        expect(await whereFound(columns, [GOOGLE]), 'add these to WitnessAccountLinkService').toEqual([]);
        expect((await whereFound(columns, [ME])).sort()).toEqual([...seeded].sort());
        expect(await everyRow()).toEqual(expect.arrayContaining(others));
    });

    it('a new device table with a user id fails until it is handled', async () => {
        await run('CREATE TABLE d30_new_thing (id INTEGER PRIMARY KEY, device_id TEXT, holder_user_id TEXT)');
        const columns = (await deviceColumns()).filter(c => c.table === 'd30_new_thing');
        await seedEverywhere(columns, [GOOGLE], isId);
        await link();
        expect(await whereFound(columns, [GOOGLE])).toEqual(['d30_new_thing.holder_user_id']);
    });
});
