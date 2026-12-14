import { describe, it, expect, beforeEach, vi } from 'vitest';
import crypto from 'crypto';
import { setupTestDb, createTestRoom, seedCatalogueGames } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { accountIdNames } from '../database/migrations/accountIdNames.js';
import { AttemptService } from '../services/AttemptService.js';
import { IdentityLinkService } from '../services/IdentityLinkService.js';
import { PreferencesService } from '../services/PreferencesService.js';
import { WitnessDevicePlayersService } from '../services/WitnessDevicePlayersService.js';
import { WitnessNowhereService } from '../services/WitnessNowhereService.js';
import { WitnessPlayMoveService } from '../services/WitnessPlayMoveService.js';
import { WitnessService } from '../services/WitnessService.js';
import { WitnessTileService } from '../services/WitnessTileService.js';
import { VpxScoreIngestService } from '../services/VpxScoreIngestService.js';

/**
 * D28 - a cabinet paired under a Google login that was linked to a Discord
 * account later: its scores are the linked account's, under that account's name.
 */
const GOOGLE = 'google:100000000000000000001';
const ME = '123456789012345678';
const ANN = '222222222222222222';
const CAB = 'cab-d28';
const now = () => Math.floor(Date.now() / 1000);
let token: string;
let roomId: string;

const run = async (sql: string, ...p: unknown[]) => (await getDatabase()).run(sql, ...p);
const all = async (sql: string, ...p: unknown[]): Promise<any[]> => (await getDatabase()).all(sql, ...p);

async function pair(user: string): Promise<void> {
    const { code } = await WitnessService.createPairingCode(user);
    token = (await WitnessService.redeemPairingCode(code, CAB, null, 'atgames')).token;
    await run(`UPDATE witness_devices SET clock_offset_at = datetime('now')`);
}
const profile = (id: string, username: string | null, displayName: string | null = null) =>
    run('INSERT INTO user_profiles (discord_user_id, username, display_name) VALUES (?, ?, ?)', id, username, displayName);
const member = (id: string, name: string | null = null) =>
    run(`INSERT INTO room_members (user_id, room_id, source, display_name) VALUES (?, ?, 'submission', ?)`, id, roomId, name);
const play = (score: number, over: Record<string, unknown> = {}) => WitnessService.recordVpxScore({
    atgamesUniqueId: CAB, token, tableName: 'Bad Cats (Williams 1989)', score, startedTs: now() - 600, endedTs: now() - 300, ...over,
});

async function openTable(limit: number | null = null): Promise<{ tournamentId: string; gameId: string }> {
    const [tournamentId, gameId] = [crypto.randomUUID(), crypto.randomUUID()];
    await run(
        `INSERT INTO tournaments (id, name, type, mode, cadence, is_active, game_room_id, format, max_attempts)
         VALUES (?, 'Weekly', 'WG', 'pinball', '{}', 1, ?, 'rotation', ?)`, tournamentId, roomId, limit);
    await run(
        `INSERT INTO games (id, tournament_id, name, status, game_room_id, start_date) VALUES (?, ?, 'Bad Cats', 'ACTIVE', ?, ?)`,
        gameId, tournamentId, roomId, new Date(Date.now() - 24 * 3_600_000).toISOString());
    return { tournamentId, gameId };
}

const globals = () => all('SELECT player_id, submitted_by_user_id, iscored_username, exclude_from_global FROM global_scores ORDER BY rowid');
const mine = (name: string, exclude = 0) =>
    ({ player_id: ME, submitted_by_user_id: ME, iscored_username: name, exclude_from_global: exclude });

beforeEach(async () => {
    await setupTestDb();
    roomId = await createTestRoom();
    await seedCatalogueGames('Bad Cats');
    await profile(GOOGLE, 'Google Name');
    await profile(ME, 'discord_name', 'Pinball Pat');
    await pair(GOOGLE);
    await IdentityLinkService.createLink(GOOGLE, ME);
});

