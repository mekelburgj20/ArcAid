import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import { setupTestDb, createTestRoom, createTestTournament, createTestGame } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { shortenCooldown } from '../utils/cooldown.js';
import { drainBackgroundTasks } from '../utils/backgroundTasks.js';
import { submitscore, findSubmitCandidates, SUBMIT_CHOICE_PREFIX } from '../discord/commands/submitscore.js';
import { GameRoomSettingsService } from '../services/GameRoomSettingsService.js';
import { EventService } from '../services/EventService.js';
import { IdentityAliasEffectsService } from '../services/IdentityAliasEffectsService.js';
import { IdentityClaimService } from '../services/IdentityClaimService.js';
import { LobbyFeedGenerator } from '../services/LobbyFeedGenerator.js';
import { IScoredSessionRegistry } from '../engine/IScoredSessionRegistry.js';
import { UserProfileService } from '../services/UserProfileService.js';
import { BLOCKED_TERMS } from '../utils/blocklistTerms.js';
import * as resolver from '../services/SubmissionGameResolver.js';
import { SANCTIONED_TYPED_REFUSED_MESSAGE } from '../services/EventSubmissionGate.js';

/**
 * E1 — Discord `/submit-score` and the two-active-games-of-one-name bug.
 *
 * The command looked its game up by bare name with no order and no room, so a
 * score could land on another tournament's card, or another server's. It now
 * resolves once through `SubmissionGameResolver`, the list says which
 * tournament, and a typed name that fits several is asked back. Its first-use
 * name goes through `IdentityClaimService.claim`.
 */

const GUILD = '3000000000000000001';
const OTHER_GUILD = '3000000000000000002';
const GAME = 'Black Rose';

let userSeq = 0;
/** A fresh snowflake per call: the command has a 30 s per-user cooldown. */
const nextUser = () => `4000000000000000${String(++userSeq).padStart(3, '0')}`;

