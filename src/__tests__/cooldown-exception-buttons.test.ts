import { describe, it, expect, beforeEach, vi } from 'vitest';
import crypto from 'crypto';
import { PermissionFlagsBits } from 'discord.js';
import { setupTestDb, createTestRoom, createTestTournament, createTestGame } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { GameRoomSettingsService } from '../services/GameRoomSettingsService.js';
import { PickAwardGate } from '../services/PickAwardGate.js';
import { CooldownOverrideService } from '../services/CooldownOverrideService.js';
import { getPlayerQueue, queueAndWait } from '../services/PickQueueService.js';
import { handleCooldownButton } from '../discord/cooldownOverrideButtons.js';
import { pickgame } from '../discord/commands/pickgame.js';
import { viewqueue } from '../discord/commands/viewqueue.js';
import { decisionButtons, askButton, parseCooldownButton, waitButtons } from '../utils/cooldownOverrideButtons.js';
import { drainBackgroundTasks } from '../utils/backgroundTasks.js';

/**
 * A6 on Discord: a press carries everything in the button's id (so it outlives
 * a restart), passes a command's gates, and only a room's admins may answer.
 */

const PLAYER = '111111111111111111';
const ADMIN = '999999999999999999';
const SERVER_ADMIN = '777777777777777777';
const GUILD = 'guild-rtx';
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

let roomId: string;
let tournamentId: string;

function press(customId: string, userId: string, o: { guildId?: string | null; serverAdmin?: boolean; roles?: string[]; channelId?: string } = {}) {
    const replies: string[] = [];
    let deferred: any;
    const interaction = {
        customId, guildId: o.guildId === undefined ? GUILD : o.guildId, channelId: o.channelId ?? 'channel-picks',
        user: { id: userId, username: 'someone' },
        member: { roles: o.roles ?? [] },
        memberPermissions: { has: (p: bigint) => !!o.serverAdmin && p === PermissionFlagsBits.Administrator },
        deferReply: async (x: unknown) => { deferred = x; },
        editReply: async (x: any) => { replies.push(typeof x === 'string' ? x : x.content); },
    } as any;
    return handleCooldownButton(interaction).then(handled => ({ handled, reply: replies.at(-1), deferred }));
}
const idOf = (rows: any, i = 0) => rows[0].components[i].custom_id as string;

async function held(name = 'Firepower'): Promise<string> {
    const db = await getDatabase();
    await db.run(`INSERT INTO global_games (id, name, type, platforms, features, status) VALUES (?, ?, 'pinball', '["vpx"]', '[]', 'approved')`, crypto.randomUUID(), name);
    await createTestGame(tournamentId, { name, status: 'COMPLETED', startDate: ago(3), endDate: ago(2) });
    const r = await queueAndWait({ roomId, tournamentId, gameName: name, forUserId: PLAYER });
    if (!r.ok) throw new Error(r.message);
    return r.game.id;
}
async function asked(): Promise<{ gameId: string; requestId: string }> {
    const gameId = await held();
    await CooldownOverrideService.request({ gameId, userId: PLAYER });
    return { gameId, requestId: (await request()).id };
}
const request = async () => (await getDatabase()).get('SELECT * FROM cooldown_override_requests');
const refusals = async () => (await getDatabase()).all(`SELECT event_type, severity, game_room_id FROM activity_log WHERE event_type = 'command_refused'`);

