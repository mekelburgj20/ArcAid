import { describe, it, expect, beforeEach, vi } from 'vitest';
import { setupTestDb, createTestRoom, createTestTournament } from './helpers.js';
import { drainBackgroundTasks } from '../utils/backgroundTasks.js';

/** D29 - a player's name instead of an id in engine copy, a logged default-player change, and the mentions switch on a nominee's post. */
const { posted } = vi.hoisted(() => ({ posted: [] as string[] }));
vi.mock('../utils/discord.js', async (importOriginal) => ({
    ...await importOriginal<typeof import('../utils/discord.js')>(),
    sendChannelMessage: vi.fn(async (_channel: string, content: string) => { posted.push(content); }),
}));

const { getDatabase } = await import('../database/database.js');
const { GameRoomSettingsService } = await import('../services/GameRoomSettingsService.js');
const { TournamentEngine } = await import('../engine/TournamentEngine.js');

const DISCORD = '111111111111111111';
const GOOGLE = 'google:106194243289954434171';

beforeEach(async () => {
    await setupTestDb();
    posted.length = 0;
});

describe('labelForPlayer', () => {
    it('names a player with a profile, and never prints an id for one without', async () => {
        const db = await getDatabase();
        await db.run('INSERT INTO user_profiles (discord_user_id, display_name) VALUES (?, ?)', DISCORD, 'Ada');
        const engine = TournamentEngine.getInstance();
        expect(await engine.labelForPlayer(DISCORD)).toBe('Ada');
        expect(await engine.labelForPlayer('222222222222222222')).toBe('A player');
        expect(await engine.labelForPlayer(GOOGLE)).toBe('A player');
    });
});

describe('a nominee told to pick', () => {
    async function post(mentions: 'true' | 'false', nominee: string): Promise<string> {
        const roomId = await createTestRoom('d29-room', 'd29-room');
        await GameRoomSettingsService.set(roomId, 'DISCORD_MENTIONS_ENABLED', mentions);
        const tournamentId = await createTestTournament(roomId, { name: 'Daily' });
        const db = await getDatabase();
        const row = await db.get('SELECT * FROM tournaments WHERE id = ?', tournamentId);
        await db.run('INSERT INTO user_profiles (discord_user_id, display_name) VALUES (?, ?)', nominee, 'Ada');
        await TournamentEngine.getInstance().announceNomineeOnboarding(nominee, row, 'C1', { game: 'table' } as any);
        return posted[0] ?? '';
    }

    it('is mentioned when the room allows mentions', async () => {
        expect(await post('true', DISCORD)).toContain(`<@${DISCORD}>`);
    });

    it('is named, not mentioned, when the room has mentions off', async () => {
        const text = await post('false', DISCORD);
        expect(text).not.toContain('<@');
        expect(text).toContain('**Ada**');
    });

    it('is named for a Google account, which cannot be mentioned', async () => {
        const text = await post('true', GOOGLE);
        expect(text).not.toContain(GOOGLE);
        expect(text).toContain('**Ada**');
    });
});

describe('the default player of a shared cabinet', () => {
    it('is written to the activity log when an owner changes it', async () => {
        const OWNER = '333333333333333333';
        const OTHER = '444444444444444444';
        const CAB = 'cab-d29';
        const db = await getDatabase();
        const { WitnessService } = await import('../services/WitnessService.js');
        const { WitnessDevicePlayersService: P } = await import('../services/WitnessDevicePlayersService.js');
        const { WitnessPlaySessionService: S } = await import('../services/WitnessPlaySessionService.js');
        const { code } = await WitnessService.createPairingCode(OWNER);
        await WitnessService.redeemPairingCode(code, CAB, null, 'atgames');
        await S.noteClockOffset(CAB, 0);
        const invite = await P.createInvite(OWNER, CAB);
        await P.acceptInvite(OTHER, invite.code);
        await S.setDefaultPlayer(OWNER, CAB, OTHER);
        await drainBackgroundTasks();
        const rows = await db.all(`SELECT * FROM activity_log WHERE event_type = 'device_default_player_set'`);
        expect(rows.length).toBeGreaterThan(0);
        expect(rows[0]).toMatchObject({ canonical_user_id: OTHER, actor_user_id: OWNER, device_id: CAB, category: 'device' });
    });
});

describe('comparing two players', () => {
    it('names a player with no profile name, never their id', async () => {
        const db = await getDatabase();
        const roomId = await createTestRoom('d29-compare', 'd29-compare');
        await db.run('INSERT INTO user_profiles (discord_user_id, display_name) VALUES (?, ?)', DISCORD, 'Ada');
        const { StatsService } = await import('../services/StatsService.js');
        const out = await StatsService.comparePlayersHeadToHead(roomId, DISCORD, '222222222222222222');
        expect(out.a.displayName).toBe('Ada');
        expect(out.b.displayName).toBe('A player');
    });
});
