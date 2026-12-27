import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import crypto from 'crypto';
import { setupTestDb, createTestRoom, createTestTournament } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { drainBackgroundTasks } from '../utils/backgroundTasks.js';
import { getTerminology } from '../utils/terminology.js';
import { GameRoomSettingsService } from '../services/GameRoomSettingsService.js';
import { PickAwardGate } from '../services/PickAwardGate.js';
import { TournamentEngine } from '../engine/TournamentEngine.js';
import { TimeoutManager } from '../engine/TimeoutManager.js';
import { cooldownDaysRemaining } from '../services/PickQueueService.js';
import { CooldownOverrideService } from '../services/CooldownOverrideService.js';
import { runCountsForGame } from '../services/GameCooldownService.js';
import { buildGameAutocompleteChoices } from '../discord/gameAutocomplete.js';

vi.mock('../utils/discord.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../utils/discord.js')>()),
    sendChannelEmbed: async () => undefined,
    sendDirectMessage: async () => true,
    resolveAnnouncementChannelId: () => null,
}));

/**
 * A8 (owner 2026-12-26): only the exact game waits. Pro, Premium, LE, Deluxe
 * and Remake each count as their own game, at every site that asks.
 */

const PLAYER = '111111111111111111';
const PRO = 'Godzilla (Pro)';
const PREMIUM = 'Godzilla (Premium)';
const PLAIN = 'Godzilla';

let n = 0;
let roomId = '';
let tournamentId = '';

async function game(id: string, name: string, year = 2021) {
    await (await getDatabase()).run(
        `INSERT INTO global_games (id, name, type, year, platforms, features, status) VALUES (?, ?, 'pinball', ?, '["vpx"]', '[]', 'approved')`, id, name, year,
    );
}

