import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import crypto from 'crypto';
import { setupTestDb, createTestRoom, createTestTournament, createTestGame } from './helpers.js';

const { channelPosts, postEdits, dms } = vi.hoisted(() => ({
    channelPosts: [] as Array<{ channelId: string; embed: any; opts: any }>,
    postEdits: [] as Array<{ channelId: string; messageId: string; embed: any }>,
    dms: [] as Array<{ userId: string; content: string; context: any }>,
}));
vi.mock('../utils/discord.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../utils/discord.js')>()),
    resolveAnnouncementChannelId: vi.fn(async () => 'channel-picks'),
    sendChannelEmbed: vi.fn(async (channelId: string, embed: any, opts: any) => {
        channelPosts.push({ channelId, embed: embed.toJSON(), opts });
        return { threadId: null, messageId: `msg-${channelPosts.length}` };
    }),
    closeChannelEmbed: vi.fn(async (channelId: string, messageId: string, embed: any) => {
        postEdits.push({ channelId, messageId, embed: embed.toJSON() });
        return true;
    }),
    sendDirectMessage: vi.fn(async (userId: string, content: string, context: any) => {
        dms.push({ userId, content, context });
        return true;
    }),
}));

// Five picks a minute per address is the route's own rule, not this file's subject.
vi.mock('../api/rateLimit.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../api/rateLimit.js')>()),
    pickLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import { getDatabase } from '../database/database.js';
import { signToken } from '../api/auth.js';
import { TournamentEngine } from '../engine/TournamentEngine.js';
import { TimeoutManager } from '../engine/TimeoutManager.js';
import { PickAwardGate } from '../services/PickAwardGate.js';
import { PickAlertService } from '../services/PickAlertService.js';
import { PickDispositionService } from '../services/PickDispositionService.js';
import { PICK_QUEUE_MAX, getPlayerQueue, queueAndWait } from '../services/PickQueueService.js';
import { CooldownOverrideService } from '../services/CooldownOverrideService.js';
import { GameRoomService } from '../services/GameRoomService.js';
import { GameRoomSettingsService } from '../services/GameRoomSettingsService.js';
import { NotificationService } from '../services/NotificationService.js';
import { TournamentService } from '../services/TournamentService.js';
import { AccountDeletionService } from '../services/AccountDeletionService.js';
import { drainBackgroundTasks } from '../utils/backgroundTasks.js';

/**
 * A6: a player can queue a table that is in cooldown (it waits, on hold), and
 * can ask an admin to allow it once. The exception is one column on the queued
 * row, honoured by every path that can start a queued game, and used up by it.
 */

const PLAYER = '111111111111111111';
const OTHER = '222222222222222222';
const ADMIN = '999999999999999999';
const ADMIN2 = '888888888888888888';
const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const admin = { userId: ADMIN, name: 'RoomAdmin' };

let roomId: string;
let tournamentId: string;
let app: express.Express;

async function catalogue(name: string) {
    const db = await getDatabase();
    await db.run(
        `INSERT INTO global_games (id, name, type, platforms, features, status) VALUES (?, ?, 'pinball', '["vpx"]', '[]', 'approved')`,
        crypto.randomUUID(), name);
}
/** `name` was played here `days` days ago; the cooldown is 10 days. */
const played = (name: string, days = 3) =>
    createTestGame(tournamentId, { name, status: 'COMPLETED', startDate: ago(days), endDate: ago(days - 1) });

const game = async (id: string) => (await getDatabase()).get('SELECT * FROM games WHERE id = ?', id);
const requests = async () => (await getDatabase()).all('SELECT * FROM cooldown_override_requests ORDER BY requested_at');
const activity = async () => (await getDatabase()).all(
    `SELECT event_type, category, severity, canonical_user_id, actor_user_id FROM activity_log WHERE event_type LIKE 'cooldown_exception%' ORDER BY id`);

