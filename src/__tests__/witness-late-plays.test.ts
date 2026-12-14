import { describe, it, expect, beforeEach } from 'vitest';
import { setupTestDb } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { AccountDeletionService } from '../services/AccountDeletionService.js';
import { WitnessDevicePlayersService } from '../services/WitnessDevicePlayersService.js';
import { WitnessNowhereService } from '../services/WitnessNowhereService.js';
import { WitnessPlaySessionService } from '../services/WitnessPlaySessionService.js';
import { WitnessService } from '../services/WitnessService.js';

/**
 * D27 - a cabinet re-sends up to seven days of games. A game that started while
 * somebody else was on the device is never credited to whoever is on it now.
 */
const ANN = '111111111111111111';
const BEE = '222222222222222222';
const KID = '333333333333333333';
const CAB = 'cab-d27';
const HOUR = 3600;
const now = () => Math.floor(Date.now() / 1000);
let token: string;

async function pair(user: string): Promise<void> {
    const { code } = await WitnessService.createPairingCode(user);
    token = (await WitnessService.redeemPairingCode(code, CAB, null, 'atgames')).token;
    await (await getDatabase()).run(`UPDATE witness_devices SET clock_offset_at = datetime('now')`);
}
async function join(player: string): Promise<void> {
    const { code } = await WitnessDevicePlayersService.createInvite(ANN, CAB);
    await WitnessDevicePlayersService.acceptInvite(player, code);
}
const leave = (player: string) => WitnessDevicePlayersService.removePlayer(player, CAB, player);

async function played(user: string, hoursAgo: number, endHoursAgo: number | null): Promise<void> {
    await (await getDatabase()).run(
        `INSERT INTO witness_play_sessions (device_id, canonical_user_id, started_by, started_at, ended_at) VALUES (?, ?, ?, datetime(?, 'unixepoch'), datetime(?, 'unixepoch'))`,
        CAB, user, user, now() - hoursAgo * HOUR, endHoursAgo == null ? null : now() - endHoursAgo * HOUR);
}
/** Everything the test has done so far happened this many hours earlier. */
async function earlier(hours: number): Promise<void> {
    const db = await getDatabase();
    const shift = `-${hours} hours`;
    await db.run(`UPDATE witness_devices SET paired_at = datetime(paired_at, ?), taken_over_at = datetime(taken_over_at, ?)`, shift, shift);
    await db.run(`UPDATE witness_device_players SET added_at = datetime(added_at, ?), removed_at = datetime(removed_at, ?)`, shift, shift);
    await db.run(`UPDATE witness_play_sessions SET started_at = datetime(started_at, ?), ended_at = datetime(ended_at, ?)`, shift, shift);
}
const at = (hoursAgo: number, over: Record<string, unknown> = {}) =>
    WitnessPlaySessionService.resolve(CAB, { clockOffset: 0, startedTs: now() - hoursAgo * HOUR, ...over });
const slotOf = async (id: string) =>
    (await (await getDatabase()).get('SELECT slot FROM witness_device_players WHERE canonical_user_id = ?', id)).slot as string;
const late = (hoursAgo: number, over: Record<string, unknown> = {}) => ({
    atgamesUniqueId: CAB, token, tableName: 'mm', startedTs: now() - hoursAgo * HOUR, clockOffset: '0' as string | undefined, ...over,
});
const score = (hoursAgo: number, over: Record<string, unknown> = {}) =>
    WitnessService.recordVpxScore({ ...late(hoursAgo, over), score: 5000, endedTs: now() - hoursAgo * HOUR + 600 });
const filed = async (table: string) => (await (await getDatabase()).all(`SELECT canonical_user_id FROM ${table}`)).map((r: any) => r.canonical_user_id);

beforeEach(async () => { await setupTestDb(); });

