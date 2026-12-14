import { describe, it, expect, beforeEach, vi } from 'vitest';
import { setupTestDb, createTestRoom, createTestTournament, createTestGame } from './helpers.js';

/** D27 - Discord text names a player who cannot be mentioned; never their id. And the daily tidy-up of old logins. */
const { sent } = vi.hoisted(() => ({ sent: [] as Array<{ description: string; pings: string[] }> }));
vi.mock('../utils/discord.js', async (importOriginal) => ({
    ...await importOriginal<typeof import('../utils/discord.js')>(),
    sendChannelEmbed: vi.fn(async (_channel: string, embed: any, opts?: { pingUserIds?: string[] }) => {
        sent.push({ description: embed.toJSON().description, pings: opts?.pingUserIds ?? [] });
    }),
}));

const { getDatabase } = await import('../database/database.js');
const { GameRoomSettingsService } = await import('../services/GameRoomSettingsService.js');
const { PickAwardGate } = await import('../services/PickAwardGate.js');
const { TimeoutManager } = await import('../engine/TimeoutManager.js');
const { Scheduler } = await import('../engine/Scheduler.js');
const { createSession, refreshAccessToken } = await import('../api/auth.js');
const { pickgame } = await import('../discord/commands/pickgame.js');
const { viewstats } = await import('../discord/commands/viewstats.js');
const cron = (await import('node-cron')).default;

const DISCORD = '111111111111111111';
const GOOGLE = 'google:106194243289954434171';
const GUILD = '1000000000000000001';
let roomId: string;
let tournamentId: string;

const names = async (id: string, name: string) =>
    (await getDatabase()).run('INSERT INTO user_profiles (discord_user_id, display_name) VALUES (?, ?)', id, name);

beforeEach(async () => {
    await setupTestDb();
    sent.length = 0;
    roomId = await createTestRoom('names-room', 'names-room');
    await GameRoomSettingsService.set(roomId, 'ISCORED_ENABLED', 'false');
    await GameRoomSettingsService.set(roomId, 'DISCORD_GUILD_ID', GUILD);
    tournamentId = await createTestTournament(roomId, { name: 'Daily' });
    await (await getDatabase()).run(`UPDATE tournaments SET discord_channel_id = 'C1' WHERE id = ?`, tournamentId);
    PickAwardGate.invalidate();
});

function interaction(options: Record<string, unknown>, userId = DISCORD) {
    const said: string[] = [];
    const say = async (p: unknown) => { said.push(JSON.stringify(p)); return {}; };
    const get = (name: string) => options[name] ?? null;
    return {
        said,
        it: {
            user: { id: userId, tag: 't', displayName: 'Tester', toString: () => `<@${userId}>` }, guildId: GUILD,
            options: { getString: get, getBoolean: get, getUser: get, getInteger: get },
            deferReply: async () => {}, editReply: say, reply: say, channel: { send: say },
        } as any,
    };
}

describe('the pick reminder', () => {
    async function remind(picker: string): Promise<{ description: string; pings: string[] }> {
        await (await getDatabase()).run(
            `INSERT INTO games (id, tournament_id, name, status, picker_discord_id, picker_type, picker_designated_at, reminder_count)
             VALUES (?, ?, '[Pending Pick]', 'QUEUED', ?, 'WINNER', ?, 0)`,
            `slot-${picker}`, tournamentId, picker, new Date(Date.now() - 20 * 60_000).toISOString());
        await (TimeoutManager.getInstance() as any).checkTimeouts();
        expect(sent).toHaveLength(1);
        return sent[0]!;
    }

    it('names a Google player', async () => {
        await names(GOOGLE, 'Pete G');
        expect(await remind(GOOGLE)).toEqual({ description: expect.stringContaining('**Pete G**, you have'), pings: [] });
    });

    it('names a player in a room with mentions off, and has neutral words for one with no name', async () => {
        await GameRoomSettingsService.set(roomId, 'DISCORD_MENTIONS_ENABLED', 'false');
        const { description } = await remind(DISCORD);
        expect(description).toContain('**A player**, you have');
        expect(description).not.toContain(DISCORD);
    });

    it('still mentions everybody else', async () => {
        expect(await remind(DISCORD)).toEqual({ description: expect.stringContaining(`<@${DISCORD}>, you have`), pings: [DISCORD] });
    });
});

