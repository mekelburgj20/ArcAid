import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import crypto from 'crypto';
import { setupTestDb, createTestRoom } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { FriendPassedService, passOn, type BoardRow } from '../services/FriendPassedService.js';
import { FriendsService } from '../services/FriendsService.js';
import { GlobalScoreService } from '../services/GlobalScoreService.js';
import { IdentityLinkService } from '../services/IdentityLinkService.js';
import { NotificationService, WEB_PUSH_TYPES } from '../services/NotificationService.js';
import { notifications } from '../discord/commands/notifications.js';

/**
 * B32.4 - "You've been passed": one message a day at most, about players you
 * follow who went above you on a Global Scoreboard table.
 */

const ME = '100000000000000001';
const PETE = '100000000000000002';
const LEON = '100000000000000003';
const STRANGER = '100000000000000004';
const GOOGLE = 'google:555';

// US Central is UTC-6 in December, so the digest is due at 18:00Z.
const SWITCHED_ON = '2026-12-10T19:00:00.000Z';
const EVENING = '2026-12-11T02:00:00.000Z';
const BEFORE_NOON = '2026-12-11T17:45:00.000Z';
const NOON = '2026-12-11T18:00:00.000Z';
const NEXT_NOON = '2026-12-12T18:00:00.000Z';

const notify = vi.spyOn(NotificationService, 'notify');
const sent = () => notify.mock.calls.map(c => c[0]);
const at = (iso: string) => vi.setSystemTime(new Date(iso));
const sweep = (iso: string) => { at(iso); return FriendPassedService.sweep(); };
const row = async (id = ME) => (await getDatabase()).get('SELECT * FROM friend_passed_digests WHERE user_id = ?', id);

let mm: string;
let afm: string;

async function makeGame(name: string, listed = 1): Promise<string> {
    const id = crypto.randomUUID();
    await (await getDatabase()).run(
        `INSERT INTO global_games (id, name, type, status, global_leaderboard, platforms) VALUES (?, ?, 'pinball', 'approved', ?, '["vpx"]')`,
        id, name, listed);
    return id;
}
const profile = async (id: string, name: string) => (await getDatabase()).run(
    'INSERT INTO user_profiles (discord_user_id, display_name) VALUES (?, ?)', id, name);

/** A score through the one real writer, at a time. */
async function score(playerId: string, value: number, iso: string, opts: { game?: string; engine?: string; secret?: boolean } = {}) {
    at(iso);
    return (await GlobalScoreService.submit({
        globalGameId: opts.game ?? mm, playerId, iscoredUsername: `n${playerId.slice(-2)}`, score: value,
        engine: opts.engine ?? 'vpx', device: 'pc', excludeFromGlobal: opts.secret ?? false,
    })).id;
}

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    at('2026-12-01T12:00:00.000Z');
    await setupTestDb();
    notify.mockReset().mockResolvedValue(true);
    mm = await makeGame('Medieval Madness');
    afm = await makeGame('Attack from Mars');
    await profile(ME, 'Me');
    await profile(PETE, 'PinballPete');
    await profile(LEON, 'Leon');
    await profile(STRANGER, 'Stranger');
    for (const f of [PETE, LEON]) await FriendsService.addFriendById(ME, f);
    await (await getDatabase()).run(`UPDATE friendships SET created_at = '2026-12-01 12:00:00'`);
    await NotificationService.mergePrefs(ME, { friendPassed: true });
    await score(ME, 5_000_000, '2026-12-05T12:00:00.000Z');
    await score(ME, 5_000_000, '2026-12-05T12:00:00.000Z', { game: afm });
    await sweep(SWITCHED_ON);
});
afterEach(() => { vi.useRealTimers(); });