async function waiting(name = 'Firepower', userId = PLAYER): Promise<string> {
    await catalogue(name);
    await played(name);
    const r = await queueAndWait({ roomId, tournamentId, gameName: name, forUserId: userId });
    if (!r.ok) throw new Error(r.message);
    return r.game.id;
}
async function openPick(userId = PLAYER): Promise<string> {
    const id = crypto.randomUUID();
    await (await getDatabase()).run(
        `INSERT INTO games (id, tournament_id, name, status, picker_discord_id, picker_type, picker_designated_at, game_room_id)
         VALUES (?, ?, '[Pending Pick]', 'QUEUED', ?, 'WINNER', ?, ?)`,
        id, tournamentId, userId, new Date().toISOString(), roomId);
    return id;
}
const set = async (sql: string, ...params: unknown[]) => (await getDatabase()).run(`UPDATE tournaments SET ${sql} WHERE id = ?`, ...params, tournamentId);
const ask = (gameId: string, userId = PLAYER) => CooldownOverrideService.request({ gameId, userId, roomId });
const decide = (requestId: string, decision: 'approved' | 'denied', by = admin) =>
    CooldownOverrideService.resolve({ requestId, roomId, decision, by, via: 'web' });

const token = (userId: string, role = 'player', rooms: string[] = []) =>
    `Bearer ${signToken({ role, gameRoomIds: rooms, discordId: userId, username: role === 'player' ? 'Tester' : 'RoomAdmin' } as never)}`;
const pick = (body: object, userId = PLAYER) =>
    request(app).post(`/api/rooms/${roomId}/pick-game`).set('Authorization', token(userId)).send({ tournamentId, ...body });

beforeEach(async () => {
    await setupTestDb();
    channelPosts.length = 0; postEdits.length = 0; dms.length = 0;
    vi.stubEnv('DISCORD_BOT_TOKEN', 'test-token');
    const db = await getDatabase();
    roomId = await createTestRoom('rtx', 'RTX');
    await GameRoomSettingsService.set(roomId, 'ISCORED_ENABLED', 'false');
    tournamentId = await createTestTournament(roomId, { name: 'Daily Grind' });
    await set('winner_picks = 1, auto_pick = 0, eligibility_days = 10, cooldown_overrides_enabled = 1');
    for (const [id, name] of [[PLAYER, 'Tester'], [OTHER, 'Rival'], [ADMIN, 'Boss'], [ADMIN2, 'Deputy']]) {
        await db.run('INSERT OR REPLACE INTO user_profiles (discord_user_id, display_name) VALUES (?, ?)', id, name);
    }
    await db.run(`INSERT INTO game_room_admins (game_room_id, discord_user_id) VALUES (?, ?), (?, ?)`, roomId, ADMIN, roomId, ADMIN2);
    PickAwardGate.invalidate();
    app = express();
    app.use(express.json());
    app.use('/api/rooms', (await import('../api/routes/rooms.js')).default);
});