function makeSubmit(strings: Record<string, string>, opts: {
    userId?: string; displayName?: string; guildId?: string; score?: number;
} = {}) {
    const userId = opts.userId ?? nextUser();
    const displayName = opts.displayName ?? `Player ${userId.slice(-3)}`;
    const replies: string[] = [];
    const collectors: Record<string, (arg: unknown) => Promise<void>> = {};
    /** Edits aimed at the rating message, kept apart from the score reply's. */
    const ratingEdits: string[] = [];
    const ratingMessage = {
        id: 'rating-message',
        createMessageComponentCollector: () => ({
            on: (event: string, fn: (arg: unknown) => Promise<void>) => { collectors[event] = fn; },
        }),
    };
    const interaction = {
        user: { id: userId, tag: `${displayName}#0`, displayName },
        guildId: opts.guildId ?? GUILD,
        guild: { members: { fetch: async () => ({ displayName }) } },
        ephemeral: true,
        options: {
            getString: (n: string) => strings[n] ?? null,
            getInteger: () => opts.score ?? 5000,
            getAttachment: () => ({ url: 'https://cdn.example.invalid/p.png', name: 'p.png' }),
            getBoolean: () => null,
        },
        deferReply: async () => {},
        reply: async (p: { content: string }) => { replies.push(p.content); },
        editReply: async (p: string | { content: string; message?: unknown }) => {
            if (typeof p !== 'string' && p.message === ratingMessage) ratingEdits.push(p.content);
            else replies.push(typeof p === 'string' ? p : p.content);
        },
        followUp: async () => ratingMessage,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any;
    return { interaction, replies, userId, collectors, ratingEdits };
}

async function submit(strings: Record<string, string>, opts: Parameters<typeof makeSubmit>[1] = {}) {
    const ctx = makeSubmit(strings, opts);
    await submitscore.execute(ctx.interaction);
    await drainBackgroundTasks();
    return { ...ctx, reply: ctx.replies[ctx.replies.length - 1] ?? '' };
}

async function autocompleteGame(guildId: string, typed = '') {
    let choices: Array<{ name: string; value: string }> = [];
    await submitscore.autocomplete!({
        guildId, user: { id: 'ac-user' },
        options: { getFocused: () => ({ name: 'game', value: typed }), getString: () => null },
        respond: async (c: typeof choices) => { choices = c; },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    return choices;
}

async function linkedRoom(slug: string, guildId = GUILD) {
    const roomId = await createTestRoom(slug, slug);
    await GameRoomSettingsService.set(roomId, 'DISCORD_GUILD_ID', guildId);
    return roomId;
}

async function seedCatalogue(name: string) {
    const db = await getDatabase();
    await db.run(
        `INSERT INTO global_games (id, name, type, platforms, status) VALUES (?, ?, 'pinball', '["real"]', 'approved')`,
        crypto.randomUUID(), name,
    );
}

/** The incident's shape: one table ACTIVE in two tournaments of one room. */
async function seedTwins(slug = 'twins') {
    const roomId = await linkedRoom(slug);
    await seedCatalogue(GAME);
    const weekly = await createTestTournament(roomId, { name: 'Weekly Grind - VR' });
    const daily = await createTestTournament(roomId, { name: 'Daily Grind' });
    const weeklyGame = await createTestGame(weekly, { name: GAME, startDate: '2026-09-03T00:00:00.000Z' });
    const dailyGame = await createTestGame(daily, { name: GAME, startDate: '2026-09-06T03:00:00.000Z' });
    return { roomId, weekly, daily, weeklyGame, dailyGame };
}

async function counts() {
    const db = await getDatabase();
    const n = async (t: string) => (await db.get(`SELECT COUNT(*) AS n FROM ${t}`)).n as number;
    return { submissions: await n('submissions'), history: await n('score_history'), global: await n('global_scores') };
}
const NOTHING = { submissions: 0, history: 0, global: 0 };

const savedGuild = process.env.DISCORD_GUILD_ID;
beforeEach(async () => {
    await setupTestDb();
    delete process.env.DISCORD_GUILD_ID;
    delete process.env.DISCORD_BOT_TOKEN;
    fs.mkdirSync('data', { recursive: true }); // the command keeps the photo there while it works
    vi.stubGlobal('fetch', async () => ({ arrayBuffer: async () => new ArrayBuffer(8) }));
});
afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    if (savedGuild === undefined) delete process.env.DISCORD_GUILD_ID;
    else process.env.DISCORD_GUILD_ID = savedGuild;
});

describe('/submit-score: which game the score lands on', () => {
    it('the list gives a shared name one choice per tournament, carrying the card id; a lone name stays plain', async () => {
        const f = await seedTwins();
        await createTestGame(f.daily, { name: 'Fish Tales' });

        const choices = await autocompleteGame(GUILD);
        expect(choices).toContainEqual({ name: `${GAME} (Weekly Grind - VR)`, value: `${SUBMIT_CHOICE_PREFIX}${f.weeklyGame}` });
        expect(choices).toContainEqual({ name: `${GAME} (Daily Grind)`, value: `${SUBMIT_CHOICE_PREFIX}${f.dailyGame}` });
        expect(choices).toContainEqual({ name: 'Fish Tales (Daily Grind)', value: 'Fish Tales' });
    });

    for (const which of ['weekly', 'daily'] as const) {
        it(`the ${which} choice lands on that card everywhere, from one resolution`, async () => {
            const f = await seedTwins();
            const gameId = which === 'weekly' ? f.weeklyGame : f.dailyGame;
            const tournamentId = which === 'weekly' ? f.weekly : f.daily;
            const db = await getDatabase();
            await db.run(`UPDATE games SET iscored_id = 'isc-' || id`);
            for (const [k, v] of [['ISCORED_USERNAME', 'u'], ['ISCORED_PASSWORD', 'p'], ['ISCORED_PUBLIC_URL', 'https://www.iscored.info/room']]) {
                await GameRoomSettingsService.set(f.roomId, k!, v!);
            }
            const pushed: unknown[] = [];
            vi.spyOn(IScoredSessionRegistry.getInstance(), 'withSession').mockImplementation(
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                async (_c: any, fn: any) => fn({ submitScore: async (id: string) => { pushed.push(id); } }),
            );
            const resolveSpy = vi.spyOn(resolver, 'resolveSubmissionGame');
            const lobby = vi.spyOn(LobbyFeedGenerator, 'onScoreSubmitted').mockResolvedValue();

            const { reply } = await submit({ game: `${SUBMIT_CHOICE_PREFIX}${gameId}` });
            expect(reply).toContain('Successfully submitted');
            expect(reply).toContain(which === 'weekly' ? 'Weekly Grind - VR' : 'Daily Grind');

            const sub = await db.all('SELECT game_id, submitted_during_tournament_id AS t FROM submissions');
            expect(sub).toEqual([{ game_id: gameId, t: tournamentId }]);
            const hist = await db.all('SELECT game_id, game_name, submitted_during_tournament_id AS t FROM score_history');
            expect(hist).toEqual([{ game_id: gameId, game_name: GAME, t: tournamentId }]);
            const global = await db.all('SELECT origin_game_id, submitted_during_tournament_id AS t FROM global_scores');
            expect(global).toEqual([{ origin_game_id: gameId, t: tournamentId }]);
            expect(pushed).toEqual([`isc-${gameId}`]);
            expect(lobby).toHaveBeenCalledWith(expect.objectContaining({ tournamentId, gameName: GAME }));
            expect(resolveSpy).toHaveBeenCalledTimes(1);
        });
    }

    it('a typed name two tournaments run is asked back, and nothing is written', async () => {
        await seedTwins();
        const { reply } = await submit({ game: 'black rose' });
        expect(reply).toContain('was not submitted');
        expect(reply).toContain('Weekly Grind - VR');
        expect(reply).toContain('Daily Grind');
        expect(await counts()).toEqual(NOTHING);
    });

    it('a typed name two rooms of this server run is asked back, naming the rooms', async () => {
        const a = await linkedRoom('room-a');
        const b = await linkedRoom('room-b');
        await seedCatalogue(GAME);
        for (const r of [a, b]) await createTestGame(await createTestTournament(r, { name: 'Daily Grind' }), { name: GAME });
        const { reply } = await submit({ game: GAME });
        expect(reply).toContain('Daily Grind, room-a');
        expect(reply).toContain('Daily Grind, room-b');
        expect(await counts()).toEqual(NOTHING);
    });

    it('a typed name only one tournament runs still works, whatever its case', async () => {
        const roomId = await linkedRoom('typed');
        await seedCatalogue(GAME);
        const gameId = await createTestGame(await createTestTournament(roomId), { name: GAME });
        const { reply } = await submit({ game: 'BLACK rose' });
        expect(reply).toContain(`**${GAME}** (Test Tournament)`);
        const db = await getDatabase();
        expect(await db.all('SELECT game_id FROM submissions')).toEqual([{ game_id: gameId }]);
    });

    it("another server's game is never reached: not when this server runs the same table, nor by id", async () => {
        await seedCatalogue(GAME);
        const foreign = await linkedRoom('foreign', OTHER_GUILD);
        const foreignGame = await createTestGame(await createTestTournament(foreign), { name: GAME });
        const mine = await linkedRoom('mine');
        const myGame = await createTestGame(await createTestTournament(mine), { name: GAME });

        expect((await submit({ game: `${SUBMIT_CHOICE_PREFIX}${foreignGame}` })).reply).toContain('no longer active');
        expect(await counts()).toEqual(NOTHING);

        expect((await submit({ game: GAME })).reply).toContain('Successfully submitted');
        const db = await getDatabase();
        expect(await db.all('SELECT game_id FROM submissions')).toEqual([{ game_id: myGame }]);
    });

    it('a choice whose card closed since is refused, never moved to the other tournament', async () => {
        const f = await seedTwins();
        const db = await getDatabase();
        await db.run(`UPDATE games SET status = 'COMPLETED' WHERE id = ?`, f.weeklyGame);
        const { reply } = await submit({ game: `${SUBMIT_CHOICE_PREFIX}${f.weeklyGame}` });
        expect(reply).toContain('no longer active');
        expect(await counts()).toEqual(NOTHING);
    });

    it('a room-less Throwdown is never a candidate, not even on a legacy env server', async () => {
        const db = await getDatabase();
        await db.run(
            `INSERT INTO tournaments (id, name, type, mode, cadence, is_active, game_room_id, format)
             VALUES ('td-1', 'Throwdown', 'DG', 'pinball', '{}', 1, NULL, 'event')`,
        );
        await createTestGame('td-1', { name: GAME });
        expect(await findSubmitCandidates({ roomIds: [], legacyEnv: true, notMemberOf: [] }, GAME)).toEqual([]);
    });

    it('a live event round wins over the rotation card of its name, as on the web, and the reply says so', async () => {
        const f = await seedTwins('event-room');
        const db = await getDatabase();
        await db.run(
            `INSERT INTO tournaments (id, name, type, mode, cadence, is_active, game_room_id, format)
             VALUES ('ev-1', 'Stream Night', 'DG', 'pinball', '{"timezone":"UTC"}', 1, ?, 'event')`, f.roomId,
        );
        // The save refuses a table a rotation has live, but a rotation can
        // pick the table up after the save: same order here.
        await db.run(`UPDATE games SET status = 'QUEUED'`);
        const [round] = await EventService.createOrUpdateEvent('ev-1', {
            rounds: [{
                roundNo: 1, gameName: GAME,
                scheduledStartAt: new Date(Date.now() - 60_000).toISOString(),
                scheduledEndAt: new Date(Date.now() + 1_800_000).toISOString(),
            }],
            checkinRequired: false,
        });
        await db.run(`UPDATE games SET status = 'ACTIVE'`);

        const { reply } = await submit({ game: `${SUBMIT_CHOICE_PREFIX}${f.dailyGame}` });
        expect(reply).toContain('Stream Night');
        expect(await db.all('SELECT game_id FROM submissions')).toEqual([{ game_id: round!.id }]);
    });

    it("the gates judge the chosen card's tournament", async () => {
        const f = await seedTwins();
        const db = await getDatabase();
        await db.run('UPDATE tournaments SET max_attempts = 3 WHERE id = ?', f.weekly);
        expect((await submit({ game: `${SUBMIT_CHOICE_PREFIX}${f.weeklyGame}` })).reply).toContain('limits attempts');
        expect(await counts()).toEqual(NOTHING);
        expect((await submit({ game: `${SUBMIT_CHOICE_PREFIX}${f.dailyGame}` })).reply).toContain('Successfully submitted');
    });

    it('the tip typed after the score goes to the room the score went to', async () => {
        await seedCatalogue(GAME);
        const foreign = await linkedRoom('tip-foreign', OTHER_GUILD);
        await createTestGame(await createTestTournament(foreign), { name: GAME });
        const mine = await linkedRoom('tip-mine');
        await createTestGame(await createTestTournament(mine), { name: GAME });

        const { collectors } = await submit({ game: GAME });
        await collectors.collect!({
            customId: 'rate_x_4',
            update: async () => {}, showModal: async () => {}, editReply: async () => {},
            awaitModalSubmit: async () => ({
                fields: { getTextInputValue: () => 'Aim for the ship' }, reply: async () => {},
            }),
        });
        const db = await getDatabase();
        expect(await db.all('SELECT game_room_id, body FROM game_comments')).toEqual([{ game_room_id: mine, body: 'Aim for the ship' }]);
    });

    it('the rating buttons rate the catalogue game the chosen card is linked to (C23.4.2)', async () => {
        const f = await seedTwins();
        const db = await getDatabase();
        await db.run(`INSERT INTO global_games (id, name, type, manufacturer, platforms, status) VALUES ('other', ?, 'pinball', 'Bally', '["real"]', 'approved')`, GAME);
        const [one, two] = await db.all('SELECT id FROM global_games ORDER BY id');
        await db.run('UPDATE games SET global_game_id = ? WHERE id = ?', one.id, f.weeklyGame);
        await db.run('UPDATE games SET global_game_id = ? WHERE id = ?', two.id, f.dailyGame);
        for (const [game, stars] of [[f.weeklyGame, 5], [f.dailyGame, 1]] as const) {
            const { collectors } = await submit({ game: `${SUBMIT_CHOICE_PREFIX}${game}` });
            await collectors.collect!({
                customId: `rate_x_${stars}`, update: async () => {}, showModal: async () => {}, editReply: async () => {},
                awaitModalSubmit: async () => { throw new Error('no tip'); },
            });
        }
        expect(await db.all('SELECT global_game_id AS g, rating FROM global_game_ratings ORDER BY rating DESC'))
            .toEqual([{ g: one.id, rating: 5 }, { g: two.id, rating: 1 }]);
    });

    it('W146: a Sanctioned card refuses the typed score with the reason and writes nothing; its Open-play twin takes it', async () => {
        const f = await seedTwins();
        const db = await getDatabase();
        await db.run(`UPDATE tournaments SET integrity_mode = 'sanctioned' WHERE id = ?`, f.weekly);
        const lobby = vi.spyOn(LobbyFeedGenerator, 'onScoreSubmitted').mockResolvedValue();

        const refused = await submit({ game: `${SUBMIT_CHOICE_PREFIX}${f.weeklyGame}` });
        expect(refused.reply).toBe(SANCTIONED_TYPED_REFUSED_MESSAGE);
        expect(await counts()).toEqual(NOTHING);
        expect(lobby).not.toHaveBeenCalled();
        const problem = await db.get<{ severity: string; details: string }>(
            `SELECT severity, details FROM activity_log WHERE event_type = 'score_refused'`);
        expect(problem?.severity).toBe('problem');

        expect((await submit({ game: `${SUBMIT_CHOICE_PREFIX}${f.dailyGame}` })).reply).toContain('Successfully submitted');
    });
});

describe('/submit-score: the cooldown is for scores, and an unused rating leaves the reply alone (E28)', () => {
    const at = (ms: number) => vi.setSystemTime(Date.UTC(2026, 11, 13, 12) + ms);
    beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); at(0); });
    afterEach(() => { vi.useRealTimers(); });

    it('an ambiguous name is put right a few seconds later; the score then costs the full 30 seconds', async () => {
        const f = await seedTwins();
        const userId = nextUser();
        expect((await submit({ game: GAME }, { userId })).reply).toContain('was not submitted');
        // Still a short wait, so the command cannot be hammered.
        at(2_000);
        expect((await submit({ game: GAME }, { userId })).reply).toBe('Please wait 3s before submitting another score.');
        at(5_000);
        const choice = `${SUBMIT_CHOICE_PREFIX}${f.dailyGame}`;
        expect((await submit({ game: choice }, { userId })).reply).toContain('Successfully submitted');
        at(15_000);
        expect((await submit({ game: choice }, { userId })).reply).toContain('Please wait 20s');
    });

    it.each([
        ['an unknown name', { game: 'Nope' }, {}, 'Could not find'],
        ['a score of zero', { game: GAME }, { score: 0 }, 'positive number'],
        ['a device missing', { game: GAME }, {}, 'Which device'],
        ['an engine that does not fit', { game: GAME, engine: 'zzz' }, {}, ''],
        ['a server with no room', { game: GAME }, { guildId: '3000000000000000009' }, "isn't linked"],
    ] as const)('%s writes nothing and gives the wait back', async (_what, strings, opts, says) => {
        const roomId = await linkedRoom('retry');
        const db = await getDatabase();
        await db.run(`INSERT INTO global_games (id, name, type, platforms, status) VALUES ('br', ?, 'pinball', '["vpx"]', 'approved')`, GAME);
        await createTestGame(await createTestTournament(roomId), { name: GAME });
        const userId = nextUser();
        expect((await submit(strings, { userId, ...opts })).reply).toContain(says);
        expect(await counts()).toEqual(NOTHING);
        at(5_000);
        expect((await submit({ game: GAME, engine: 'vpx', device: 'pc' }, { userId })).reply).toContain('Successfully submitted');
    });

    it('a try that failed after the photo was fetched keeps the wait', async () => {
        const f = await seedTwins();
        const userId = nextUser();
        const choice = `${SUBMIT_CHOICE_PREFIX}${f.dailyGame}`;
        vi.stubGlobal('fetch', async () => { throw new Error('cdn down'); });
        expect((await submit({ game: choice }, { userId })).reply).toContain('An error occurred');
        at(6_000);
        expect((await submit({ game: choice }, { userId })).reply).toContain('Please wait 24s');
    });

    it('when nobody rates, only the rating message changes', async () => {
        const f = await seedTwins();
        const ctx = await submit({ game: `${SUBMIT_CHOICE_PREFIX}${f.dailyGame}` });
        const before = [...ctx.replies];
        await ctx.collectors.end!(new Map());
        expect(ctx.replies).toEqual(before);
        expect(ctx.reply).toContain('#1');
        expect(ctx.ratingEdits).toHaveLength(1);
    });
});