describe('somebody who left the device', () => {
    it('keeps a game that started while they were playing, with one person left or several', async () => {
        for (const rest of [[], [KID]]) {
            await setupTestDb();
            await pair(ANN);
            for (const p of [BEE, ...rest]) await join(p);
            await earlier(24 * 9);
            await played(BEE, 30, 20);
            await played(BEE, 5, null);
            await leave(BEE);
            for (const hours of [25, 4]) expect(await at(hours), `${hours} h ago`).toMatchObject({ userId: BEE, kind: 'session' });
            // Before, between and after: the default player's, as always.
            for (const hours of [40, 10, -1]) expect((await at(hours))!.userId, `${hours} h ago`).toBe(ANN);
        }
    });

    it('is found by the slot the cabinet held and by the game\'s own start', async () => {
        await pair(ANN);
        await join(BEE);
        await earlier(24 * 9);
        const bees = await slotOf(BEE);
        await (await getDatabase()).run(
            `INSERT INTO attempts (tournament_id, game_id, canonical_user_id, device_id, attempt_key, attempt_no, status, started_ts) VALUES ('t', 'g', ?, ?, 'k-1', 1, 'counted', 1)`,
            BEE, CAB);
        await leave(BEE);
        expect(await at(5, { slot: bees })).toMatchObject({ userId: BEE, kind: 'device' });
        expect(await at(5, { attemptKey: 'k-1' })).toMatchObject({ userId: BEE, kind: 'attempt' });
        // A cabinet that still holds the old slot: the new games are not theirs.
        expect((await at(-1, { slot: bees }))!.userId).toBe(ANN);
        // With no clock to place the game by, nothing changes.
        expect((await WitnessPlaySessionService.resolve(CAB, { slot: bees, startedTs: now() - HOUR }))!.userId).toBe(ANN);
    });

    it('a game they played by default, not chosen, is nobody\'s: since when was never written down', async () => {
        await pair(ANN);
        await join(BEE);
        await WitnessDevicePlayersService.setRole(ANN, CAB, BEE, 'owner');
        await earlier(24 * 9);
        await played(BEE, 30, 20);
        await leave(ANN);
        expect((await at(10))!.kind).toBe('gone');
        expect(await at(25)).toMatchObject({ userId: BEE });
        expect(await at(-1)).toMatchObject({ userId: BEE });
        // Back on the device and the default again: as before they left.
        const { code } = await WitnessDevicePlayersService.createInvite(BEE, CAB);
        await WitnessDevicePlayersService.acceptInvite(ANN, code);
        expect(await at(10)).toEqual({ userId: ANN, kind: 'session', sessionId: null });
    });

    it('the score, its routing and Nowhere are theirs', async () => {
        const db = await getDatabase();
        await pair(ANN);
        await join(BEE);
        await earlier(24 * 9);
        await db.run('UPDATE witness_device_players SET global_only = 1 WHERE canonical_user_id = ?', BEE);
        await played(BEE, 30, 5);
        await leave(BEE);
        expect(await WitnessService.getDeviceTarget(CAB, BEE)).toMatchObject({ globalOnly: true, nowhere: false });
        await score(25);
        expect(await filed('witness_evidence')).toEqual([BEE]);

        await WitnessNowhereService.start(CAB, BEE);
        await db.run('UPDATE witness_nowhere_periods SET started_ts = ?', now() - 20 * HOUR);
        await score(10);
        expect(await filed('witness_evidence')).toEqual([BEE]);
        expect(await filed('witness_private_plays')).toEqual([BEE]);
    });

    it('is credited with nothing once no cabinet can still be catching up', async () => {
        await pair(ANN);
        await join(BEE);
        await earlier(24 * 9);
        await played(BEE, 30, null);
        await leave(BEE);
        await earlier(24 * 9);
        expect((await at(24 * 9 + 10))!.kind).toBe('gone');
    });
});