describe('passOn: what counts as a pass', () => {
    const r = (score: number, from: number, until: number | null = null): BoardRow => ({ score, from, until });

    it('is a score of theirs that goes above mine after the last look, and still is', () => {
        expect(passOn([r(50, 1)], [r(40, 2), r(62, 20)], 10, 30)).toEqual({ score: 62, at: 20, margin: 12 });
        expect(passOn([r(50, 1)], [r(62, 20)], 10, 30)).not.toBeNull();
        // Level before, above after.
        expect(passOn([r(50, 1)], [r(50, 2), r(51, 20)], 10, 30)).toMatchObject({ margin: 1 });
    });

    it('is not a level score, a first score of mine under theirs, or a lead from before', () => {
        expect(passOn([r(50, 1)], [r(50, 20)], 10, 30)).toBeNull();
        expect(passOn([r(50, 25)], [r(62, 20)], 10, 30)).toBeNull();
        expect(passOn([r(50, 1)], [r(62, 5)], 10, 30)).toBeNull();
        expect(passOn([r(50, 1)], [r(62, 5), r(90, 20)], 10, 30)).toBeNull();
    });

    it('is news again once I took the lead back', () => {
        expect(passOn([r(50, 1), r(70, 15)], [r(62, 5), r(80, 20)], 10, 30)).toMatchObject({ score: 80, margin: 10 });
        expect(passOn([r(50, 1), r(70, 25)], [r(62, 20)], 10, 30)).toBeNull();
    });

    it('names the score that passed, with the margin as it stands now', () => {
        expect(passOn([r(50, 1)], [r(62, 20), r(75, 25)], 10, 30)).toEqual({ score: 62, at: 20, margin: 25 });
    });

    it('is not my own score being deleted, and an older score deleted later is not news again', () => {
        expect(passOn([r(90, 1, 20), r(50, 2)], [r(62, 5)], 10, 30)).toBeNull();
        expect(passOn([r(50, 1)], [r(62, 5, 25), r(75, 20)], 10, 30)).toBeNull();
        expect(passOn([r(50, 1)], [r(62, 20, 25)], 10, 30)).toBeNull();
    });
});