describe('queue and wait', () => {
    it('refuses as before without a choice, and says how long and whether a player may ask', async () => {
        await catalogue('Firepower');
        await played('Firepower');
        const res = await pick({ gameName: 'Firepower' });
        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({ error: '"Firepower" is in cooldown for 7 more days', code: 'COOLDOWN', daysLeft: 7, canAsk: true });
        await set('cooldown_overrides_enabled = 0');
        expect((await pick({ gameName: 'Firepower' })).body.canAsk).toBe(false);
    });

    it('queues it on hold at the front, with the setting off too, and starts nothing even with a free slot and an open pick', async () => {
        await set('cooldown_overrides_enabled = 0');
        await catalogue('Firepower');
        await played('Firepower');
        const slot = await openPick();
        const engine = TournamentEngine.getInstance();
        const ready = await engine.queueGame(tournamentId, 'Cactus Canyon', undefined, undefined, PLAYER);

        const res = await pick({ gameName: 'firepower', onCooldown: 'wait' });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ status: 'waiting', gameName: 'Firepower', daysLeft: 7, asked: false });
        expect((await getPlayerQueue(tournamentId, PLAYER)).map(g => [g.name, g.held, g.daysUntilAvailable]))
            .toEqual([['Firepower', true, 7], ['Cactus Canyon', false, null]]);
        // The open pick is still open, and the next pick that can start is the other one.
        expect((await game(slot)).name).toBe('[Pending Pick]');
        expect((await engine.nextEligibleQueuedFor(tournamentId, PLAYER))?.id).toBe(ready.id);
    });

    it('counts toward the queue cap and may not be queued twice', async () => {
        await waiting('Firepower');
        const twice = await pick({ gameName: 'Firepower', onCooldown: 'ask' });
        expect(twice.status).toBe(409);
        expect(twice.body.error).toContain('already in your queue');

        const db = await getDatabase();
        for (let i = 1; i < PICK_QUEUE_MAX; i++) {
            await db.run(`INSERT INTO games (id, tournament_id, name, status, picker_discord_id, queue_order) VALUES (?, ?, ?, 'QUEUED', ?, ?)`,
                crypto.randomUUID(), tournamentId, `Filler ${i}`, PLAYER, i);
        }
        await catalogue('Space Shuttle');
        await played('Space Shuttle');
        const full = await pick({ gameName: 'Space Shuttle', onCooldown: 'wait' });
        expect(full.status).toBe(400);
        expect(full.body.code).toBe('QUEUE_FULL');
    });

    it('is refused where a poll picks', async () => {
        await catalogue('Firepower');
        await played('Firepower');
        await set('poll_picks = 1');
        const res = await pick({ gameName: 'Firepower', onCooldown: 'ask' });
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('POLL_PICKED');
        expect(await requests()).toHaveLength(0);
    });

    it('does not light the Picks badge, does not make a player "set" for the rotation, and plays when the cooldown ends', async () => {
        const id = await waiting();
        expect(await PickAlertService.getAlerts(roomId, PLAYER)).toMatchObject({ count: 0, ineligible: [] });
        expect(await PickDispositionService.hasQueueOrDisposition(tournamentId, PLAYER)).toBe(false);

        await (await getDatabase()).run(`UPDATE games SET start_date = ?, end_date = ? WHERE status = 'COMPLETED'`, ago(30), ago(29));
        expect(await PickDispositionService.hasQueueOrDisposition(tournamentId, PLAYER)).toBe(true);
        expect((await getPlayerQueue(tournamentId, PLAYER))[0]).toMatchObject({ held: true, daysUntilAvailable: 0 });
        expect((await TournamentEngine.getInstance().nextEligibleQueuedFor(tournamentId, PLAYER))?.id).toBe(id);
    });
});

describe('asking', () => {
    it('keeps the pick queued and posts the request once, naming the tournament, pinging the admins, with both buttons', async () => {
        await catalogue('Firepower');
        await played('Firepower');
        const res = await pick({ gameName: 'Firepower', onCooldown: 'ask' });
        expect(res.body).toMatchObject({ status: 'waiting', asked: true, askError: null });
        await drainBackgroundTasks();

        expect(await requests()).toMatchObject([{
            game_room_id: roomId, requester_user_id: PLAYER, days_remaining_at_request: 7, status: 'pending', discord_message_id: 'msg-1',
        }]);
        expect(channelPosts).toHaveLength(1);
        const { embed, opts } = channelPosts[0]!;
        expect(embed.title).toContain('Daily Grind');
        expect(embed.description).toContain('Daily Grind');
        expect(embed.description).toContain('**Tester** asks to play **Firepower**');
        expect(JSON.stringify(embed)).not.toMatch(/\d{17,}/);
        expect([...opts.pingUserIds].sort()).toEqual([ADMIN2, ADMIN].sort());
        expect(opts.components[0].components.map((b: any) => b.label)).toEqual(['Allow once', 'Deny']);
        expect(await activity()).toMatchObject([{ event_type: 'cooldown_exception_requested', canonical_user_id: PLAYER }]);
    });

    it('one waiting request per pick, two per player in a tournament; another player has their own two', async () => {
        const a = await waiting('Firepower');
        const b = await waiting('Space Shuttle');
        const c = await waiting('Black Knight');
        await ask(a);
        await expect(ask(a)).rejects.toMatchObject({ code: 'ALREADY_ASKED' });
        await ask(b);
        await expect(ask(c)).rejects.toMatchObject({ code: 'TOO_MANY' });
        expect((await getPlayerQueue(tournamentId, PLAYER)).find(g => g.id === c)?.exception).toEqual({ state: 'none', canAsk: false });
        const d = await waiting('Gorgar', OTHER);
        await ask(d, OTHER);
        expect((await requests()).filter(r => r.status === 'pending')).toHaveLength(3);
        await drainBackgroundTasks();
        // Every refusal is on the activity log as a problem.
        expect((await activity()).filter(r => r.severity === 'problem')).toHaveLength(2);
    });

    it('two presses at the same moment make one request', async () => {
        const id = await waiting();
        const results = await Promise.allSettled([ask(id), ask(id), ask(id)]);
        expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
        expect(await requests()).toHaveLength(1);
    });

    it('is refused with the setting off, while paused, for another player\'s pick, and for a pick not in cooldown', async () => {
        const id = await waiting();
        await expect(ask(id, OTHER)).rejects.toMatchObject({ code: 'NOT_FOUND' });
        await set('cooldown_overrides_enabled = 0');
        await expect(ask(id)).rejects.toMatchObject({ code: 'TURNED_OFF' });
        await set('cooldown_overrides_enabled = 1, is_active = 0');
        await expect(ask(id)).rejects.toMatchObject({ code: 'PAUSED' });
        await set('is_active = 1, eligibility_days = 1');
        await expect(ask(id)).rejects.toMatchObject({ code: 'NOT_IN_COOLDOWN' });
    });

    it('with the setting off, "ask" still queues the pick and says why nobody was asked', async () => {
        await set('cooldown_overrides_enabled = 0');
        await catalogue('Firepower');
        await played('Firepower');
        const res = await pick({ gameName: 'Firepower', onCooldown: 'ask' });
        expect(res.body).toMatchObject({ status: 'waiting', asked: false });
        expect(res.body.askError).toContain('does not take requests');
        expect(await getPlayerQueue(tournamentId, PLAYER)).toHaveLength(1);
    });

    it('a no holds for the whole cooldown, also when the pick is removed and queued again', async () => {
        const id = await waiting();
        await ask(id);
        await decide((await requests())[0].id, 'denied');
        expect((await getPlayerQueue(tournamentId, PLAYER))[0]!.exception).toEqual({ state: 'denied', canAsk: false });
        await (await getDatabase()).run('DELETE FROM games WHERE id = ?', id);
        const again = await queueAndWait({ roomId, tournamentId, gameName: 'Firepower', forUserId: PLAYER, ask: true });
        expect(again).toMatchObject({ ok: true, asked: false });
        expect((again as any).askError).toContain('already said no');
    });
});