beforeEach(async () => {
    await setupTestDb();
    vi.stubEnv('DISCORD_BOT_TOKEN', '');
    const db = await getDatabase();
    roomId = await createTestRoom('rtx', 'RTX');
    await GameRoomSettingsService.set(roomId, 'ISCORED_ENABLED', 'false');
    await GameRoomSettingsService.set(roomId, 'DISCORD_GUILD_ID', GUILD);
    tournamentId = await createTestTournament(roomId, { name: 'Daily Grind' });
    await db.run('UPDATE tournaments SET winner_picks = 1, eligibility_days = 10, cooldown_overrides_enabled = 1 WHERE id = ?', tournamentId);
    await db.run('INSERT INTO game_room_admins (game_room_id, discord_user_id) VALUES (?, ?)', roomId, ADMIN);
    await db.run(`INSERT OR REPLACE INTO user_profiles (discord_user_id, display_name) VALUES (?, 'Boss'), (?, 'Tester')`, ADMIN, PLAYER);
    PickAwardGate.invalidate();
});

describe('the button ids', () => {
    it('round-trip, stay inside Discord\'s 100 characters, and leave other buttons alone', () => {
        const uuid = crypto.randomUUID();
        expect(parseCooldownButton(idOf(decisionButtons(uuid)))).toEqual({ kind: 'allow', requestId: uuid });
        expect(parseCooldownButton(idOf(decisionButtons(uuid), 1))).toEqual({ kind: 'deny', requestId: uuid });
        expect(parseCooldownButton(idOf(askButton(uuid)))).toEqual({ kind: 'ask', gameId: uuid });
        const rows = waitButtons({ tournamentId: uuid, globalGameId: crypto.randomUUID(), gameName: 'x' }, true)! as any;
        expect(rows[0].components.map((b: any) => b.label)).toEqual(['Queue and wait', 'Queue and ask for an exception']);
        for (const b of rows[0].components) expect(b.custom_id.length).toBeLessThanOrEqual(100);
        expect((waitButtons({ tournamentId: uuid, globalGameId: null, gameName: 'Star Wars: DE' }, false) as any)[0].components).toHaveLength(1);
        expect(parseCooldownButton(idOf(waitButtons({ tournamentId: uuid, globalGameId: null, gameName: 'Star Wars: DE' }, false))))
            .toEqual({ kind: 'wait', tournamentId: uuid, globalGameId: null, gameName: 'Star Wars: DE' });
        expect(waitButtons({ tournamentId: uuid, globalGameId: null, gameName: 'x'.repeat(80) }, true)).toBeNull();
        expect(parseCooldownButton('confirm_score')).toBeNull();
    });

    it('another command\'s button is not answered', async () => {
        expect(await press('confirm_score', PLAYER)).toEqual({ handled: false, reply: undefined, deferred: undefined });
    });
});

describe('Allow once and Deny', () => {
    it('a room admin allows it, privately; the next press hears who decided', async () => {
        const { gameId, requestId } = await asked();
        const first = await press(idOf(decisionButtons(requestId)), ADMIN);
        expect(first.deferred).toEqual({ ephemeral: true });
        expect(first.reply).toBe('Allowed once. **Firepower** plays at their next turn in **Daily Grind**.');
        expect((await (await getDatabase()).get('SELECT cooldown_override_granted_at AS g FROM games WHERE id = ?', gameId)).g).toBeTruthy();
        const second = await press(idOf(decisionButtons(requestId), 1), SERVER_ADMIN, { serverAdmin: true });
        expect(second.reply).toBe('Boss already allowed this request.');
        expect((await request()).resolved_by).toBe(ADMIN);
    });

    it('an administrator of the linked server may answer; the player and other members may not', async () => {
        const { requestId } = await asked();
        for (const who of [PLAYER, '555555555555555555']) {
            expect((await press(idOf(decisionButtons(requestId)), who)).reply).toBe('Only the room\'s admins can answer this.');
        }
        expect((await request()).status).toBe('pending');
        await drainBackgroundTasks();
        expect(await refusals()).toEqual([1, 2].map(() => ({ event_type: 'command_refused', severity: 'problem', game_room_id: roomId })));
        expect((await press(idOf(decisionButtons(requestId), 1), SERVER_ADMIN, { serverAdmin: true })).reply).toContain('Denied.');
        expect((await request()).status).toBe('denied');
    });

    it('not from another server, whatever the person is there, and not where the room turned the command off', async () => {
        const { requestId } = await asked();
        const other = await createTestRoom('other', 'Other');
        await GameRoomSettingsService.set(other, 'DISCORD_GUILD_ID', 'guild-other');
        const foreign = await press(idOf(decisionButtons(requestId)), SERVER_ADMIN, { guildId: 'guild-other', serverAdmin: true });
        expect(foreign.reply).toContain('belongs to a room this server is not linked to');

        await GameRoomSettingsService.set(roomId, 'DISCORD_COMMAND_POLICY', JSON.stringify({ commands: { 'nominate-picker': { enabled: false } } }));
        await press(idOf(decisionButtons(requestId)), ADMIN);
        expect((await request()).status).toBe('pending');
    });

    it('a press on a request that closed says why', async () => {
        const { gameId, requestId } = await asked();
        await (await getDatabase()).run('DELETE FROM games WHERE id = ?', gameId);
        expect((await press(idOf(decisionButtons(requestId)), ADMIN)).reply).toBe('This request is closed. The pick is no longer in the queue.');
        expect((await press('cdx:allow:nothing', ADMIN)).reply).toBe('That request is gone.');
    });
});