describe('the daily digest', () => {
    it('says who passed you, on what and by how much, with a link to that board, at noon and once', async () => {
        await score(PETE, 6_200_000, EVENING);
        await sweep(BEFORE_NOON);
        expect(notify).not.toHaveBeenCalled();
        await sweep(NOON);
        const url = `https://arcaid.app/games/${mm}?category=simulation`;
        expect(sent()).toEqual([{
            userId: ME, type: 'friendPassed',
            message: `**PinballPete** beat your **Medieval Madness** score by 1.2M.\n${url}`,
            pushBody: 'PinballPete beat your Medieval Madness score by 1.2M.', pushUrl: url,
        }]);
        // The rest of the day, a restart, and the days after: a better score while above is no news.
        await sweep('2026-12-11T18:15:00.000Z');
        await score(PETE, 9_000_000, '2026-12-11T20:00:00.000Z');
        await sweep(NEXT_NOON);
        expect(notify).toHaveBeenCalledTimes(1);
    });

    it('is news again when I took the lead back and was passed again', async () => {
        await score(PETE, 6_000_000, EVENING);
        await sweep(NOON);
        await score(ME, 7_000_000, '2026-12-11T19:00:00.000Z');
        await score(PETE, 8_000_000, '2026-12-11T20:00:00.000Z');
        await sweep(NEXT_NOON);
        expect(sent()).toHaveLength(2);
        expect(sent()[1]!.message).toContain('by 1.0M');
    });

    it('is one message for a day, newest first, five lines and how many more', async () => {
        for (let i = 0; i < 4; i++) {
            const game = await makeGame(`Table ${i}`);
            await score(ME, 1000, '2026-12-06T12:00:00.000Z', { game });
            await score(PETE, 2000, `2026-12-11T0${i + 1}:00:00.000Z`, { game });
            await score(LEON, 3000, `2026-12-11T0${i + 1}:30:00.000Z`, { game });
        }
        await score(PETE, 5_000_950, '2026-12-11T09:00:00.000Z', { game: afm });
        await sweep(NOON);
        expect(sent()).toHaveLength(1);
        const { message, pushBody, pushUrl } = sent()[0]!;
        const lines = message.split('\n');
        expect(lines[0]).toBe('Players you follow passed you on the Global Scoreboard:');
        expect(lines[1]).toBe(`• **PinballPete** beat your [Attack from Mars](<https://arcaid.app/games/${afm}?category=simulation>) score by 950`);
        expect(lines[2]).toContain('**Leon** beat your [Table 3]');
        expect(lines.slice(6)).toEqual(['and 4 more', 'https://arcaid.app/scoreboard?slice=friends']);
        expect(pushBody).toBe('PinballPete beat your Attack from Mars score by 950, and 8 more.');
        expect(pushUrl).toBe('https://arcaid.app/scoreboard?slice=friends');
        expect(message.length).toBeLessThan(2000);
    });

    it('keeps the boards of one table apart', async () => {
        await score(PETE, 99_000_000, EVENING, { engine: 'fx' });
        await sweep(NOON);
        expect(notify).not.toHaveBeenCalled();
    });

    it('never tells of somebody I do not follow, of myself, or of a pass from before I followed them', async () => {
        await score(STRANGER, 9_000_000, EVENING);
        await score(ME, 9_500_000, EVENING);
        await sweep(NOON);
        await score(STRANGER, 9_900_000, '2026-12-11T19:00:00.000Z');
        at('2026-12-11T20:00:00.000Z');
        await FriendsService.addFriendById(ME, STRANGER);
        await (await getDatabase()).run(`UPDATE friendships SET created_at = '2026-12-11 20:00:00' WHERE friend_user_id = ?`, STRANGER);
        await sweep(NEXT_NOON);
        expect(notify).not.toHaveBeenCalled();
    });

    it('checks again at noon: a deleted, corrected or hidden score and an unfollow drop the line', async () => {
        const db = await getDatabase();
        const drops: Array<(id: string) => Promise<unknown>> = [
            id => GlobalScoreService.softDelete(id, 'admin'),
            id => GlobalScoreService.hardDelete(id, 'admin'),
            id => db.run('UPDATE global_scores SET score = 10 WHERE id = ?', id),
            id => GlobalScoreService.setShareToGlobal({ scoreId: id, viewerId: PETE, share: false }),
            () => db.run('UPDATE global_games SET global_leaderboard = 0 WHERE id = ?', mm),
            () => FriendsService.removeFriend(ME, PETE),
        ];
        for (const [i, drop] of drops.entries()) {
            const day = 11 + i;
            const id = await score(PETE, 6_000_000 + i, `2026-12-${day}T02:00:00.000Z`);
            await drop(id);
            await db.run('DELETE FROM auto_score_suppressions');
            await sweep(`2026-12-${day}T18:00:00.000Z`);
            expect(notify, `drop ${i}`).not.toHaveBeenCalled();
            await db.run('DELETE FROM global_scores WHERE id = ?', id);
            await db.run('UPDATE global_games SET global_leaderboard = 1');
        }
    });

    it('never tells of a private score, and tells when it is posted later, once', async () => {
        const id = await score(PETE, 6_000_000, EVENING, { secret: true });
        await sweep(NOON);
        await sweep(NEXT_NOON);
        expect(notify).not.toHaveBeenCalled();
        const share = (iso: string, on: boolean) => {
            at(iso);
            return GlobalScoreService.setShareToGlobal({ scoreId: id, viewerId: PETE, share: on });
        };
        expect(await share('2026-12-12T20:00:00.000Z', true)).toMatchObject({ ok: true, changed: true });
        await sweep('2026-12-13T18:00:00.000Z');
        expect(notify).toHaveBeenCalledTimes(1);
        // Off and on again is no new score.
        await share('2026-12-13T20:00:00.000Z', false);
        await share('2026-12-13T21:00:00.000Z', true);
        await sweep('2026-12-14T18:00:00.000Z');
        expect(notify).toHaveBeenCalledTimes(1);
    });

    it('does not repeat a public score taken off and put back', async () => {
        const id = await score(PETE, 6_000_000, EVENING);
        await sweep(NOON);
        for (const share of [false, true]) {
            at('2026-12-11T20:00:00.000Z');
            await GlobalScoreService.setShareToGlobal({ scoreId: id, viewerId: PETE, share });
        }
        await sweep(NEXT_NOON);
        expect(notify).toHaveBeenCalledTimes(1);
    });

    it('counts every login of one person as one player', async () => {
        const db = await getDatabase();
        // Follow and scores under the Google id, linked to Leon's Discord later in the day.
        await FriendsService.removeFriend(ME, LEON);
        await profile(GOOGLE, 'LeonG');
        await FriendsService.addFriendById(ME, GOOGLE);
        await db.run(`UPDATE friendships SET created_at = '2026-12-01 12:00:00'`);
        await score(GOOGLE, 6_000_000, EVENING);
        await IdentityLinkService.createLink(GOOGLE, LEON);
        await sweep(NOON);
        expect(sent()).toHaveLength(1);
        expect(sent()[0]!.message).toContain('**Leon** beat your');
    });

    it('carries the day over when my own Google login is linked, and never tells me about myself', async () => {
        await NotificationService.mergePrefs(GOOGLE, { friendPassed: true });
        await profile(GOOGLE, 'MeG');
        await FriendsService.addFriendById(GOOGLE, ME);
        await FriendsService.addFriendById(GOOGLE, PETE);
        await (await getDatabase()).run(`UPDATE friendships SET created_at = '2026-12-01 12:00:00'`);
        await NotificationService.mergePrefs(ME, { friendPassed: false });
        await sweep('2026-12-10T20:00:00.000Z');
        expect(await row()).toBeUndefined();
        expect(await row(GOOGLE)).toBeDefined();
        await score(PETE, 6_000_000, EVENING);
        await (await getDatabase()).run('DELETE FROM user_preferences WHERE discord_user_id = ?', ME);
        await IdentityLinkService.createLink(GOOGLE, ME);
        await sweep(NOON);
        expect(sent().map(s => [s.userId, s.message.split('\n')[0]])).toEqual(
            [[ME, '**PinballPete** beat your **Medieval Madness** score by 1.0M.']]);
    });

    it('never shows a raw id, and a name can neither ping nor mask a link', async () => {
        const db = await getDatabase();
        await db.run('DELETE FROM user_profiles WHERE discord_user_id = ?', LEON);
        await score(LEON, 6_000_000, EVENING);
        await sweep(NOON);
        expect(sent()[0]!.message).toContain('**A player you follow** beat your');
        await db.run(`UPDATE user_profiles SET display_name = '@everyone [x](http://e) <@1>' WHERE discord_user_id = ?`, PETE);
        await score(PETE, 6_000_000, '2026-12-11T20:00:00.000Z');
        await sweep(NEXT_NOON);
        expect(sent()[1]!.message).toContain('**@\u200Beveryone \\[x\\](http://e) \\<@\u200B1>** beat your');
        expect(sent().map(s => s.message + s.pushBody).join()).not.toContain(LEON);
    });
});

