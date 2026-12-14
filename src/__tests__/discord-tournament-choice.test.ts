import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { setupTestDb, createTestRoom, createTestTournament, createTestGame } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { GameRoomSettingsService } from '../services/GameRoomSettingsService.js';
import { RoomMembershipService } from '../services/RoomMembershipService.js';
import { PickAwardGate } from '../services/PickAwardGate.js';
import { TournamentEngine } from '../engine/TournamentEngine.js';
import { activategame } from '../discord/commands/activategame.js';
import { deactivategame } from '../discord/commands/deactivategame.js';
import { pickgame } from '../discord/commands/pickgame.js';
import { forcemaintenance } from '../discord/commands/forcemaintenance.js';

/**
 * E28 — `/activate-game` and `/pick-game` looked their tournament up by bare
 * name over every room, so a tournament of the same name in another server
 * gave a wrong "not linked" refusal, and two rooms of one server got whichever
 * row came first. `/deactivate-game` never passed who was asking, so an
 * approval room refused its own members and admins.
 */

const GUILD = '5000000000000000001';
const OTHER_GUILD = '5000000000000000002';
const NAME = 'Weekly Grind';
const GAME = 'Fish Tales';

let userSeq = 0;
/** `/pick-game` has a 10 s per-user cooldown. */
const nextUser = () => `6000000000000000${String(++userSeq).padStart(3, '0')}`;

type Reply = { text: string; ephemeral: boolean };