describe('the answer', () => {
    it('two admins at once: the first wins and the second is told who decided', async () => {
        const id = await waiting();
        await ask(id);
        const requestId = (await requests())[0].id;
        const [yes, no] = await Promise.allSettled([
            decide(requestId, 'approved'), decide(requestId, 'denied', { userId: ADMIN2, name: 'Deputy' }),
        ]);
        const lost = [yes, no].filter(r => r.status === 'rejected') as PromiseRejectedResult[];
        expect(lost).toHaveLength(1);
        const row = (await requests())[0];
        const winner = row.resolved_by === ADMIN ? 'Boss already allowed' : 'Deputy already denied';
        expect(lost[0]!.reason.code).toBe('ALREADY_DECIDED');
        expect(lost[0]!.reason.message).toContain(winner);
        expect(!!(await game(id)).cooldown_override_granted_at).toBe(row.status === 'approved');
    });

    it('over HTTP: room admins only, 409 with the name for the second, and an audit and activity row', async () => {
        const id = await waiting();
        await ask(id);
        const url = `/api/rooms/${roomId}/admin/pick-exceptions`;
        const boss = token(ADMIN, 'room_admin', [roomId]);
        expect((await request(app).get(url).set('Authorization', token(PLAYER))).status).toBe(403);
        expect((await request(app).get(`${url}/count`).set('Authorization', boss)).body).toEqual({ count: 1 });
        const list = (await request(app).get(url).set('Authorization', boss)).body.requests;
        expect(list).toMatchObject([{ gameName: 'Firepower', tournamentName: 'Daily Grind', playerName: 'Tester', daysLeft: 7 }]);
        expect(JSON.stringify(list)).not.toContain(PLAYER);

        const first = await request(app).post(`${url}/${list[0].id}/decide`).set('Authorization', boss).send({ decision: 'allow' });
        expect(first.body).toMatchObject({ gameName: 'Firepower', started: false });
        const second = await request(app).post(`${url}/${list[0].id}/decide`)
            .set('Authorization', token(ADMIN2, 'room_admin', [roomId])).send({ decision: 'deny' });
        expect(second.status).toBe(409);
        expect(second.body).toMatchObject({ code: 'ALREADY_DECIDED', error: 'Boss already allowed this request.' });
        await drainBackgroundTasks();
        expect((await activity()).map(a => a.event_type)).toEqual([
            'cooldown_exception_requested', 'cooldown_exception_allowed', 'cooldown_exception_refused']);
        expect(await (await getDatabase()).get(`SELECT actor, target_id FROM audit_log WHERE action = 'cooldown_exception.allowed'`))
            .toEqual({ actor: ADMIN, target_id: id });
        // The Discord post says who decided.
        expect(postEdits.at(-1)).toMatchObject({ messageId: 'msg-1' });
        expect(postEdits.at(-1)!.embed.description).toContain('Allowed by **Boss**');
    });

    it('a request of another room is not found', async () => {
        const id = await waiting();
        await ask(id);
        await expect(CooldownOverrideService.resolve({
            requestId: (await requests())[0].id, roomId: await createTestRoom('other', 'Other'), decision: 'approved', by: admin, via: 'web',
        })).rejects.toMatchObject({ code: 'NOT_FOUND' });
        expect((await requests())[0].status).toBe('pending');
    });

    it('an admin may allow with no request, which also answers a waiting one; never with the setting off', async () => {
        const a = await waiting('Firepower');
        const b = await waiting('Space Shuttle');
        await ask(b);
        const allow = (gameId: string) => request(app).post(`/api/rooms/${roomId}/admin/queued-picks/${gameId}/allow-once`)
            .set('Authorization', token(ADMIN, 'room_admin', [roomId]));
        expect((await allow(a)).body).toMatchObject({ started: false });
        expect((await allow(a)).body.code).toBe('ALREADY_ALLOWED');
        expect((await allow(b)).status).toBe(200);
        expect((await requests())[0]).toMatchObject({ status: 'approved', resolved_by: ADMIN });
        const c = await waiting('Black Knight');
        await set('cooldown_overrides_enabled = 0');
        expect((await allow(c)).body.code).toBe('TURNED_OFF');
    });

    it('an admin queueing for a player can let it wait or allow it at once', async () => {
        await catalogue('Firepower');
        await played('Firepower');
        const post = (body: object) => request(app).post(`/api/rooms/${roomId}/admin/tournaments/${tournamentId}/queue`)
            .set('Authorization', token(ADMIN, 'room_admin', [roomId])).send({ forUserId: PLAYER, gameName: 'Firepower', ...body });
        expect((await post({})).body).toMatchObject({ code: 'COOLDOWN', daysLeft: 7, canAllow: true });
        const res = await post({ onCooldown: 'allow' });
        expect(res.body).toMatchObject({ waiting: true, allowed: true, started: false, allowError: null });
        expect(res.body.queue[0].exception.state).toBe('allowed');
    });
});