it('/pick-game forfeit names a runner-up who signed in with Google', async () => {
    await names(GOOGLE, 'Pete G');
    const db = await getDatabase();
    const won = await createTestGame(tournamentId, { status: 'COMPLETED', name: 'Won Game' });
    for (const [name, user, score] of [['Winner', DISCORD, 500], ['Runner', GOOGLE, 400]] as const) {
        await db.run(
            `INSERT INTO submissions (id, game_id, discord_user_id, submitted_by_user_id, iscored_username, score, timestamp) VALUES (?, ?, 'COMMUNITY', ?, ?, ?, ?)`,
            `${won}-${name}`, won, user, name, score, new Date().toISOString());
    }
    await db.run(
        `INSERT INTO games (id, tournament_id, name, status, picker_discord_id, picker_type, picker_designated_at, won_game_id, game_room_id)
         VALUES ('held', ?, '[Pending Pick]', 'QUEUED', ?, 'WINNER', ?, ?, ?)`, tournamentId, DISCORD, new Date().toISOString(), won, roomId);
    const { it: i, said } = interaction({ tournament: 'Daily', forfeit: true });
    await pickgame.execute(i);
    expect(said).toHaveLength(2);
    for (const text of said) {
        expect(text).toContain('**Pete G**');
        expect(text).not.toContain('google:');
    }
});

it('/view-stats names a record holder who signed in with Google', async () => {
    const db = await getDatabase();
    const game = await createTestGame(tournamentId, { status: 'COMPLETED', name: 'Shared Table' });
    await db.run('INSERT INTO user_mappings (iscored_username, discord_user_id) VALUES (?, ?)', 'PeteG', GOOGLE);
    await db.run(
        `INSERT INTO score_history (game_id, game_name, discord_user_id, submitted_by_user_id, iscored_username, score, source, game_room_id) VALUES (?, 'Shared Table', ?, ?, 'PeteG', 900, 'tournament', ?)`,
        game, GOOGLE, GOOGLE, roomId);
    const { it: i, said } = interaction({ 'game-name': 'Shared Table', game: 'Shared Table' });
    await viewstats.execute(i);
    expect(said.join()).toContain('**PeteG**');
    expect(said.join()).not.toContain('google:');
});

it('the daily prune removes the logins no refresh accepts any more, and only those', async () => {
    const db = await getDatabase();
    for (const r of ['over', 'today', 'alive']) await createSession(DISCORD, r, r);
    const { createHash } = await import('crypto');
    const expire = (r: string, when: Date) =>
        db.run('UPDATE sessions SET expires_at = ? WHERE refresh_token = ?', when.toISOString(), createHash('sha256').update(r).digest('hex'));
    await expire('over', new Date(Date.now() - 2 * 86_400_000));
    await expire('today', new Date(Date.now() + 60_000));

    let nightly: (() => Promise<void>) | undefined;
    const spy = vi.spyOn(cron, 'schedule').mockImplementation(((_when: string, run: any) => { nightly = run; return { stop() {} }; }) as any);
    (Scheduler.getInstance() as any).startActivityLogPrune();
    spy.mockRestore();
    expect(await refreshAccessToken('over')).toBeNull();
    await nightly!();

    expect(await db.get('SELECT COUNT(*) AS n FROM sessions')).toEqual({ n: 2 });
    expect(await refreshAccessToken('today')).not.toBeNull();
    expect(await refreshAccessToken('alive')).not.toBeNull();
});
