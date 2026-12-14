import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { setupTestDb, createTestRoom, createTestTournament, createTestGame } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { AccountDeletionService } from '../services/AccountDeletionService.js';
import { EventResultService } from '../services/EventResultService.js';
import { EventService } from '../services/EventService.js';
import { WitnessDevicePlayersService } from '../services/WitnessDevicePlayersService.js';
import { WitnessLogService } from '../services/WitnessLogService.js';
import { WitnessService } from '../services/WitnessService.js';
import { resolveUserLabels } from '../services/PlayerProfileResolver.js';
import { TimeoutManager } from '../engine/TimeoutManager.js';
import { PickAwardGate } from '../services/PickAwardGate.js';

/**
 * D23 - an account deletion seen by everybody else: what others share with the
 * person (a device, an event, a poll, a pick slot) goes on working, and what
 * was theirs alone stops.
 */
const ME = '111111111111111111';
const BEE = '222222222222222222';
const KID = '333333333333333333';
const del = (id = ME) => AccountDeletionService.anonymizeUser(id, { actor: 'self' });
const sqliteTs = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);

async function pair(user: string, deviceId: string): Promise<string> {
    const { code } = await WitnessService.createPairingCode(user);
    const { token } = await WitnessService.redeemPairingCode(code, deviceId, 'LeonsCab', 'atgames');
    const db = await getDatabase();
    await db.run(`UPDATE witness_devices SET clock_offset_at = datetime('now') WHERE atgames_unique_id = ?`, deviceId);
    return token;
}

async function join(owner: string, player: string, deviceId: string): Promise<void> {
    const { code } = await WitnessDevicePlayersService.createInvite(owner, deviceId);
    await WitnessDevicePlayersService.acceptInvite(player, code);
}

async function evidence(deviceId: string, user: string, over: Record<string, unknown> = {}): Promise<number> {
    const db = await getDatabase();
    const row = {
        device_id: deviceId, canonical_user_id: user, outcome: 'global', reasons: '[]', checks: '[]',
        table_name: 'mm', score: 100, played_at: '2026-09-01 20:00:00', ...over,
    };
    const res = await db.run(
        `INSERT INTO witness_evidence (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`,
        ...Object.values(row) as any[]);
    return res.lastID as number;
}

beforeEach(async () => { await setupTestDb(); });