function makeInteraction(strings: Record<string, string>, userId = nextUser(), guildId: string = GUILD) {
    const replies: Reply[] = [];
    let deferredEphemeral = false;
    const push = (p: unknown, ephemeral: boolean) => { replies.push({ text: typeof p === 'string' ? p : JSON.stringify(p), ephemeral }); };
    const interaction = {
        user: { id: userId, tag: 'Tester#0', displayName: 'Tester', toString: () => 'Tester' },
        guildId, channelId: 'chan', ephemeral: null as boolean | null,
        options: {
            getString: (n: string) => strings[n] ?? null,
            getBoolean: () => null, getUser: () => null,
        },
        deferReply: async (o?: { ephemeral?: boolean }) => { deferredEphemeral = o?.ephemeral === true; },
        reply: async (p: { ephemeral?: boolean }) => push(p, p.ephemeral === true),
        editReply: async (p: unknown) => push(p, deferredEphemeral),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any;
    return { interaction, replies };
}

type Command = typeof activategame;
async function run(command: Command, strings: Record<string, string>, userId?: string) {
    const { interaction, replies } = makeInteraction(strings, userId);
    await command.execute(interaction);
    return replies[replies.length - 1]!;
}

async function choices(command: Command, name: string, value = '', strings: Record<string, string> = {}) {
    let out: Array<{ name: string; value: string }> = [];
    await command.autocomplete!({
        guildId: GUILD, user: { id: 'typist' },
        options: { getFocused: () => ({ name, value }), getString: (n: string) => strings[n] ?? null },
        respond: async (c: typeof out) => { out = c; },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    return out;
}

/** A room linked to `guildId` running one tournament called `name`. */
async function room(slug: string, guildId = GUILD, name = NAME) {
    const roomId = await createTestRoom(slug, slug);
    await GameRoomSettingsService.set(roomId, 'DISCORD_GUILD_ID', guildId);
    await GameRoomSettingsService.set(roomId, 'ISCORED_ENABLED', 'false');
    return { roomId, tournamentId: await createTestTournament(roomId, { name }) };
}

const liveIn = async () => (await (await getDatabase()).all(
    `SELECT tournament_id AS t FROM games WHERE name = ? AND status IN ('ACTIVE', 'QUEUED')`, GAME)).map(r => r.t);

const savedGuild = process.env.DISCORD_GUILD_ID;
beforeEach(async () => {
    await setupTestDb();
    delete process.env.DISCORD_GUILD_ID;
    PickAwardGate.invalidate();
    vi.spyOn(TournamentEngine.getInstance(), 'announceGameActivated').mockResolvedValue(undefined as never);
    vi.spyOn(TournamentEngine.getInstance(), 'reorderIScoredLineup').mockResolvedValue(undefined);
    const db = await getDatabase();
    await db.run(`INSERT INTO global_games (id, name, type, platforms, status) VALUES ('ft', ?, 'pinball', '["vpx"]', 'approved')`, GAME);
});
afterEach(() => {
    vi.restoreAllMocks();
    if (savedGuild === undefined) delete process.env.DISCORD_GUILD_ID;
    else process.env.DISCORD_GUILD_ID = savedGuild;
});

describe.each([
    ['/activate-game', activategame, 'game_name'],
    ['/pick-game', pickgame, 'game'],
] as const)('%s: which tournament a name means (E28)', (_label, command, gameOption) => {
    it("another server's tournament of the same name is never reached", async () => {
        await room('foreign', OTHER_GUILD);
        const mine = await room('mine');
        const reply = await run(command, { tournament: 'weekly grind', [gameOption]: GAME });
        expect(reply.text).not.toContain("isn't linked");
        expect(reply.text).toContain(`**${NAME}**`);
        expect(await liveIn()).toEqual([mine.tournamentId]);
    });

    it("a name only another server runs is not found, and says nothing about that server", async () => {
        await room('foreign', OTHER_GUILD, 'Secret Cup');
        await room('mine');
        const reply = await run(command, { tournament: 'Secret Cup', [gameOption]: GAME });
        expect(reply).toEqual({ text: expect.stringContaining('Could not find a tournament'), ephemeral: true });
        expect(await liveIn()).toEqual([]);
    });

    it('a name two rooms of this server run is asked back privately, and nothing is written', async () => {
        await room('room-a');
        await room('room-b');
        const reply = await run(command, { tournament: NAME, [gameOption]: GAME });
        expect(reply.ephemeral).toBe(true);
        expect(reply.text).toContain(`${NAME} (room-a)`);
        expect(reply.text).toContain(`${NAME} (room-b)`);
        expect(await liveIn()).toEqual([]);
    });

    it('the list names the room on a shared name, and the choice lands on that tournament', async () => {
        await room('room-a');
        const b = await room('room-b');
        await createTestTournament(b.roomId, { name: 'Daily Grind' });
        const offered = await choices(command, 'tournament');
        expect(offered.map(c => c.name).sort()).toEqual(['Daily Grind', `${NAME} (room-a)`, `${NAME} (room-b)`]);
        expect(offered.find(c => c.name === 'Daily Grind')!.value).toBe('Daily Grind');

        const picked = offered.find(c => c.name === `${NAME} (room-b)`)!.value;
        expect((await choices(command, gameOption, 'fish', { tournament: picked })).map(c => c.value)).toEqual([GAME]);
        const reply = await run(command, { tournament: picked, [gameOption]: GAME });
        expect(reply.text).toContain(`**${NAME}**`);
        expect(reply.text).not.toContain(picked);
        expect(await liveIn()).toEqual([b.tournamentId]);
    });

    it('the running tournament wins over a stopped one of its name, as the list shows', async () => {
        const a = await room('room-a');
        const b = await room('room-b');
        await (await getDatabase()).run('UPDATE tournaments SET is_active = 0 WHERE id = ?', a.tournamentId);
        expect(await choices(command, 'tournament')).toEqual([{ name: NAME, value: NAME }]);
        await run(command, { tournament: NAME, [gameOption]: GAME });
        expect(await liveIn()).toEqual([b.tournamentId]);
    });

    it("another server's tournament is not reachable by its id either", async () => {
        const foreign = await room('foreign', OTHER_GUILD);
        await room('mine');
        const reply = await run(command, { tournament: `tournament:${foreign.tournamentId}`, [gameOption]: GAME });
        expect(reply).toEqual({ text: expect.stringContaining('Choose it from the list again'), ephemeral: true });
        expect(await liveIn()).toEqual([]);
    });

    it('a member of an approval room is served; anyone else is told how to join', async () => {
        const mine = await room('members-only');
        await GameRoomSettingsService.set(mine.roomId, 'JOIN_POLICY', 'approval');
        const outsider = await run(command, { tournament: NAME, [gameOption]: GAME });
        expect(outsider.text).toContain("aren't a member");
        expect(await liveIn()).toEqual([]);

        const member = nextUser();
        await RoomMembershipService.addMember(member, mine.roomId, 'admin_invite');
        await run(command, { tournament: NAME, [gameOption]: GAME }, member);
        expect(await liveIn()).toEqual([mine.tournamentId]);
    });
});

it('/pick-game still names the room when the other tournament of the name is picked by poll', async () => {
    const polled = await room('room-a');
    const b = await room('room-b');
    await (await getDatabase()).run('UPDATE tournaments SET poll_picks = 1 WHERE id = ?', polled.tournamentId);
    const offered = await choices(pickgame, 'tournament');
    expect(offered.map(c => c.name)).toEqual([`${NAME} (room-b)`]);
    await run(pickgame, { tournament: offered[0]!.value, game: GAME });
    expect(await liveIn()).toEqual([b.tournamentId]);
});

describe('/deactivate-game in an approval room (E28)', () => {
    it('a member is served, anyone else is still refused', async () => {
        const mine = await room('members-only');
        await GameRoomSettingsService.set(mine.roomId, 'JOIN_POLICY', 'approval');
        const gameId = await createTestGame(mine.tournamentId, { name: GAME });
        const status = async () => (await (await getDatabase()).get('SELECT status FROM games WHERE id = ?', gameId)).status;

        expect((await run(deactivategame, { game: gameId })).text).toContain("aren't a member");
        expect(await status()).toBe('ACTIVE');

        const member = nextUser();
        await RoomMembershipService.addMember(member, mine.roomId, 'admin_invite');
        expect((await run(deactivategame, { game: gameId }, member)).text).toContain('Game Deactivated');
        expect(await status()).toBe('COMPLETED');
    });
});

describe("a game or tournament outside this server's rooms (E28)", () => {
    const FOREIGN = "isn't linked to";

    it('/deactivate-game refuses a Throwdown, which belongs to no room', async () => {
        await room('here');
        const db = await getDatabase();
        const { tournamentId } = await room('seed', OTHER_GUILD);
        await db.run('UPDATE tournaments SET game_room_id = NULL WHERE id = ?', tournamentId);
        const gameId = await createTestGame(tournamentId, { name: GAME, status: 'ACTIVE' });

        const reply = await run(deactivategame, { game: gameId });

        expect(reply.text).toContain(FOREIGN);
        expect((await db.get('SELECT status FROM games WHERE id = ?', gameId)).status).toBe('ACTIVE');
    });

    it("/deactivate-game refuses another server's pinned game", async () => {
        await room('here');
        const db = await getDatabase();
        const { roomId, tournamentId } = await room('other', OTHER_GUILD);
        const gameId = await createTestGame(tournamentId, { name: GAME, status: 'ACTIVE' });
        await db.run('UPDATE games SET tournament_id = NULL, game_room_id = ? WHERE id = ?', roomId, gameId);

        const reply = await run(deactivategame, { game: gameId });

        expect(reply.text).toContain(FOREIGN);
        expect((await db.get('SELECT status FROM games WHERE id = ?', gameId)).status).toBe('ACTIVE');
    });

    it('/force-maintenance refuses a Throwdown', async () => {
        await room('here');
        const { tournamentId } = await room('seed', OTHER_GUILD);
        await (await getDatabase()).run('UPDATE tournaments SET game_room_id = NULL WHERE id = ?', tournamentId);
        const maintenance = vi.spyOn(TournamentEngine.getInstance(), 'runMaintenance').mockResolvedValue(undefined as never);
        try {
            const reply = await run(forcemaintenance, { tournament: tournamentId });
            expect(reply.text).toContain(FOREIGN);
            expect(maintenance).not.toHaveBeenCalled();
        } finally {
            maintenance.mockRestore();
        }
    });
});