describe('every path that can start a queued game', () => {
    let id: string;
    beforeEach(async () => {
        id = await waiting();
        await (await getDatabase()).run(
            `UPDATE games SET queue_order = 2 WHERE id = ?`, id);
    });
    const grant = async () => { await CooldownOverrideService.allow({ gameId: id, roomId, by: admin, via: 'web' }); };
    const expectUsed = async (rowId = id) => {
        const row = await game(rowId);
        expect(row).toMatchObject({ status: 'ACTIVE', queue_held_at: null, cooldown_override_granted_at: null, queue_wait_chosen: 0, queue_order: null });
    };

    it('the walker: skipped while on hold, first once allowed', async () => {
        const engine = TournamentEngine.getInstance();
        const ready = await engine.queueGame(tournamentId, 'Cactus Canyon', undefined, undefined, PLAYER);
        expect((await engine.nextEligibleQueuedFor(tournamentId, PLAYER))?.id).toBe(ready.id);
        await grant();
        expect((await engine.nextEligibleQueuedFor(tournamentId, PLAYER))?.id).toBe(id);
    });

    it('a free slot at a rotation: skipped, then used, and the log says an exception was used', async () => {
        const engine = TournamentEngine.getInstance();
        await engine.runMaintenance(tournamentId);
        expect((await game(id)).status).toBe('QUEUED');
        await grant();
        await engine.runMaintenance(tournamentId);
        await expectUsed();
        const log = await (await getDatabase()).get(`SELECT details FROM rotation_events WHERE game_id = ? AND event_type = 'game_activated'`, id);
        expect(JSON.parse(log.details)).toMatchObject({ cooldownException: true });
    });

    it('a rotation that closes the running game: the winner\'s allowed pick plays, and is spent', async () => {
        const db = await getDatabase();
        const live = await createTestGame(tournamentId, { name: 'Taxi', status: 'ACTIVE', startDate: ago(1) });
        await db.run(
            `INSERT INTO submissions (id, game_id, discord_user_id, submitted_by_user_id, iscored_username, score, timestamp) VALUES (?, ?, 'COMMUNITY', ?, 'Tester', 500, ?)`,
            `${live}-tester`, live, PLAYER, new Date().toISOString());
        await grant();
        expect((await game(id)).status).toBe('QUEUED'); // the running game is not touched
        expect((await game(live)).status).toBe('ACTIVE');
        await TournamentEngine.getInstance().runMaintenance(tournamentId);
        await expectUsed();
        // One time only: the same table is in cooldown again for this player.
        const next = await queueAndWait({ roomId, tournamentId, gameName: 'Firepower', forUserId: PLAYER });
        expect(next).toMatchObject({ ok: true });
        expect((await getPlayerQueue(tournamentId, PLAYER))[0]!.exception?.state).toBe('none');
    });

    it('the pick timeout: a pick on hold is not used, an allowed one is', async () => {
        const db = await getDatabase();
        const won = await played('Taxi', 1);
        for (const [who, score] of [[ADMIN, 900], [OTHER, 800], [PLAYER, 700]] as const) {
            await db.run(
                `INSERT INTO submissions (id, game_id, discord_user_id, submitted_by_user_id, iscored_username, score, timestamp) VALUES (?, ?, 'COMMUNITY', ?, ?, ?, ?)`,
                `${won}-${who}`, won, who, `p${score}`, score, new Date().toISOString());
        }
        const expire = async () => {
            const slot = await openPick(OTHER);
            await (TimeoutManager.getInstance() as any).pivotToThirdPlaceQueue({
                id: slot, tournamentId, name: '[Pending Pick]', status: 'QUEUED', pickerDiscordId: OTHER, wonGameId: won,
            });
            return slot;
        };
        await expire();
        expect((await game(id)).status).toBe('QUEUED');

        await db.run(`DELETE FROM games WHERE name = '[Pending Pick]'`);
        await grant();
        const slot = await expire();
        // This path starts the game on the open slot's own row; the queued row goes, and its exception with it.
        expect(await game(id)).toBeUndefined();
        expect(await game(slot)).toMatchObject({ name: 'Firepower', status: 'ACTIVE', cooldown_override_granted_at: null, queue_held_at: null });
    });

    it('the player\'s open pick: an approval starts it at once and spends the open pick', async () => {
        const slot = await openPick();
        await ask(id);
        const result = await decide((await requests())[0].id, 'approved');
        expect(result.started).toBe(true);
        await expectUsed();
        expect(await game(slot)).toBeUndefined();
    });

    it('an open pick while every slot is taken: it waits for the next turn', async () => {
        await createTestGame(tournamentId, { name: 'Taxi', status: 'ACTIVE' });
        const slot = await openPick();
        await ask(id);
        expect((await decide((await requests())[0].id, 'approved')).started).toBe(false);
        expect(await game(id)).toMatchObject({ status: 'QUEUED' });
        expect((await game(slot)).name).toBe('[Pending Pick]');
        expect((await game(id)).cooldown_override_granted_at).toBeTruthy();
    });

    it('the web pick of a game that was allowed: starts it on an open pick, else says it plays next turn', async () => {
        await grant();
        const early = await pick({ gameName: 'Firepower' });
        expect(early.status).toBe(409);
        expect(early.body.code).toBe('ALREADY_ALLOWED');
        await openPick();
        expect((await pick({ gameName: 'Firepower' })).body).toMatchObject({ status: 'activated', gameName: 'Firepower' });
        await expectUsed();
        expect(await (await getDatabase()).all(`SELECT id FROM games WHERE status = 'ACTIVE'`)).toHaveLength(1);
    });

    it('an admin starting it by hand, from Game States or by name, spends the exception too', async () => {
        await grant();
        const res = await request(app).patch(`/api/rooms/${roomId}/admin/game-states/${id}/status`)
            .set('Authorization', token(ADMIN, 'room_admin', [roomId])).send({ status: 'ACTIVE', confirm: true });
        expect(res.status).toBe(200);
        await expectUsed();

        const second = await waiting('Space Shuttle');
        await CooldownOverrideService.allow({ gameId: second, roomId, by: admin, via: 'web' });
        await TournamentEngine.getInstance().activateGame(tournamentId, 'Space Shuttle', undefined, undefined, false, { actor: 'admin:x', source: 'admin_manual' }, { promoteQueued: true });
        await expectUsed(second);
    });

    it('an allowed pick never starts beside its own live round', async () => {
        await grant();
        await createTestGame(tournamentId, { name: 'Firepower', status: 'ACTIVE' });
        await set('max_active_games = 3');
        await openPick();
        expect(await TournamentEngine.getInstance().startGrantedPick(id, 'x', 'web_pick')).toBe('waiting');
        expect(await TournamentEngine.getInstance().nextEligibleQueuedFor(tournamentId, PLAYER)).toBeNull();
    });
});