describe('when it starts, stops and fails', () => {
    it('says nothing about passes from before the alert was on, or from while it was off', async () => {
        await NotificationService.mergePrefs(ME, { friendPassed: false });
        await sweep('2026-12-10T20:00:00.000Z');
        expect(await row()).toBeUndefined();
        await score(PETE, 6_000_000, EVENING);
        await sweep(NOON);
        await NotificationService.mergePrefs(ME, { friendPassed: true });
        await sweep('2026-12-11T18:15:00.000Z');
        await sweep(NEXT_NOON);
        expect(notify).not.toHaveBeenCalled();
    });

    it('catches up after being down at noon, and only once', async () => {
        await score(PETE, 6_000_000, EVENING);
        await sweep('2026-12-11T21:40:00.000Z');
        await sweep('2026-12-11T21:45:00.000Z');
        expect(notify).toHaveBeenCalledTimes(1);
    });

    it('tries an undelivered digest again the next day, never the same day', async () => {
        await score(PETE, 6_000_000, EVENING);
        notify.mockResolvedValue(false);
        await sweep(NOON);
        await sweep('2026-12-11T18:15:00.000Z');
        expect(notify).toHaveBeenCalledTimes(1);
        notify.mockResolvedValue(true);
        await sweep(NEXT_NOON);
        await sweep('2026-12-13T18:00:00.000Z');
        expect(notify).toHaveBeenCalledTimes(2);
    });

    it('does not repeat one a browser already got', async () => {
        await NotificationService.mergePrefs(ME, { webPush: true });
        await score(PETE, 6_000_000, EVENING);
        notify.mockResolvedValue(false);
        await sweep(NOON);
        await sweep(NEXT_NOON);
        expect(notify).toHaveBeenCalledTimes(1);
    });

    it('two sweeps at once send one digest', async () => {
        await score(PETE, 6_000_000, EVENING);
        at(NOON);
        await Promise.all([FriendPassedService.sweep(), FriendPassedService.sweep()]);
        expect(notify).toHaveBeenCalledTimes(1);
    });
});