describe('a cabinet unpaired and paired again', () => {
    it('by somebody else: a game from before the new pairing is nobody\'s score, start or private play', async () => {
        await pair(ANN);
        await earlier(48);
        await WitnessService.revokeDevice(ANN, CAB);
        await earlier(2);
        await pair(BEE);
        for (const nowhere of [false, true]) {
            if (nowhere) await (await getDatabase()).run('INSERT INTO witness_nowhere_periods (device_id, canonical_user_id, started_ts) VALUES (?, ?, 1)', CAB, BEE);
            expect(await score(10)).toMatchObject({ status: 'no_match', reason: expect.stringContaining('before') });
            expect(await WitnessService.recordAttempt({ ...late(10), key: 'k1' })).toMatchObject({ status: 'no_match' });
            expect(await WitnessService.recordObservation({ atgamesUniqueId: CAB, token, tableName: 'mm', launchTs: now() - 10 * HOUR, exitTs: now() - 9 * HOUR, clockOffset: '0' })).toBe(true);
            for (const table of ['witness_evidence', 'witness_observations', 'attempts', 'witness_private_plays']) {
                expect(await filed(table), table).toEqual([]);
            }
        }
    });

    it('by somebody else: their own games count at once, with a clock a little off', async () => {
        await pair(ANN);
        await earlier(48);
        await WitnessService.revokeDevice(ANN, CAB);
        await earlier(1);
        await pair(BEE);
        expect(await at(0, { startedTs: now() - 20 })).toMatchObject({ userId: BEE });
        expect(await at(0, { startedTs: now() - 600 })).toMatchObject({ kind: 'gone' });
        // The device's own clock can be hours out: the offset is what places the game.
        expect(await at(0, { startedTs: now() - 40 * HOUR, clockOffset: 40 * HOUR })).toMatchObject({ userId: BEE });
        // Heartbeats and an older build with no offset: as before.
        expect(await WitnessPlaySessionService.resolve(CAB)).toMatchObject({ userId: BEE });
        expect(await WitnessPlaySessionService.resolve(CAB, { startedTs: now() - 10 * HOUR })).toMatchObject({ userId: BEE });
    });

    it('by the same account: late games stay theirs, unpaired or not, and a co-player\'s stay the co-player\'s', async () => {
        await pair(ANN);
        await join(KID);
        await earlier(48);
        await played(KID, 30, 20);
        await pair(ANN); // a token rotation
        expect(await at(40)).toMatchObject({ userId: ANN });
        await WitnessService.revokeDevice(ANN, CAB);
        await pair(ANN);
        for (const hours of [40, 10, 0]) expect(await at(hours), `${hours} h ago`).toMatchObject({ userId: ANN, kind: 'only' });
        expect(await at(25)).toMatchObject({ userId: KID, kind: 'session' });
    });

    it('the first pairing of a cabinet takes the games already on it', async () => {
        await pair(ANN);
        expect(await at(24 * 5)).toMatchObject({ userId: ANN, kind: 'only' });
    });

    it('there and back: what was played in between is not the first owner\'s', async () => {
        await pair(ANN);
        await earlier(48);
        await WitnessService.revokeDevice(ANN, CAB);
        await pair(BEE);
        await earlier(24);
        await WitnessService.revokeDevice(BEE, CAB);
        await pair(ANN);
        expect((await at(10))!.kind).toBe('gone');
    });

    it('after its owner deleted their account: nobody\'s, and what is kept names nobody', async () => {
        const db = await getDatabase();
        await pair(ANN);
        await earlier(48);
        await AccountDeletionService.anonymizeUser(ANN, { actor: 'self' });
        expect(await db.all('SELECT device_id, canonical_user_id, role FROM witness_device_players')).toEqual([
            { device_id: CAB, canonical_user_id: expect.stringMatching(/^DELETED-/), role: 'player' }]);
        await earlier(1);
        await pair(BEE);
        expect((await at(10))!.kind).toBe('gone');
        expect(await at(-1)).toMatchObject({ userId: BEE });
        expect((await WitnessDevicePlayersService.listPlayers(BEE, CAB))!.map(p => p.userId)).toEqual([BEE]);
    });
});

describe('migration 258', () => {
    it('knows the devices that had already changed hands', async () => {
        const db = await getDatabase();
        const device = (id: string, user: string) => db.run(
            `INSERT INTO witness_devices (atgames_unique_id, canonical_user_id, token_hash, paired_at) VALUES (?, ?, 'h', '2026-12-10 10:00:00')`, id, user);
        const place = (id: string, user: string, removed: string | null) => db.run(
            `INSERT INTO witness_device_players (device_id, canonical_user_id, slot, removed_at) VALUES (?, ?, ?, ?)`, id, user, `${id}-${user}`, removed);
        await device('taken', BEE);
        await place('taken', ANN, '2026-12-10 09:00:00');
        await place('taken', BEE, null);
        await device('shared', ANN);
        await place('shared', ANN, null);
        await place('shared', KID, '2026-12-11 09:00:00'); // left after the pairing
        await device('own', ANN);
        await place('own', ANN, null);
        const { witnessTakenOver } = await import('../database/migrations/witnessTakenOver.js');
        await witnessTakenOver(db);
        expect(await db.all('SELECT atgames_unique_id AS id, taken_over_at AS at FROM witness_devices ORDER BY id')).toEqual([
            { id: 'own', at: null }, { id: 'shared', at: null }, { id: 'taken', at: '2026-12-10 10:00:00' }]);
    });
});