describe('closing a request', () => {
    let id: string;
    beforeEach(async () => { id = await waiting(); await ask(id); await drainBackgroundTasks(); });
    const closed = async (reason: string) => {
        await CooldownOverrideService.settle();
        await drainBackgroundTasks();
        expect((await requests())[0]).toMatchObject({ status: 'expired', close_reason: reason });
        expect(postEdits).toHaveLength(1);
        expect((await activity()).at(-1)?.event_type).toBe('cooldown_exception_closed');
        await expect(decide((await requests())[0].id, 'approved')).rejects.toMatchObject({ code: 'CLOSED' });
    };

    it('the pick is removed', async () => {
        await request(app).delete(`/api/rooms/${roomId}/queue/${id}`).set('Authorization', token(PLAYER)).expect(200);
        await closed('left_queue');
        expect((await requests())[0].game_id).toBeNull();
    });
    it('the pick is replaced by another table', async () => {
        await (await getDatabase()).run(`UPDATE games SET name = 'Taxi' WHERE id = ?`, id);
        await closed('left_queue');
    });
    it('the pick is started', async () => {
        await TournamentEngine.getInstance().activateGame(tournamentId, 'Firepower', undefined, undefined, false, { actor: 'x', source: 'admin_manual' }, { promoteQueued: true });
        await closed('left_queue');
    });
    it('the cooldown ends by itself', async () => {
        await (await getDatabase()).run(`UPDATE games SET start_date = ?, end_date = ? WHERE status = 'COMPLETED'`, ago(30), ago(29));
        await closed('cooldown_over');
    });
    it('seven days pass, and it may be asked again', async () => {
        const db = await getDatabase();
        await db.run('UPDATE cooldown_override_requests SET requested_at = ?', ago(6.9));
        await CooldownOverrideService.settle();
        expect((await requests())[0].status).toBe('pending');
        await db.run('UPDATE cooldown_override_requests SET requested_at = ?', ago(7));
        await closed('seven_days');
        await ask(id);
    });
    it('the tournament ends; a pause keeps it', async () => {
        await set('is_active = 0');
        await CooldownOverrideService.settle();
        expect((await requests())[0].status).toBe('pending');
        await set('season_finished_at = ?', new Date().toISOString());
        await closed('tournament_ended');
    });
    it('the setting is turned off in the form, at once', async () => {
        const t = await (await getDatabase()).get('SELECT * FROM tournaments WHERE id = ?', tournamentId);
        await TournamentService.update(tournamentId, { ...t, cadence: {}, winner_picks: true, is_active: true, cooldown_overrides_enabled: false } as never);
        expect((await requests())[0]).toMatchObject({ status: 'expired', close_reason: 'turned_off' });
        await closed('turned_off');
    });
    it('the tournament is deleted: the requests go with it', async () => {
        await TournamentService.delete(tournamentId);
        expect(await requests()).toHaveLength(0);
    });
    it('the room is deleted: every request of it goes, open or answered, and no other room\'s', async () => {
        const db = await getDatabase();
        await ask(await waiting('Gorgar', OTHER), OTHER);
        await decide((await requests()).find(r => r.requester_user_id === OTHER)!.id, 'denied');
        const otherRoom = await createTestRoom('other-room', 'Other Room');
        const otherTournament = await createTestTournament(otherRoom, { name: 'Elsewhere' });
        await db.run(
            `INSERT INTO cooldown_override_requests (id, game_room_id, tournament_id, game_name, requester_user_id, days_remaining_at_request, requested_at)
             VALUES ('elsewhere', ?, ?, 'Taxi', ?, 5, ?)`, otherRoom, otherTournament, PLAYER, ago(0));
        expect(await requests()).toHaveLength(3);
        await GameRoomService.delete(roomId);
        expect((await requests()).map(r => r.id)).toEqual(['elsewhere']);
        expect(await db.all('PRAGMA foreign_key_check')).toEqual([]);
    });
    it('an unused exception is taken back once the cooldown has ended by itself', async () => {
        await decide((await requests())[0].id, 'approved');
        await CooldownOverrideService.settle();
        expect((await game(id)).cooldown_override_granted_at).toBeTruthy();
        await (await getDatabase()).run(`UPDATE games SET start_date = ?, end_date = ? WHERE status = 'COMPLETED'`, ago(30), ago(29));
        await CooldownOverrideService.settle();
        expect((await game(id)).cooldown_override_granted_at).toBeNull();
    });
    it('deleting an account takes its requests and its name off the answers it gave', async () => {
        const other = await waiting('Gorgar', OTHER);
        await ask(other, OTHER);
        const mine = (await requests()).find(r => r.requester_user_id === OTHER)!;
        await decide(mine.id, 'denied', { userId: PLAYER, name: 'Tester' });
        await AccountDeletionService.anonymizeUser(PLAYER, { actor: 'self' });
        expect(await requests()).toMatchObject([{ requester_user_id: OTHER, resolved_by: null }]);
    });
});