describe('beside the other alerts', () => {
    it('leaves out a pass that "dethroned" already told them about, unless that message failed', async () => {
        const { LobbyFeedGenerator } = await import('../services/LobbyFeedGenerator.js');
        const { ScoreHistoryService } = await import('../services/ScoreHistoryService.js');
        const { drainBackgroundTasks } = await import('../utils/backgroundTasks.js');
        const roomId = await createTestRoom();
        const post = async (id: string, value: number) => {
            const historyId = await ScoreHistoryService.log({
                gameName: 'Medieval Madness', username: `n${id.slice(-2)}`, score: value, discordUserId: id, submittedByUserId: id,
                source: 'community', gameRoomId: roomId, platform: 'vpx',
            } as any);
            await LobbyFeedGenerator.onScoreSubmitted({
                gameRoomId: roomId, gameName: 'Medieval Madness', username: `n${id.slice(-2)}`, score: value, discordUserId: id,
                source: 'community', historyId: historyId as number | null,
            });
            await drainBackgroundTasks();
        };
        const passed = () => sent().filter(s => s.type === 'friendPassed').length;
        const db = await getDatabase();
        for (const id of [ME, PETE]) {
            await db.run('INSERT INTO user_mappings (discord_user_id, iscored_username) VALUES (?, ?)', id, `n${id.slice(-2)}`);
        }
        await post(ME, 5_000_000);
        await score(PETE, 6_000_000, EVENING);
        await post(PETE, 6_000_000);
        expect(sent().filter(s => s.type === 'rankDethroned')).toHaveLength(1);
        expect(JSON.parse((await row()).told_scores)).toEqual([6_000_000]);
        await sweep(NOON);
        expect(passed()).toBe(0);
        expect((await row()).told_scores).toBe('[]');

        await score(ME, 7_000_000, '2026-12-11T19:00:00.000Z');
        await post(ME, 7_000_000);
        notify.mockResolvedValue(false);
        await score(PETE, 8_000_000, '2026-12-11T20:00:00.000Z');
        await post(PETE, 8_000_000);
        notify.mockResolvedValue(true);
        await sweep(NEXT_NOON);
        expect(passed()).toBe(1);
    });

    it('is an opt-in type with web push, in the Discord menu, which holds at most 25 choices', async () => {
        expect((await NotificationService.getPrefs(STRANGER)).friendPassed).toBe(false);
        expect(WEB_PUSH_TYPES.has('friendPassed')).toBe(true);
        const choices = (notifications.data.toJSON() as any).options[0].choices;
        expect(choices.map((c: any) => c.value)).toContain('friendPassed');
        expect(choices.length).toBeLessThanOrEqual(25);
    });
});