async function run(name: string, globalGameId: string | null, opts: { status?: string; daysAgo?: number } = {}) {
    const at = new Date(Date.now() - (opts.daysAgo ?? 1) * 86_400_000).toISOString();
    const id = crypto.randomUUID();
    await (await getDatabase()).run(
        `INSERT INTO games (id, tournament_id, name, status, start_date, game_room_id, global_game_id) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        id, tournamentId, name, opts.status ?? 'COMPLETED', at, roomId, globalGameId,
    );
    return id;
}

const eligible = (name: string, globalGameId?: string) =>
    TournamentEngine.getInstance().isGameEligible(tournamentId, name, undefined, { quiet: true, globalGameId });

async function listed() {
    const app = express();
    app.use('/api/rooms', (await import('../api/routes/rooms.js')).default);
    const res = await request(app).get(`/api/rooms/${roomId}/game-availability/${tournamentId}`).expect(200);
    return new Map((res.body.games as Array<{ name: string; available: boolean; allTimeHigh: number | null }>).map(g => [g.name, g]));
}

/** What each auto-pick starts, or null when it finds nothing eligible. */
async function engineAutoPick() {
    const db = await getDatabase();
    const row = await db.get('SELECT * FROM tournaments WHERE id = ?', tournamentId);
    await (TournamentEngine.getInstance() as any).autoPickAndActivate(
        db, row, tournamentId, { id: 'prev', name: 'Previous' }, null, getTerminology('pinball'), null,
    );
    await drainBackgroundTasks();
    return (await db.get(`SELECT name FROM games WHERE tournament_id = ? AND status = 'ACTIVE'`, tournamentId))?.name ?? null;
}
async function timeoutAutoPick() {
    const db = await getDatabase();
    const now = new Date().toISOString();
    await db.run(
        `INSERT INTO games (id, tournament_id, name, status, start_date, game_room_id, picker_discord_id, picker_type, picker_designated_at)
         VALUES ('slot', ?, '[Pending Pick]', 'QUEUED', ?, ?, ?, 'WINNER', ?)`, tournamentId, now, roomId, PLAYER, now,
    );
    await (TimeoutManager.getInstance() as any).fallbackToAutoSelection({
        id: 'slot', tournamentId, name: '[Pending Pick]', status: 'QUEUED', pickerDiscordId: PLAYER,
    });
    await drainBackgroundTasks();
    return (await db.get(`SELECT name FROM games WHERE tournament_id = ? AND status = 'ACTIVE'`, tournamentId))?.name ?? null;
}

beforeEach(async () => {
    await setupTestDb();
    roomId = await createTestRoom(`exact-${++n}`, `Exact ${n}`);
    await GameRoomSettingsService.set(roomId, 'ISCORED_ENABLED', 'false');
    tournamentId = await createTestTournament(roomId, { name: `Exact Cup ${n}` });
    PickAwardGate.invalidate();
});

describe('runCountsForGame', () => {
    const r = (name: string, id: string | null, status = 'COMPLETED') => ({ name, status, global_game_id: id });
    it.each([
        ['the same name', r('godzilla ', null), { name: PLAIN, globalGameId: 'g' }, true],
        ['the same game under another name', r('Godzilla (VPW)', 'g'), { name: PLAIN, globalGameId: 'g' }, true],
        ['an unlinked longer name', r('Godzilla (VPW)', null), { name: PLAIN, globalGameId: 'g' }, false],
        ['another trim', r(PREMIUM, 'prem'), { name: PRO, globalGameId: 'pro' }, false],
        ['another trim while it is live', r(PREMIUM, 'prem', 'ACTIVE'), { name: PLAIN, globalGameId: 'g' }, false],
        ['another game of the same name, finished', r(PLAIN, 'other'), { name: PLAIN, globalGameId: 'g' }, false],
        ['another game of the same name, live', r(PLAIN, 'other', 'ACTIVE'), { name: PLAIN, globalGameId: 'g' }, true],
        ['the same name when the game is unknown', r(PLAIN, 'other'), { name: PLAIN, globalGameId: null }, true],
    ])('%s', (_label, runRow, asked, counts) => {
        expect(runCountsForGame(runRow, asked)).toBe(counts);
    });
});

describe('only the exact game waits', () => {
    beforeEach(async () => {
        await game('plain', PLAIN);
        await game('pro', PRO);
        await game('prem', PREMIUM);
    });

    it('the engine: a Premium run leaves Godzilla and the Pro free, by id and by name', async () => {
        await run(PREMIUM, 'prem');
        expect(await eligible(PREMIUM, 'prem')).toBe(false);
        expect(await eligible(PREMIUM)).toBe(false);
        expect(await eligible(PRO, 'pro')).toBe(true);
        expect(await eligible(PLAIN, 'plain')).toBe(true);
        expect(await eligible(PLAIN)).toBe(true);
    });

    it('the engine: a run linked to this game counts under a decorated name, asked by id or by name', async () => {
        await run('Godzilla (VPW)', 'plain');
        expect(await eligible(PLAIN, 'plain')).toBe(false);
        expect(await eligible(PLAIN)).toBe(false);
        expect(await eligible(PRO, 'pro')).toBe(true);
    });

    it('the pick list and Discord\'s choices say the same, and each trim has its own high', async () => {
        const id = await run(PREMIUM, 'prem');
        await run('Godzilla (VPW)', 'plain');
        await (await getDatabase()).run(
            `INSERT INTO submissions (id, game_id, discord_user_id, iscored_username, score, timestamp) VALUES ('s1', ?, ?, 'Ann', 500, ?)`, id, PLAYER, new Date().toISOString(),
        );

        const list = await listed();
        expect(list.get(PREMIUM)).toMatchObject({ available: false, allTimeHigh: 500 });
        expect(list.get(PRO)).toMatchObject({ available: true, allTimeHigh: null });
        expect(list.get(PLAIN)).toMatchObject({ available: false, allTimeHigh: null });

        const choices = await buildGameAutocompleteChoices(
            { id: tournamentId, mode: 'pinball', game_room_id: roomId, platform_rules: null }, 'Godzilla',
        );
        expect(choices.filter(c => /recently played/.test(c.name)).map(c => c.value).sort()).toEqual([PLAIN, PREMIUM]);
    });

    it('days left counts from the game\'s own run, whatever name it carries', async () => {
        await run('Godzilla (VPW)', 'plain', { daysAgo: 20 });
        await run(PREMIUM, 'prem', { daysAgo: 1 });
        expect(await cooldownDaysRemaining(tournamentId, PLAIN, { eligibilityDays: 30, globalGameId: 'plain' })).toBe(10);
        expect(await cooldownDaysRemaining(tournamentId, PLAIN, { eligibilityDays: 30 })).toBe(10);
        expect(await cooldownDaysRemaining(tournamentId, PREMIUM, { eligibilityDays: 30, globalGameId: 'prem' })).toBe(29);
    });

    it.each([['engine', engineAutoPick], ['timeout', timeoutAutoPick]])('the %s auto-pick leaves out the games that wait, and only those', async (_n, autoPick) => {
        await run(PREMIUM, 'prem');
        await run('Godzilla (VPW)', 'plain');
        expect(await autoPick()).toBe(PRO);
    });

    it.each([['engine', engineAutoPick], ['timeout', timeoutAutoPick]])('the %s auto-pick leaves out a shared name while any game of it waits', async (_n, autoPick) => {
        await game('plain-2', PLAIN, 1998);
        await run(PRO, 'pro');
        await run(PREMIUM, 'prem');
        await run('Godzilla (VPW)', 'plain-2');
        expect(await autoPick()).toBeNull();
    });

    it('an admin\'s no holds until this game itself runs again', async () => {
        const db = await getDatabase();
        await db.run('UPDATE tournaments SET cooldown_overrides_enabled = 1, winner_picks = 1 WHERE id = ?', tournamentId);
        await run(PLAIN, 'plain', { daysAgo: 10 });
        const pick = await run(PLAIN, 'plain', { status: 'QUEUED' });
        await db.run('UPDATE games SET picker_discord_id = ?, start_date = NULL, queue_held_at = ? WHERE id = ?', PLAYER, new Date().toISOString(), pick);
        const at = new Date(Date.now() - 5 * 86_400_000).toISOString();
        await db.run(
            `INSERT INTO cooldown_override_requests (id, game_room_id, tournament_id, game_id, game_name, requester_user_id, days_remaining_at_request, status, requested_at, resolved_at)
             VALUES ('r1', ?, ?, ?, ?, ?, 100, 'denied', ?, ?)`, roomId, tournamentId, pick, PLAIN, PLAYER, at, at,
        );
        const state = async () => (await CooldownOverrideService.statesFor([pick], PLAYER)).get(pick)?.state;

        await run(PREMIUM, 'prem', { daysAgo: 2 });
        expect(await state()).toBe('denied');
        await run('Godzilla (VPW)', 'plain', { daysAgo: 1 });
        expect(await state()).not.toBe('denied');
    });
});