describe('notifications, off unless chosen', () => {
    it('pickHeld: once, when a rotation first passes over a pick, with the button; then the answer', async () => {
        const engine = TournamentEngine.getInstance();
        await played('Firepower');
        const q = await engine.queueGame(tournamentId, 'Firepower', undefined, undefined, PLAYER);
        await engine.nextEligibleQueuedFor(tournamentId, PLAYER);
        await drainBackgroundTasks();
        expect(dms).toHaveLength(0);

        await (await getDatabase()).run('UPDATE games SET queue_held_at = NULL WHERE id = ?', q.id);
        await NotificationService.mergePrefs(PLAYER, { pickHeld: true });
        await engine.nextEligibleQueuedFor(tournamentId, PLAYER);
        await engine.nextEligibleQueuedFor(tournamentId, PLAYER);
        await drainBackgroundTasks();
        expect(dms).toHaveLength(1);
        expect(dms[0]).toMatchObject({ userId: PLAYER, context: { type: 'pickHeld' } });
        expect(dms[0]!.content).toContain('**Firepower** in **Daily Grind** is on hold');
        expect(dms[0]!.context.components[0].components[0].label).toBe('Ask for an exception');
    });

    it('pickHeld is not sent for a pick the player queued to wait, and has no button with the setting off', async () => {
        await NotificationService.mergePrefs(PLAYER, { pickHeld: true });
        await waiting('Firepower');
        await TournamentEngine.getInstance().nextEligibleQueuedFor(tournamentId, PLAYER);
        await drainBackgroundTasks();
        expect(dms).toHaveLength(0);

        await set('cooldown_overrides_enabled = 0');
        await played('Gorgar');
        await TournamentEngine.getInstance().queueGame(tournamentId, 'Gorgar', undefined, undefined, PLAYER);
        await TournamentEngine.getInstance().nextEligibleQueuedFor(tournamentId, PLAYER);
        await drainBackgroundTasks();
        expect(dms).toHaveLength(1);
        expect(dms[0]!.context.components).toBeUndefined();
    });

    it('overrideRequest: only the room admins who chose it', async () => {
        await NotificationService.mergePrefs(ADMIN2, { overrideRequest: true });
        await ask(await waiting());
        await drainBackgroundTasks();
        expect(dms.map(d => d.userId)).toEqual([ADMIN2]);
        expect(dms[0]!.content).toContain('/rtx/admin/pick-exceptions');
    });
});