describe('Witness devices', () => {
    it('a device nobody else is on is unpaired: its token stops working and it can be paired again', async () => {
        const db = await getDatabase();
        const token = await pair(ME, 'cab-1');
        expect(await WitnessService.verifyDevice('cab-1', token)).not.toBeNull();
        await evidence('cab-1', ME, { outcome: 'out_of_window', table_name: 'nowhere' });
        const kept = await evidence('cab-1', ME, { global_score_id: 'gs-1', quit: 1 });

        await del();

        expect(await WitnessService.verifyDevice('cab-1', token)).toBeNull();
        // The trail of a score that stays keeps its facts; the rest is gone, and neither names the cabinet.
        const trail = await db.all('SELECT * FROM witness_evidence');
        expect(trail).toHaveLength(1);
        expect(trail[0]).toMatchObject({ id: kept, quit: 1 });
        expect(trail[0].canonical_user_id).toMatch(/^DELETED-/);
        expect(trail[0].device_id).toMatch(/^DELETED-/);
        expect(await WitnessService.verifyDevice('cab-1', await pair(BEE, 'cab-1'))).toMatchObject({ canonicalUserId: BEE });
    });

    it('a shared device stays paired for the others, and the longest-standing player becomes its owner', async () => {
        const db = await getDatabase();
        const token = await pair(ME, 'cab-2');
        await join(ME, BEE, 'cab-2');
        await join(ME, KID, 'cab-2');
        await db.run(`UPDATE witness_device_players SET added_at = datetime('now', '-1 day') WHERE canonical_user_id = ?`, BEE);
        await db.run(`UPDATE witness_devices SET default_player = ? WHERE atgames_unique_id = 'cab-2'`, ME);
        await evidence('cab-2', BEE);

        await del();

        expect(await WitnessService.verifyDevice('cab-2', token)).toMatchObject({ canonicalUserId: BEE });
        const people = (await WitnessDevicePlayersService.listPlayers(KID, 'cab-2'))!;
        expect(people.map(p => [p.userId, p.role])).toEqual([[BEE, 'owner'], [KID, 'player']]);
        expect(await db.get('SELECT default_player, atgames_username FROM witness_devices')).toEqual({ default_player: null, atgames_username: null });
        expect(await db.get('SELECT device_id, canonical_user_id FROM witness_evidence')).toEqual({ device_id: 'cab-2', canonical_user_id: BEE });
    });

    it('a co-owner keeps the device without anybody being promoted', async () => {
        await pair(BEE, 'cab-3');
        await join(BEE, ME, 'cab-3');
        await join(BEE, KID, 'cab-3');
        await WitnessDevicePlayersService.setRole(BEE, 'cab-3', ME, 'owner');
        await del();
        const people = (await WitnessDevicePlayersService.listPlayers(BEE, 'cab-3'))!;
        expect(people.map(p => [p.userId, p.role, p.pairedDevice])).toEqual([[BEE, 'owner', true], [KID, 'player', false]]);
    });

    it('a device whose other players already left is unpaired', async () => {
        const token = await pair(ME, 'cab-4');
        await join(ME, BEE, 'cab-4');
        await WitnessDevicePlayersService.removePlayer(BEE, 'cab-4', BEE);
        await del();
        expect(await WitnessService.verifyDevice('cab-4', token)).toBeNull();
    });

    it("removes the person's log bundles from the disk, and nobody else's", async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'd23-logs-'));
        WitnessLogService.setRootForTests(root);
        try {
            const db = await getDatabase();
            const [mine, other] = ['a'.repeat(32), 'b'.repeat(32)];
            for (const [id, user] of [[mine, ME], [other, BEE]]) {
                await db.run(
                    `INSERT INTO witness_log_requests (id, atgames_unique_id, canonical_user_id, status, shared_at) VALUES (?, 'cab-5', ?, 'ready', datetime('now'))`,
                    id, user);
                fs.writeFileSync(path.join(root, `${id}.tar`), 'log');
            }
            expect((await del()).logBundlesDeleted).toBe(1);
            expect(fs.readdirSync(root)).toEqual([`${other}.tar`]);
        } finally {
            WitnessLogService.setRootForTests(null);
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});