describe('a cabinet paired before the link', () => {
    it('stores a Global play under the linked account and its name', async () => {
        await play(1000);
        expect(await globals()).toEqual([mine('Pinball Pat')]);
        expect(await all('SELECT DISTINCT canonical_user_id AS id FROM witness_evidence')).toEqual([{ id: ME }]);
    });

    it('lands in the room the linked account is in, under its name there', async () => {
        await member(ME, 'Pat in the room');
        const { gameId } = await openTable();
        expect((await play(1000))!.status).toBe('ingested');
        expect(await all('SELECT discord_user_id, submitted_by_user_id, iscored_username FROM score_history'))
            .toEqual([{ discord_user_id: ME, submitted_by_user_id: ME, iscored_username: 'Pat in the room' }]);
        expect(await all('SELECT id FROM submissions')).toEqual([{ id: `${gameId}-pat in the room` }]);
        expect(await globals()).toEqual([mine('Pat in the room')]);
        const { fields } = await WitnessTileService.lastScore({ deviceId: CAB, canonicalUserId: ME, deviceType: 'atgames' });
        expect(fields.lastScoreRank).toBe('1 of 1');
    });

    it('honours the linked account\'s sharing switch', async () => {
        await PreferencesService.setShareToGlobal(ME, false);
        await play(1000);
        expect(await globals()).toEqual([mine('Pinball Pat', 1)]);
    });

    it('keeps the routing and Nowhere the device was set to', async () => {
        await member(ME);
        await openTable();
        await run('UPDATE witness_device_players SET global_only = 1');
        expect((await play(1000))!.status).toBe('global');

        await WitnessNowhereService.start(CAB, GOOGLE);
        await run('UPDATE witness_nowhere_periods SET started_ts = started_ts - 3600');
        await play(2000);
        await WitnessService.recordObservation({ atgamesUniqueId: CAB, token, table: 'Bad Cats', launchTs: now() - 600, exitTs: null } as any);
        expect(await all('SELECT score FROM global_scores')).toEqual([{ score: 1000 }]);
        expect(await all('SELECT id FROM witness_observations')).toEqual([]);
        expect(await all('SELECT canonical_user_id AS id FROM witness_private_plays')).toEqual([{ id: ME }]);
    });

    it('does not post again a play already stored under the Google login', async () => {
        await play(1000);
        await run(`UPDATE global_scores SET player_id = ?, submitted_by_user_id = ?, submitted_at = '2020-01-01T00:00:00.000Z'`, GOOGLE, GOOGLE);
        expect((await play(1000))!.status).toBe('global_duplicate');
        await run(`UPDATE global_scores SET deleted_at = datetime('now')`);
        expect((await play(1000))!.status).toBe('suppressed');
    });

    it('a late play of somebody who left the device is the linked account\'s', async () => {
        await run(`INSERT INTO witness_device_players (device_id, canonical_user_id, role, slot, added_at) VALUES (?, ?, 'owner', 'aaaaaaaa', datetime('now', '-9 days'))`, CAB, ANN);
        await run(`UPDATE witness_device_players SET added_at = datetime('now', '-9 days')`);
        await run(`INSERT INTO witness_play_sessions (device_id, canonical_user_id, started_by, started_at) VALUES (?, ?, ?, datetime('now', '-2 hours'))`, CAB, GOOGLE, GOOGLE);
        await WitnessDevicePlayersService.removePlayer(GOOGLE, CAB, GOOGLE);
        await play(1000, { startedTs: now() - 3600, endedTs: now() - 3000, clockOffset: '0' });
        expect(await globals()).toEqual([mine('Pinball Pat')]);
    });

    it('on a shared device a score still follows its own game start', async () => {
        await run(`INSERT INTO witness_device_players (device_id, canonical_user_id, role, slot) VALUES (?, ?, 'player', 'aaaaaaaa')`, CAB, ANN);
        await run(`UPDATE witness_devices SET default_player = ?`, ANN);
        await member(ME);
        await openTable(3);
        const [{ slot }] = await all('SELECT slot FROM witness_device_players WHERE canonical_user_id = ?', GOOGLE);
        const startedTs = now() - 600;
        const start = await WitnessService.recordAttempt({ atgamesUniqueId: CAB, token, tableName: 'Bad Cats', startedTs, key: `cab:${startedTs}`, player: slot });
        expect(start).toMatchObject({ status: 'counted', attempt: 1 });
        expect((await play(1000, { startedTs, attemptKey: `cab:${startedTs}` }))!.status).toBe('ingested');
        expect(await all('SELECT canonical_user_id AS id, status FROM attempts')).toEqual([{ id: ME, status: 'scored' }]);
    });

    it('a play moved to them lands under the linked account', async () => {
        await profile(ANN, 'Ann');
        await run(`INSERT INTO witness_device_players (device_id, canonical_user_id, role, slot, added_at) VALUES (?, ?, 'player', 'aaaaaaaa', datetime('now', '-1 day'))`, CAB, ANN);
        await run(`UPDATE witness_device_players SET added_at = datetime('now', '-1 day')`);
        await play(1000, { player: 'aaaaaaaa' });
        const [{ id }] = await all('SELECT id FROM witness_evidence');
        await run(`INSERT INTO witness_play_moves (id, device_id, from_user_id, to_user_id, initiated_by) VALUES (1, ?, ?, ?, ?)`, CAB, ANN, GOOGLE, GOOGLE);
        await run(`INSERT INTO witness_play_move_items (move_id, evidence_id, play_key) VALUES (1, ?, 'k')`, id);
        await run(`UPDATE witness_evidence SET signature_ok = 1, signed_by = 'lu'`);
        await WitnessPlayMoveService.accept(1, ANN);
        expect((await globals()).at(-1)).toEqual(mine('Pinball Pat'));
        expect(await all('SELECT canonical_user_id AS id, signature_ok FROM witness_evidence WHERE moved_from_move_id = 1'))
            .toEqual([{ id: ME, signature_ok: 1 }]);
    });

    it('a play that used an attempt before the link still cannot be moved', async () => {
        await run('DELETE FROM user_identity_links');
        await run(`INSERT INTO witness_device_players (device_id, canonical_user_id, role, slot) VALUES (?, ?, 'player', 'aaaaaaaa')`, CAB, ANN);
        await run(`UPDATE witness_device_players SET added_at = datetime('now', '-1 day')`);
        await play(1000);
        const [e] = await all('SELECT id, canonical_user_id AS id2, played_at FROM witness_evidence');
        expect(e.id2).toBe(GOOGLE);
        const { gameId, tournamentId } = await openTable(1);
        await run(`INSERT INTO attempts (device_id, attempt_key, game_id, tournament_id, canonical_user_id, started_ts, ended_ts, score, status, attempt_no)
                   VALUES (?, 'k', ?, ?, ?, ?, ?, 1000, 'scored', 1)`, CAB, gameId, tournamentId, GOOGLE, now() - 600, Date.parse(e.played_at.replace(' ', 'T') + 'Z') / 1000);
        await IdentityLinkService.createLink(GOOGLE, ME);
        const claim = () => WitnessPlayMoveService.request({ deviceId: CAB, actorId: ANN, playIds: [e.id] });
        await expect(claim()).rejects.toMatchObject({ code: 'REFUSED' });
        await run('DELETE FROM attempts');
        await expect(claim()).resolves.toBeTruthy();
    });

    it('an over-limit play from before the link, put back by a host, lands under the linked account', async () => {
        const { tournamentId, gameId } = await openTable(1);
        await VpxScoreIngestService.landReinstated({
            canonicalUserId: GOOGLE, game: { id: gameId, name: 'Bad Cats', gameRoomId: roomId, tournamentId },
            score: 1000, endedTs: now() - 300, tableName: 'Bad Cats', rom: null,
            provenance: VpxScoreIngestService.provenanceFor('atgames'), trailId: null, globalScoreId: null, deviceId: CAB,
        });
        expect(await all('SELECT submitted_by_user_id AS id, iscored_username AS name FROM score_history')).toEqual([{ id: ME, name: 'Pinball Pat' }]);
    });
});

