import { describe, it, expect } from 'vitest';
import { setupTestDb, createTestRoom, createTestTournament, createTestGame } from './helpers.js';
import { resolveGuildReadScope } from '../utils/discordRoomFilter.js';
import { getDatabase } from '../database/database.js';
import { GameRoomService } from '../services/GameRoomService.js';
import { GameRoomSettingsService } from '../services/GameRoomSettingsService.js';
import { guildInteractionBlockReason } from '../utils/discord.js';
import { findSubmitCandidates } from '../discord/commands/submitscore.js';

/**
 * S22 Phase 2 (v2.44.0) — M1 fix (adversarial review): Discord slash commands
 * previously bypassed room suspension entirely (the guild-level gate only
 * checked DISCORD_ENABLED, and per-command room resolution by
 * tournament/game NAME is independent of the invoking guild). Covers the two
 * explicitly-required cases: the guild-level interaction gate, and
 * `/submit-score`'s room resolution. (activategame/pickgame/
 * forcemaintenance/runcleanup got the identical `RoomAccessService.isSuspended`
 * guard inline — same tested primitive, no full discord.js interaction
 * harness exists to drive those commands' `execute()` directly.)
 */

describe('guildInteractionBlockReason', () => {
    it('null (allowed) when the guild maps to no room', async () => {
        await setupTestDb();
        expect(await guildInteractionBlockReason('guild-unmapped-1')).toBeNull();
    });

    it('null (allowed) for an enabled, non-suspended room', async () => {
        await setupTestDb();
        const roomId = await createTestRoom('gate-ok-1');
        await GameRoomSettingsService.set(roomId, 'DISCORD_GUILD_ID', 'guild-ok-1');
        expect(await guildInteractionBlockReason('guild-ok-1')).toBeNull();
    });

    it('refuses (non-null) when the mapped room is Discord-disabled', async () => {
        await setupTestDb();
        const roomId = await createTestRoom('gate-disabled-1');
        await GameRoomSettingsService.set(roomId, 'DISCORD_GUILD_ID', 'guild-disabled-1');
        await GameRoomSettingsService.set(roomId, 'DISCORD_ENABLED', 'false');
        const reason = await guildInteractionBlockReason('guild-disabled-1');
        expect(reason).toMatch(/not connected/i);
    });

    it('refuses (non-null) when the mapped room is suspended, even if Discord-enabled', async () => {
        await setupTestDb();
        const roomId = await createTestRoom('gate-suspended-1');
        await GameRoomSettingsService.set(roomId, 'DISCORD_GUILD_ID', 'guild-suspended-1');
        await GameRoomService.suspend(roomId, 'super-1', 'testing');
        const reason = await guildInteractionBlockReason('guild-suspended-1');
        expect(reason).toMatch(/suspended/i);
    });

    it('suspension check takes priority over the disabled check (both true)', async () => {
        await setupTestDb();
        const roomId = await createTestRoom('gate-both-1');
        await GameRoomSettingsService.set(roomId, 'DISCORD_GUILD_ID', 'guild-both-1');
        await GameRoomSettingsService.set(roomId, 'DISCORD_ENABLED', 'false');
        await GameRoomService.suspend(roomId, 'super-1', 'testing');
        const reason = await guildInteractionBlockReason('guild-both-1');
        expect(reason).toMatch(/suspended/i);
    });

    it('allowed again after unsuspend', async () => {
        await setupTestDb();
        const roomId = await createTestRoom('gate-unsuspend-1');
        await GameRoomSettingsService.set(roomId, 'DISCORD_GUILD_ID', 'guild-unsuspend-1');
        await GameRoomService.suspend(roomId, 'super-1', null);
        expect(await guildInteractionBlockReason('guild-unsuspend-1')).toMatch(/suspended/i);
        await GameRoomService.unsuspend(roomId);
        expect(await guildInteractionBlockReason('guild-unsuspend-1')).toBeNull();
    });
});

describe('/submit-score room resolution (E1: scoped to the invoking server)', () => {
    /** An active game in a room linked to `guild`, with the scope that server has. */
    async function seed(slug: string, guild: string, gameName: string) {
        const roomId = await createTestRoom(slug);
        await GameRoomSettingsService.set(roomId, 'DISCORD_GUILD_ID', guild);
        const tId = await createTestTournament(roomId);
        await createTestGame(tId, { name: gameName });
        return roomId;
    }
    const find = async (guild: string, gameName: string) =>
        findSubmitCandidates((await resolveGuildReadScope(guild, 'user-1'))!, gameName);

    it('nothing for a nonexistent/inactive game name', async () => {
        await setupTestDb();
        await seed('submit-gate-none-1', 'guild-sg-none', 'Some Game');
        expect(await find('guild-sg-none', 'No Such Game')).toEqual([]);
    });

    it('an active game in a non-suspended room is found', async () => {
        await setupTestDb();
        const roomId = await seed('submit-gate-ok-1', 'guild-sg-ok', 'Submit Gate OK Game');
        expect((await find('guild-sg-ok', 'submit gate ok game')).map(c => c.game_room_id)).toEqual([roomId]);
    });

    it('a suspended room offers nothing, and does again after unsuspend', async () => {
        await setupTestDb();
        const roomId = await seed('submit-gate-susp-1', 'guild-sg-susp', 'Submit Gate Suspended Game');
        await GameRoomService.suspend(roomId, 'super-1', 'testing');
        expect(await find('guild-sg-susp', 'Submit Gate Suspended Game')).toEqual([]);
        await GameRoomService.unsuspend(roomId);
        expect(await find('guild-sg-susp', 'Submit Gate Suspended Game')).toHaveLength(1);
    });
});

// Sanity check that the underlying tables/columns this fix depends on are
// wired the way the two suites above assume (belt-and-suspenders, cheap).
describe('sanity: game_room_settings DISCORD_GUILD_ID lookup shape', () => {
    it('a room row is retrievable by its mapped guild id', async () => {
        await setupTestDb();
        const roomId = await createTestRoom('sanity-guild-map-1');
        await GameRoomSettingsService.set(roomId, 'DISCORD_GUILD_ID', 'guild-sanity-1');
        const db = await getDatabase();
        const row = await db.get(
            `SELECT game_room_id FROM game_room_settings WHERE key = 'DISCORD_GUILD_ID' AND value = ?`,
            'guild-sanity-1',
        );
        expect(row?.game_room_id).toBe(roomId);
    });
});