describe('a finished event', () => {
    const BASE = Date.parse('2026-09-01T20:00:00.000Z');
    const MINUTE = 60_000;

    async function score(room: string, t: string, game: string, name: string, user: string | null, value: number, launch: number, exit: number) {
        const db = await getDatabase();
        await db.run(
            `INSERT INTO score_history (game_name, game_room_id, game_id, iscored_username, discord_user_id, score, source,
                submitted_during_tournament_id, submitted_by_user_id, created_at)
             VALUES ('Taxi', ?, ?, ?, ?, ?, 'vpx', ?, ?, ?)`,
            room, game, name, user ?? `iscored:${name}`, value, t, user, sqliteTs(exit));
        const owner = user ?? ME;
        await db.run(
            `INSERT INTO witness_observations (atgames_unique_id, canonical_user_id, table_name, launch_ts, exit_ts, via, kind)
             VALUES (?, ?, 'taxi', ?, ?, 'live', 'game')`,
            `dev-${owner}`, owner, launch / 1000, exit / 1000);
    }

    it('keeps its standings: the places, the verdicts and the score that does not count', async () => {
        const db = await getDatabase();
        const room = await createTestRoom('d23-event');
        const t = crypto.randomUUID();
        await db.run(
            `INSERT INTO tournaments (id, name, type, mode, cadence, is_active, game_room_id, format, witness_flag_mode)
             VALUES (?, 'Night', 'DG', 'pinball', '{"timezone":"UTC"}', 1, ?, 'event', 'prevent')`, t, room);
        const [round] = await EventService.createOrUpdateEvent(t, {
            rounds: [{ roundNo: 1, gameName: 'Taxi', scheduledStartAt: new Date(BASE).toISOString(), scheduledEndAt: new Date(BASE + 30 * MINUTE).toISOString() }],
            checkinRequired: true,
        });
        for (const u of [ME, BEE]) {
            await db.run(`INSERT INTO tournament_participants (tournament_id, user_id, checked_in_at, source) VALUES (?, ?, ?, 'checkin')`, t, u, sqliteTs(BASE));
            await pair(u, `dev-${u}`);
        }
        // 900 was launched before the round (flagged, does not count); 700 counts; BEE has 500.
        await score(room, t, round!.id, 'Leon', ME, 900, BASE - 5 * MINUTE, BASE + 5 * MINUTE);
        await score(room, t, round!.id, 'Leon', ME, 700, BASE + 6 * MINUTE, BASE + 12 * MINUTE);
        await score(room, t, round!.id, 'Bee', BEE, 500, BASE + 6 * MINUTE, BASE + 12 * MINUTE);
        await db.run('UPDATE tournaments SET event_finished_at = ? WHERE id = ?', new Date(BASE + 40 * MINUTE).toISOString(), t);
        await EventResultService.recomputeFrozenResult(t);

        const read = async () => {
            const [board] = (await EventResultService.getBoards(t))!;
            return {
                scores: board!.scores.map((s: any) => [s.iscored_username, s.score, s.rank, s.witness?.status]),
                notCounted: board!.notCounted.map((s: any) => [s.iscored_username, s.score]),
            };
        };
        const before = await read();
        expect(before).toEqual({ scores: [['Leon', 700, 1, 'verified'], ['Bee', 500, 2, 'verified']], notCounted: [['Leon', 900]] });

        await del();

        expect(await read()).toEqual(before);
        const standings = (await EventResultService.computeStandings(t))!;
        expect(standings.standings.map(s => s.identity_key)).toEqual(['iscored:leon', BEE]);
        expect((await db.get('SELECT event_result FROM tournaments WHERE id = ?', t)).event_result).not.toContain(ME);
        // The sessions that vouch for those two scores are all that is left of the cabinet's history.
        const rows = await db.all(`SELECT * FROM witness_observations WHERE canonical_user_id <> ?`, BEE);
        expect(rows).toHaveLength(2);
        for (const r of rows) expect(r.atgames_unique_id).toMatch(/^DELETED-/);
    });

    it('a check-in without a score is simply gone', async () => {
        const db = await getDatabase();
        const t = await createTestTournament(await createTestRoom('d23-checkin'));
        await db.run(`INSERT INTO tournament_participants (tournament_id, user_id, checked_in_at, source) VALUES (?, ?, 'now', 'checkin')`, t, ME);
        await del();
        expect(await db.all('SELECT * FROM tournament_participants')).toEqual([]);
    });
});