it('linking in the middle of a tournament takes the place and the used attempts along', async () => {
    await run('DELETE FROM user_identity_links');
    await member(GOOGLE);
    const { tournamentId, gameId } = await openTable(1);
    await run(`INSERT INTO tournament_participants (tournament_id, user_id, checked_in_at) VALUES (?, ?, datetime('now'))`, tournamentId, GOOGLE);
    expect((await play(1000))!.status).toBe('ingested');
    await IdentityLinkService.createLink(GOOGLE, ME);
    expect(await AttemptService.usedByPlayer(ME, [gameId])).toEqual({ [gameId]: 1 });
    expect(await all('SELECT user_id FROM tournament_participants')).toEqual([{ user_id: ME }]);
    expect((await play(2000, { startedTs: now() - 200, endedTs: now() - 100 }))!.status).toBe('attempt_refused');
});

describe('migration 263: a stored name that is the player\'s own account id', () => {
    const NOBODY = '333333333333333333';
    const add = async (id: string, player: string | null, name: string) => run(
        `INSERT INTO global_scores (id, global_game_id, player_id, submitted_by_user_id, iscored_username, score, origin_type, submitted_at)
         VALUES (?, (SELECT id FROM global_games LIMIT 1), ?, ?, ?, 1, 'global', datetime('now'))`,
        id, player ?? 'SYSTEM', player, name);
    const names = async () => Object.fromEntries((await all('SELECT id, iscored_username AS n FROM global_scores')).map(r => [r.id, r.n]));

    it('gives those rows the name and touches nothing else', async () => {
        await run(`INSERT INTO user_identity_links (provider_user_id, canonical_user_id) VALUES ('atgames:77', ?)`, ME);
        await profile(ANN, 'ann_login');
        await run(`INSERT INTO user_profiles (discord_user_id) VALUES ('444444444444444444')`);
        await add('google-row', GOOGLE, GOOGLE);
        await add('moved-row', ME, GOOGLE);
        await add('own-id', ME, ME);
        await add('atgames', ME, 'atgames:77');
        await add('login-name', ANN, ANN);
        await add('no-profile', NOBODY, NOBODY);
        await add('nameless', '444444444444444444', '444444444444444444');
        await add('somebody-else', ANN, ME);
        await add('real-name', ME, 'Old Nick');
        await add('digits', ME, '123456');
        await add('deleted', 'DELETED', GOOGLE);
        await add('unowned', null, ME);
        await run(`INSERT INTO global_leaderboard_cache (global_game_id, scope, rankings, generated_at) SELECT id, 'x', '[]', datetime('now') FROM global_games LIMIT 1`);

        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        await accountIdNames(await getDatabase());
        const said = log.mock.calls.flat().join(' ');
        log.mockRestore();

        const after = await names();
        expect(after).toEqual({
            'google-row': 'Pinball Pat', 'moved-row': 'Pinball Pat', 'own-id': 'Pinball Pat', atgames: 'Pinball Pat',
            'login-name': 'ann_login', 'no-profile': NOBODY, nameless: '444444444444444444', 'somebody-else': ME,
            'real-name': 'Old Nick', digits: '123456', deleted: GOOGLE, unowned: ME,
        });
        expect(said).toContain('5 ');
        expect(said).not.toMatch(/\d{17}|Pat|ann_login/);
        expect(await all('SELECT * FROM global_leaderboard_cache')).toEqual([]);

        await accountIdNames(await getDatabase());
        expect(await names()).toEqual(after);
    });

    it('leaves the room boards alone: their names are keys', async () => {
        const { gameId } = await openTable();
        await run(`INSERT INTO submissions (id, game_id, discord_user_id, iscored_username, score, timestamp, submitted_by_user_id) VALUES (?, ?, ?, ?, 1, datetime('now'), ?)`,
            `${gameId}-${GOOGLE}`, gameId, ME, GOOGLE, ME);
        await accountIdNames(await getDatabase());
        expect(await all('SELECT iscored_username AS n FROM submissions')).toEqual([{ n: GOOGLE }]);
    });

    it('is the last migration recorded on a fresh database', async () => {
        const rows = await all('SELECT name FROM schema_migrations ORDER BY id DESC LIMIT 1');
        expect(rows[0].name).toBe('263_account_id_names');
    });
});