describe('/submit-score: the name a first-time player submits under', () => {
    async function oneGame() {
        const roomId = await linkedRoom('names');
        await seedCatalogue(GAME);
        const gameId = await createTestGame(await createTestTournament(roomId), { name: GAME });
        return { roomId, gameId };
    }
    const claims = async (userId: string) => (await getDatabase()).all(
        'SELECT iscored_username AS name, status, auto_matched_on FROM identity_claims WHERE claimant_user_id = ?', userId);
    const aliases = async (userId: string) => (await (await getDatabase()).all(
        'SELECT iscored_username FROM user_mappings WHERE discord_user_id = ? ORDER BY rowid', userId)).map(r => r.iscored_username);
    const giveAlias = async (userId: string, name: string) => (await getDatabase()).run(
        'INSERT INTO user_mappings (discord_user_id, iscored_username) VALUES (?, ?)', userId, name);

    it('their own Discord name is linked through the claim service: audited, effects once', async () => {
        await oneGame();
        const userId = nextUser();
        await (await getDatabase()).run('INSERT INTO user_profiles (discord_user_id, username) VALUES (?, ?)', userId, 'ChalataLove');
        const claim = vi.spyOn(IdentityClaimService, 'claim');
        const linked = vi.spyOn(IdentityAliasEffectsService, 'onAliasLinked');

        const { reply } = await submit({ game: GAME }, { userId, displayName: 'ChalataLove' });
        expect(reply).toContain('Successfully submitted');
        expect(claim).toHaveBeenCalledTimes(1);
        expect(linked.mock.calls.filter(c => c[1] === 'ChalataLove')).toHaveLength(1);
        expect(await aliases(userId)).toEqual(['ChalataLove']);
        expect(await claims(userId)).toMatchObject([{ name: 'ChalataLove', status: 'approved' }]);
    });

    it('a server nickname nobody vouched for waits for a room admin; the score counts, the request is filed once', async () => {
        const f = await oneGame();
        const userId = nextUser();
        const ctx = makeSubmit({ game: GAME }, { userId, displayName: 'Nick', score: 100 });
        await submitscore.execute(ctx.interaction);
        await drainBackgroundTasks();
        expect(ctx.replies.at(-1)).toContain('saved as **Nick**');
        expect(ctx.replies.at(-1)).toContain('room admin');
        expect(await aliases(userId)).toEqual([]);
        const db = await getDatabase();
        expect(await db.all('SELECT id, submitted_by_user_id AS u FROM submissions')).toEqual([{ id: `${f.gameId}-nick`, u: userId }]);

        const { claimSubmitName } = await import('../discord/commands/submitscore.js');
        expect((await claimSubmitName(userId, f.roomId, 'Nick')).note).toContain('room admin');
        expect(await claims(userId)).toHaveLength(1);

        // Turned down: later scores neither ask again nor nag.
        await db.run(`UPDATE identity_claims SET status = 'rejected'`);
        expect(await claimSubmitName(userId, f.roomId, 'Nick')).toEqual({ username: 'Nick', note: null });
        expect(await claims(userId)).toHaveLength(1);
    });

    it("a name another player holds: the score is kept under a free name and the holder's row is untouched", async () => {
        const f = await oneGame();
        const db = await getDatabase();
        await giveAlias('holder-1', 'Bob');
        await db.run(
            `INSERT INTO submissions (id, game_id, discord_user_id, submitted_by_user_id, iscored_username, score, timestamp)
             VALUES (?, ?, 'holder-1', 'holder-1', 'Bob', 100, datetime('now'))`, `${f.gameId}-bob`, f.gameId,
        );
        const userId = nextUser();
        const { reply } = await submit({ game: GAME }, { userId, displayName: 'Bob', score: 9000 });
        expect(reply).toContain('Successfully submitted');
        expect(reply).toContain('belongs to another player');
        expect(reply).toContain('**Bob\\_2**');
        expect(await db.all('SELECT id, discord_user_id AS u, score FROM submissions ORDER BY score')).toEqual([
            { id: `${f.gameId}-bob`, u: 'holder-1', score: 100 },
            { id: `${f.gameId}-bob_2`, u: userId, score: 9000 },
        ]);
        expect(await aliases(userId)).toEqual([]);

        // The same player keeps the same name next time.
        const { claimSubmitName } = await import('../discord/commands/submitscore.js');
        expect((await claimSubmitName(userId, f.roomId, 'Bob'))!.username).toBe('Bob_2');
    });

    // E29: the player never chooses the name, as on the website. An outdated
    // Discord client can still send the old `username` option.
    it('the command offers no username option, and one sent anyway is ignored (E29)', async () => {
        const f = await oneGame();
        const db = await getDatabase();
        await giveAlias('holder-1', 'Bob');
        await db.run(
            `INSERT INTO submissions (id, game_id, discord_user_id, submitted_by_user_id, iscored_username, score, timestamp)
             VALUES (?, ?, 'holder-1', 'holder-1', 'Bob', 100, datetime('now'))`, `${f.gameId}-bob`, f.gameId,
        );
        const userId = nextUser();
        await giveAlias(userId, 'Mine');

        for (const username of ['Bob', 'Nobody Yet']) {
            await submit({ game: GAME, username }, { userId, score: 9000 });
            shortenCooldown(userId, 'submit-score', 30, 0);
        }
        expect(await db.all('SELECT id, discord_user_id AS u, score FROM submissions ORDER BY score')).toEqual([
            { id: `${f.gameId}-bob`, u: 'holder-1', score: 100 },
            { id: `${f.gameId}-mine`, u: userId, score: 9000 },
        ]);
        expect(await db.all('SELECT DISTINCT iscored_username AS n FROM score_history')).toEqual([{ n: 'Mine' }]);
        expect(submitscore.data.toJSON().options!.map(o => o.name)).not.toContain('username');
    });

    it('several linked names: the one they use in this room, else the oldest (E29)', async () => {
        const f = await oneGame();
        const db = await getDatabase();
        const [first, second] = [nextUser(), nextUser()];
        for (const u of [first, second]) for (const n of ['Old', 'New']) {
            await db.run('INSERT INTO user_mappings (discord_user_id, iscored_username, created_at) VALUES (?, ?, ?)',
                u, `${n}-${u}`, n === 'Old' ? '2026-01-01' : '2026-02-01');
        }
        await db.run(`INSERT INTO room_members (user_id, room_id, source, display_name) VALUES (?, ?, 'self_join', ?)`, second, f.roomId, `New-${second}`);
        await submit({ game: GAME }, { userId: first });
        await submit({ game: GAME }, { userId: second });
        expect((await db.all('SELECT iscored_username AS n FROM submissions ORDER BY rowid')).map(r => r.n))
            .toEqual([`Old-${first}`, `New-${second}`]);
    });

    it('a server nickname set to a name another player uses in the room is not a way in (E29)', async () => {
        const f = await oneGame();
        const db = await getDatabase();
        await db.run(`INSERT INTO room_members (user_id, room_id, source, display_name) VALUES ('web-1', ?, 'self_join', 'Carla')`, f.roomId);
        const userId = nextUser();
        const { reply } = await submit({ game: GAME }, { userId, displayName: 'carla' });
        expect(reply).toContain('belongs to another player');
        expect(reply).toContain('**carla\\_2**');
        expect(await db.all('SELECT id FROM submissions')).toEqual([{ id: `${f.gameId}-carla_2` }]);
        expect(await claims(userId)).toEqual([]);
    });

    it('with no linked name, a new nickname does not change the name scores are saved under (E29)', async () => {
        const f = await oneGame();
        const userId = nextUser();
        for (const displayName of ['Nick', 'Somebody Else']) {
            await submit({ game: GAME }, { userId, displayName });
            shortenCooldown(userId, 'submit-score', 30, 0);
        }
        const db = await getDatabase();
        expect(await db.all('SELECT id FROM submissions')).toEqual([{ id: `${f.gameId}-nick` }]);
        expect((await claims(userId)).map(c => c.name)).toEqual(['Nick']);
    });

    it('a name they already use on the website is the one used here, and is linked (E29)', async () => {
        const f = await oneGame();
        const userId = nextUser();
        await (await getDatabase()).run('INSERT INTO user_profiles (discord_user_id, username, display_name) VALUES (?, ?, ?)', userId, 'zed99', 'Zed');
        await submit({ game: GAME }, { userId, displayName: 'Nick' });
        expect(await (await getDatabase()).all('SELECT id FROM submissions')).toEqual([{ id: `${f.gameId}-zed` }]);
        expect(await aliases(userId)).toEqual(['Zed']);
    });

    it('a name held on a linked login counts as theirs: no new name is claimed (E29)', async () => {
        const f = await oneGame();
        const userId = nextUser();
        const db = await getDatabase();
        await db.run('INSERT INTO user_identity_links (provider_user_id, canonical_user_id) VALUES (?, ?)', 'google:77', userId);
        for (const n of ['One', 'Two']) await giveAlias('google:77', n);

        await submit({ game: GAME }, { userId, displayName: 'Four' });
        expect(await aliases(userId)).toEqual([]);
        expect(await claims(userId)).toEqual([]);
        expect(await db.all('SELECT id FROM submissions')).toEqual([{ id: `${f.gameId}-one` }]);
    });

    describe('a name on the blocked-words list is refused, as on the website (E30)', () => {
        const BAD = BLOCKED_TERMS[0]!;
        const submittedNames = async () => (await (await getDatabase()).all(
            'SELECT iscored_username AS n FROM submissions ORDER BY rowid')).map(r => r.n);

        it('nothing is saved or claimed, the reply says where to set a name, and that name then works at once', async () => {
            await oneGame();
            const userId = nextUser();
            const refused = (await submit({ game: GAME }, { userId, displayName: BAD })).reply;
            expect(refused).toContain('/account/settings');
            expect(refused).not.toContain(BAD);
            expect(await counts()).toEqual(NOTHING);
            expect(await claims(userId)).toEqual([]);

            await UserProfileService.setDisplayName(userId, 'Zed');
            vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 6_000 });
            try {
                expect((await submit({ game: GAME }, { userId, displayName: BAD })).reply).toContain('Successfully submitted');
            } finally {
                vi.useRealTimers();
            }
            expect(await submittedNames()).toEqual(['Zed']);
        });

        it('a blocked server nickname gives way to the Discord name the website uses', async () => {
            await oneGame();
            const ctx = makeSubmit({ game: GAME }, { displayName: BAD });
            ctx.interaction.user.displayName = 'Real Name';
            await submitscore.execute(ctx.interaction);
            expect(await submittedNames()).toEqual(['Real Name']);
        });

        it('a blocked linked name is not used either, unless it is already their name in this room', async () => {
            const f = await oneGame();
            const [fresh, settled] = [nextUser(), nextUser()];
            await giveAlias(fresh, BAD);
            await submit({ game: GAME }, { userId: fresh, displayName: 'Fresh' });
            expect(await submittedNames()).toEqual(['Fresh']);

            await giveAlias(settled, `${BAD}2`);
            await (await getDatabase()).run(
                `INSERT INTO room_members (user_id, room_id, source, display_name) VALUES (?, ?, 'self_join', ?)`, settled, f.roomId, `${BAD}2`);
            await submit({ game: GAME }, { userId: settled, displayName: 'Settled' });
            expect(await submittedNames()).toEqual(['Fresh', `${BAD}2`]);
        });
    });

    it('a broken claim never costs the score', async () => {
        await oneGame();
        vi.spyOn(IdentityClaimService, 'claim').mockRejectedValue(new Error('boom'));
        expect((await submit({ game: GAME }, { displayName: 'Carol' })).reply).toContain('Successfully submitted');
        expect((await counts()).submissions).toBe(1);
    });
});