describe('the player\'s buttons', () => {
    it('ask works from a direct message, and only on their own pick', async () => {
        const gameId = await held();
        expect((await press(idOf(askButton(gameId)), ADMIN)).reply).toBe('That pick is not in your queue any more.');
        expect((await press(idOf(askButton(gameId)), PLAYER, { guildId: null })).reply).toContain('Asked.');
        expect(await request()).toMatchObject({ game_id: gameId, status: 'pending' });
    });

    it('/pick-game names the wait and offers the buttons; pressing one queues it on hold', async () => {
        await held('Firepower');
        await (await getDatabase()).run(`DELETE FROM games WHERE status = 'QUEUED'`);
        const replies: any[] = [];
        await pickgame.execute({
            user: { id: PLAYER, tag: 'x', displayName: 'Tester' }, guildId: GUILD,
            options: {
                getString: (n: string) => n === 'tournament' ? 'Daily Grind' : n === 'game' ? 'Firepower' : null,
                getBoolean: () => null, getUser: () => null,
            },
            deferReply: async () => {}, editReply: async (p: unknown) => { replies.push(p); }, reply: async (p: unknown) => { replies.push(p); },
        } as any);
        const { content, components } = replies.at(-1);
        expect(content).toContain('It can play in **Daily Grind** again in 7 days');
        expect((await press(idOf(components, 1), PLAYER)).reply)
            .toBe('**Firepower** is in your queue for **Daily Grind** and waits for its cooldown (7 days left). The room\'s admins have your request.');
        expect((await getPlayerQueue(tournamentId, PLAYER))[0]).toMatchObject({ name: 'Firepower', held: true, exception: { state: 'pending', canAsk: false } });
        expect((await press(idOf(components, 0), PLAYER)).reply).toContain('already in your queue');
    });

    it('/view-queue says where a waiting pick stands', async () => {
        const gameId = await held();
        const show = async () => {
            const replies: any[] = [];
            await viewqueue.execute({
                user: { id: PLAYER, tag: 'x' }, guildId: GUILD, options: { getString: () => null },
                deferReply: async () => {}, editReply: async (p: unknown) => { replies.push(p); }, reply: async (p: unknown) => { replies.push(p); },
            } as any);
            return String(replies.at(-1)?.content ?? replies.at(-1));
        };
        expect(await show()).toContain('Firepower — on hold (cooldown, 7d left)');
        await CooldownOverrideService.request({ gameId, userId: PLAYER });
        expect(await show()).toContain('exception asked');
        await CooldownOverrideService.allow({ gameId, roomId, by: { userId: ADMIN, name: null }, via: 'web' });
        expect(await show()).toContain('allowed once by an admin');
    });
});