describe('picks, polls and names', () => {
    afterEach(() => { vi.restoreAllMocks(); });

    it('queued picks go; a slot waiting for the person goes to the next player', async () => {
        const db = await getDatabase();
        const room = await createTestRoom('d23-picks');
        const t = await createTestTournament(room);
        await db.run('UPDATE tournaments SET winner_picks = 1 WHERE id = ?', t);
        PickAwardGate.invalidate();
        const won = await createTestGame(t, { name: 'Taxi', status: 'COMPLETED' });
        for (const [name, user, value] of [['Leon', ME, 900], ['Bee', BEE, 500]] as const) {
            await db.run(
                `INSERT INTO submissions (id, game_id, discord_user_id, submitted_by_user_id, iscored_username, score, timestamp) VALUES (?, ?, ?, ?, ?, ?, 'now')`,
                `${won}-${name.toLowerCase()}`, won, user, user, name, value);
        }
        const mine = await createTestGame(t, { name: 'Fathom', status: 'QUEUED' });
        const hers = await createTestGame(t, { name: 'Centaur', status: 'QUEUED' });
        await db.run('UPDATE games SET picker_discord_id = ?, queue_order = 1 WHERE id = ?', ME, mine);
        await db.run('UPDATE games SET picker_discord_id = ?, queue_order = 1 WHERE id = ?', BEE, hers);
        const slot = crypto.randomUUID();
        await db.run(
            `INSERT INTO games (id, tournament_id, name, status, picker_discord_id, picker_type, picker_designated_at, won_game_id)
             VALUES (?, ?, '[Pending Pick]', 'QUEUED', ?, 'WINNER', ?, ?)`, slot, t, ME, new Date().toISOString(), won);
        await db.run(`INSERT INTO picker_dispositions (tournament_id, discord_user_id, disposition, nominee_discord_id) VALUES (?, ?, 'nominate', ?)`, t, KID, ME);

        await del();
        expect(await db.get('SELECT 1 FROM games WHERE id = ?', mine)).toBeUndefined();
        expect(await db.all('SELECT * FROM picker_dispositions')).toEqual([]);

        await TimeoutManager.getInstance().checkTimeouts();
        // The runner-up's own queued game takes the slot, as when the winner lets the time run out.
        expect(await db.get('SELECT name, status FROM games WHERE id = ?', slot)).toEqual({ name: 'Centaur', status: 'ACTIVE' });
    });

    it('a decided poll keeps its tally; a vote in an open one is withdrawn', async () => {
        const db = await getDatabase();
        const t = await createTestTournament(await createTestRoom('d23-polls'));
        for (const [id, slot, status] of [['done', 1, 'resolved'], ['now', 2, 'open']] as const) {
            await db.run('INSERT INTO season_polls (id, tournament_id, slot_no, status) VALUES (?, ?, ?, ?)', id, t, slot, status);
            for (const u of [ME, BEE]) {
                await db.run(`INSERT INTO season_poll_votes (poll_id, user_id, position, source, voted_at) VALUES (?, ?, 1, 'web', 'now')`, id, u);
            }
        }
        await del();
        await del(BEE); // two deleted voters in one poll stay two votes
        const votes = await db.all<Array<{ poll_id: string; user_id: string }>>('SELECT poll_id, user_id FROM season_poll_votes');
        expect(votes.map(v => v.poll_id)).toEqual(['done', 'done']);
        const labels = await resolveUserLabels(votes.map(v => v.user_id));
        expect(votes.map(v => labels[v.user_id])).toEqual(['Deleted player', 'Deleted player']);
    });

    it('a score stored under the account id as its name gets a neutral one (B33)', async () => {
        const db = await getDatabase();
        const t = await createTestTournament(await createTestRoom('d23-handle'));
        const game = await createTestGame(t);
        await db.run(
            `INSERT INTO submissions (id, game_id, discord_user_id, submitted_by_user_id, iscored_username, score, timestamp) VALUES (?, ?, ?, ?, ?, 5, 'now')`,
            `${game}-${ME}`, game, ME, ME, ME);
        await del();
        const row = await db.get('SELECT * FROM submissions');
        expect(row.iscored_username).toMatch(/^Deleted player [0-9a-f]{6}$/);
        expect(row.id).toBe(`${game}-${row.iscored_username.toLowerCase()}`);
        expect(JSON.stringify(row)).not.toContain(ME);
    });

    it("what other people's log rows say about the person names nobody, and reads as a name", async () => {
        const db = await getDatabase();
        const room = await createTestRoom('d23-log');
        await db.run(
            `INSERT INTO rotation_events (game_room_id, event_type, actor, queue_owner, details) VALUES (?, 'game_activated', ?, ?, ?)`,
            room, `player:${ME}`, ME, JSON.stringify({ picker: ME, autoPick: { contributors: [BEE, ME] } }));
        await db.run(
            `INSERT INTO activity_log (category, event_type, summary, canonical_user_id, details) VALUES ('lifecycle', 'x', 'x', ?, ?)`,
            BEE, JSON.stringify({ actor: `admin:${ME}`, from: ME }));
        await del();
        const { RotationAuditService } = await import('../services/RotationAuditService.js');
        const page = await RotationAuditService.list(room);
        expect(page.events[0]).toMatchObject({
            actor: 'player:DELETED', queue_owner: 'DELETED', details: { picker: 'DELETED', autoPick: { contributors: [BEE, 'DELETED'] } },
        });
        expect(page.names.DELETED).toBe('Deleted player');
        expect(JSON.parse((await db.get('SELECT details FROM activity_log')).details)).toEqual({ actor: 'admin:DELETED', from: 'DELETED' });
    });

    it('an AtGames account no longer credits the deleted account', async () => {
        const db = await getDatabase();
        await db.run(`INSERT INTO user_identity_links (provider_user_id, canonical_user_id) VALUES ('atgames:77', ?)`, ME);
        await del();
        expect(await db.all('SELECT * FROM user_identity_links')).toEqual([]);
    });
});
