import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * Season poll clock (docs/season-format-plan.md §5.2).
 *
 *   - Times derive from the NEXT rotation (cadence) minus the season offsets,
 *     and persist so the admin page shows real times.
 *   - Explicit times must close before the rotation they feed, ≥ 1 h long.
 *   - A paused season is skipped entirely; polls stop at the bound.
 *   - No tables prepared: the room admins are DMed once a day before the open
 *     and once if it passes (A49); no placeholder draft, nothing in the channel.
 *   - A Discord post that keeps failing leaves the poll a draft, then cancels.
 */

const { post, get, patch } = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), patch: vi.fn() }));

vi.mock('discord.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('discord.js')>();
    class REST {
        constructor(_opts?: unknown) {}
        setToken() { return this; }
        post = post;
        get = get;
        patch = patch;
    }
    return { ...actual, REST };
});

process.env.DISCORD_BOT_TOKEN = 'test-token';

const { setupTestDb } = await import('./helpers.js');
const { getDatabase } = await import('../database/database.js');
const { SeasonPollService } = await import('../services/SeasonPollService.js');
const { SeasonScheduler } = await import('../engine/SeasonScheduler.js');
const { createSeason, addCatalogueGame, refreshSeason, SEASON_CHANNEL } = await import('./seasonHelpers.js');
const { _resetChannelTypeCacheForTests } = await import('../utils/discord.js');
const { Routes } = await import('discord.js');
const { GameRoomSettingsService } = await import('../services/GameRoomSettingsService.js');

// Friday 00:00 America/New_York (EDT) = 04:00Z.
const WED_NOON = new Date('2026-10-14T12:00:00.000Z');
const NEXT_ROTATION = '2026-10-16T04:00:00.000Z';
const DERIVED_OPEN = '2026-10-12T04:00:00.000Z';   // rotation − 96 h (Monday)
const DERIVED_CLOSE = '2026-10-16T01:00:00.000Z';  // rotation − 3 h (Thursday 9 PM ET)

let messageCounter = 0;

beforeEach(async () => {
    await setupTestDb();
    SeasonPollService._resetMemoryForTests();
    messageCounter = 0;
    post.mockReset().mockImplementation(async (_route: string, opts?: { body?: any }) => {
        if (opts?.body?.poll) {
            return { id: `msg-${++messageCounter}`, poll: { answers: opts.body.poll.answers.map((_: unknown, i: number) => ({ answer_id: i + 1 })) } };
        }
        return {};
    });
    get.mockReset().mockResolvedValue({ users: [] });
    patch.mockReset().mockResolvedValue({});
});

async function seasonWithDraft(opts: Parameters<typeof createSeason>[0] = {}) {
    const ctx = await createSeason(opts);
    await addCatalogueGame('Attack from Mars');
    await addCatalogueGame('Medieval Madness');
    const draft = await SeasonPollService.createDraft(ctx.season, {
        candidates: [{ game_name: 'Attack from Mars' }, { game_name: 'Medieval Madness' }],
    });
    return { ...ctx, pollId: draft.id };
}

const pollPosts = () => post.mock.calls.filter(c => c[1]?.body?.poll);
const textPosts = () => post.mock.calls.map(c => c[1]?.body?.content).filter((t): t is string => typeof t === 'string' && !t.startsWith('**'));

describe('deriveTimes', () => {
    it('derives from the next rotation minus the offsets', async () => {
        const { season } = await createSeason();
        expect(SeasonPollService.deriveTimes(season, WED_NOON)).toEqual({
            opensAt: DERIVED_OPEN, closesAt: DERIVED_CLOSE, rotationAt: NEXT_ROTATION,
        });
    });

    it('moves to the following rotation when less than an hour of poll would remain', async () => {
        const { season } = await createSeason();
        const t = SeasonPollService.deriveTimes(season, new Date('2026-10-16T00:30:00.000Z'));
        expect(t).toEqual({
            opensAt: '2026-10-19T04:00:00.000Z',
            closesAt: '2026-10-23T01:00:00.000Z',
            rotationAt: '2026-10-23T04:00:00.000Z',
        });
    });
});

describe('explicit times validation', () => {
    it('refuses a close at/after the rotation, naming it', async () => {
        const { season } = await createSeason();
        await expect(SeasonPollService.validateTimes(season, '2026-10-14T00:00:00Z', '2026-10-16T05:00:00Z', WED_NOON))
            .rejects.toMatchObject({ code: 'POLL_CLOSE_AFTER_ROTATION', message: expect.stringContaining(NEXT_ROTATION) });
    });

    it('refuses a poll shorter than an hour and a reversed window', async () => {
        const { season } = await createSeason();
        await expect(SeasonPollService.validateTimes(season, '2026-10-15T00:00:00Z', '2026-10-15T00:30:00Z', WED_NOON))
            .rejects.toMatchObject({ code: 'POLL_TOO_SHORT' });
        await expect(SeasonPollService.validateTimes(season, '2026-10-15T02:00:00Z', '2026-10-15T00:30:00Z', WED_NOON))
            .rejects.toMatchObject({ code: 'POLL_TIMES_ORDER' });
    });

    it('accepts a valid pair and requires both or neither', async () => {
        const { season } = await createSeason();
        await expect(SeasonPollService.validateTimes(season, '2026-10-14T13:00:00Z', '2026-10-15T20:00:00Z', WED_NOON)).resolves.toBeUndefined();
        await expect(SeasonPollService.createDraft(season, { opens_at: '2026-10-14T13:00:00Z' }, WED_NOON))
            .rejects.toMatchObject({ code: 'POLL_TIMES_PAIR' });
    });

    it('an open poll can only close earlier', async () => {
        const { season, pollId } = await seasonWithDraft();
        await SeasonScheduler.getInstance().tick(WED_NOON);
        await expect(SeasonPollService.updatePoll(season, pollId, { closes_at: '2026-10-16T02:00:00Z' }, WED_NOON))
            .rejects.toMatchObject({ code: 'POLL_CLOSE_LATER' });
        await expect(SeasonPollService.updatePoll(season, pollId, { candidates: [] }, WED_NOON))
            .rejects.toMatchObject({ code: 'POLL_LOCKED' });
        const moved = await SeasonPollService.updatePoll(season, pollId, { closes_at: '2026-10-15T20:00:00Z' }, WED_NOON);
        expect(moved.closes_at).toBe('2026-10-15T20:00:00.000Z');
    });
});

describe('SeasonScheduler.tick', () => {
    it('persists derived times and posts the poll once it is due', async () => {
        const { pollId } = await seasonWithDraft();
        await SeasonScheduler.getInstance().tick(WED_NOON);

        const poll = (await SeasonPollService.getPoll(pollId))!;
        expect(poll).toMatchObject({
            status: 'open', opens_at: DERIVED_OPEN, closes_at: DERIVED_CLOSE,
            discord_channel_id: SEASON_CHANNEL, discord_message_id: 'msg-1',
        });
        expect(pollPosts()).toHaveLength(1);
        const body = pollPosts()[0]![1].body;
        expect(body.poll.duration).toBe(37); // ceil(Thu 01:00Z − Wed 12:00Z)
        expect(body.poll.answers.map((a: any) => a.poll_media.text)).toEqual(['Attack from Mars', 'Medieval Madness']);
        expect(body.content).toContain('\n🗳️ **Arcaid Lobby + Discord combined tally: no votes yet**');

        const db = await getDatabase();
        const answers = await db.all('SELECT position, discord_answer_id FROM season_poll_candidates WHERE poll_id = ? ORDER BY position', pollId);
        expect(answers).toEqual([{ position: 1, discord_answer_id: 1 }, { position: 2, discord_answer_id: 2 }]);

        // Re-tick: nothing new is posted.
        await SeasonScheduler.getInstance().tick(new Date(WED_NOON.getTime() + 60_000));
        expect(pollPosts()).toHaveLength(1);
    });

    it('options show the catalogue maker and year; the queued table keeps its catalogue name (A50)', async () => {
        const { season, roomId } = await createSeason({ tieRule: 'random' });
        const db = await getDatabase();
        const stern = await addCatalogueGame('NASCAR');
        await db.run(`UPDATE global_games SET manufacturer = 'Stern', year = 2005 WHERE id = ?`, stern);
        const jp = await addCatalogueGame('JP\'s Nascar Race');
        await db.run(`UPDATE global_games SET manufacturer = 'Original', year = 2015 WHERE id = ?`, jp);
        await addCatalogueGame('Viper Night Drivin\''); // no maker/year: bare name
        const draft = await SeasonPollService.createDraft(season, {
            candidates: [{ game_name: 'NASCAR' }, { game_name: 'JP\'s Nascar Race' }, { game_name: 'Viper Night Drivin\'' }],
        });

        await SeasonScheduler.getInstance().tick(WED_NOON);
        const body = pollPosts()[0]![1].body;
        expect(body.poll.answers.map((a: any) => a.poll_media.text))
            .toEqual(['NASCAR (Stern 2005)', 'JP\'s Nascar Race (Original 2015)', 'Viper Night Drivin\'']);

        await SeasonPollService.vote(roomId, draft.id, '100000000000000001', 1);
        await SeasonScheduler.getInstance().tick(new Date(WED_NOON.getTime() + 60_000));
        const edited = patch.mock.calls.map(c => c[1]?.body?.content).filter((t): t is string => typeof t === 'string');
        expect(edited.at(-1)).toContain('combined tally: NASCAR (Stern 2005) 1 — 1 vote');

        const summary = await SeasonPollService.publicSummary(season, null, WED_NOON);
        expect(summary.open_poll.candidates.map((c: any) => [c.game_name, c.label])).toEqual([
            ['NASCAR', 'NASCAR (Stern 2005)'],
            ['JP\'s Nascar Race', 'JP\'s Nascar Race (Original 2015)'],
            ['Viper Night Drivin\'', 'Viper Night Drivin\''],
        ]);

        await SeasonPollService.closeNow(season, draft.id, new Date(WED_NOON.getTime() + 120_000));
        const resolved = (await SeasonPollService.getPoll(draft.id))!;
        expect(resolved.result_game_name).toBe('NASCAR');
        expect((await db.get<{ name: string }>('SELECT name FROM games WHERE id = ?', resolved.result_queued_game_id))!.name).toBe('NASCAR');
    });

    it('does not post before the derived open time', async () => {
        const { pollId } = await seasonWithDraft();
        await SeasonScheduler.getInstance().tick(new Date('2026-10-10T12:00:00.000Z'));
        const poll = (await SeasonPollService.getPoll(pollId))!;
        expect(poll.status).toBe('draft');
        expect(poll.opens_at).toBe(DERIVED_OPEN);
        expect(pollPosts()).toHaveLength(0);
    });

    it('edits the tally line only when the merged tally changes', async () => {
        const { pollId, roomId } = await seasonWithDraft();
        await SeasonScheduler.getInstance().tick(WED_NOON);
        await SeasonPollService.vote(roomId, pollId, '100000000000000001', 2);
        await SeasonScheduler.getInstance().tick(new Date(WED_NOON.getTime() + 60_000));
        expect(patch).toHaveBeenCalledTimes(1);
        expect(patch.mock.calls[0]![1].body.content).toContain('**Arcaid Lobby + Discord combined tally: Medieval Madness 1 — 1 vote**');
        await SeasonScheduler.getInstance().tick(new Date(WED_NOON.getTime() + 120_000));
        expect(patch).toHaveBeenCalledTimes(1);
    });

    it('closes and resolves at closes_at, then holds the next poll until that table goes live', async () => {
        const { pollId, roomId, tournamentId, season } = await seasonWithDraft();
        await SeasonScheduler.getInstance().tick(WED_NOON);
        await SeasonPollService.vote(roomId, pollId, '100000000000000001', 1);
        const next = await SeasonPollService.createDraft(season, { candidates: [{ game_name: 'Medieval Madness' }] });

        await SeasonScheduler.getInstance().tick(new Date('2026-10-16T01:00:30.000Z'));
        expect((await SeasonPollService.getPoll(pollId))!.status).toBe('resolved');
        // Next draft is not derived/posted while week N's table is still QUEUED.
        expect((await SeasonPollService.getPoll(next.id))!.opens_at).toBeNull();

        const db = await getDatabase();
        await db.run(`UPDATE games SET status = 'ACTIVE' WHERE tournament_id = ? AND status = 'QUEUED'`, tournamentId);
        await SeasonScheduler.getInstance().tick(new Date('2026-10-16T04:01:00.000Z'));
        const derived = (await SeasonPollService.getPoll(next.id))!;
        expect(derived.opens_at).toBe('2026-10-19T04:00:00.000Z');
        expect(derived.closes_at).toBe('2026-10-23T01:00:00.000Z');
        expect(derived.status).toBe('draft');
    });

    it('skips a paused season entirely', async () => {
        const { pollId, season } = await seasonWithDraft();
        await SeasonPollService.setPaused(season, true, WED_NOON);
        await SeasonScheduler.getInstance().tick(WED_NOON);
        const poll = (await SeasonPollService.getPoll(pollId))!;
        expect(poll.status).toBe('draft');
        expect(poll.opens_at).toBeNull();
        expect(post).not.toHaveBeenCalled();

        await SeasonPollService.setPaused(await refreshSeason(season.id), false, WED_NOON);
        await SeasonScheduler.getInstance().tick(WED_NOON);
        expect((await SeasonPollService.getPoll(pollId))!.status).toBe('open');
    });

    it('resume clears stale unposted times so they re-derive', async () => {
        const { pollId, season } = await seasonWithDraft();
        const db = await getDatabase();
        await db.run('UPDATE season_polls SET opens_at = ?, closes_at = ? WHERE id = ?', '2026-10-05T04:00:00Z', '2026-10-09T01:00:00Z', pollId);
        await SeasonPollService.setPaused(season, true, WED_NOON);
        await SeasonPollService.setPaused(await refreshSeason(season.id), false, WED_NOON);
        const poll = (await SeasonPollService.getPoll(pollId))!;
        expect(poll.opens_at).toBeNull();
        expect(poll.closes_at).toBeNull();
    });

    it('stops posting at the bound', async () => {
        const { pollId, season, tournamentId } = await seasonWithDraft({ tableCount: 1 });
        const db = await getDatabase();
        await db.run(
            `INSERT INTO season_polls (id, tournament_id, slot_no, status, result_game_name) VALUES ('done-1', ?, 99, 'resolved', 'Old Table')`,
            tournamentId,
        );
        await SeasonScheduler.getInstance().tick(WED_NOON);
        expect((await SeasonPollService.getPoll(pollId))!.status).toBe('draft');
        expect(post).not.toHaveBeenCalled();
        const list = await SeasonPollService.adminList(season);
        expect(list.bound_reached).toBe(true);
        expect(list.polls.find(p => p.id === pollId)!.beyond_bound).toBe(true);
    });

    it('a poll-only rotation (no Season) derives and posts its draft, with no bound (ADR 0026)', async () => {
        const { pollId, season, tournamentId } = await seasonWithDraft({ tableCount: null, pollPicks: true });
        expect(season.season_table_count).toBeNull();
        // Resolved polls far past any table count would stop a Season — not this.
        const db = await getDatabase();
        for (let i = 0; i < 3; i++) {
            await db.run(
                `INSERT INTO season_polls (id, tournament_id, slot_no, status, result_game_name) VALUES (?, ?, ?, 'resolved', 'Old')`,
                `old-${i}`, tournamentId, 90 + i,
            );
        }
        await SeasonScheduler.getInstance().tick(WED_NOON);
        expect((await SeasonPollService.getPoll(pollId))!).toMatchObject({ status: 'open', opens_at: DERIVED_OPEN, closes_at: DERIVED_CLOSE });
        expect(pollPosts()).toHaveLength(1);
        const list = await SeasonPollService.adminList(season);
        expect(list).toMatchObject({ poll_picks: true, table_count: null, tables_done: null, bound_reached: false });
        const summary = await SeasonPollService.listSummary(await refreshSeason(tournamentId));
        expect(summary).toMatchObject({ poll_picks: true, table_count: null, tables_done: null, open_poll_id: pollId });
    });

    it('a Season without Pick by poll gets no poll, no reminder, and refuses drafts (ADR 0026)', async () => {
        const { season, tournamentId } = await createSeason({ pollPicks: false });
        await addCatalogueGame('Attack from Mars');
        await expect(SeasonPollService.createDraft(season, { candidates: [{ game_name: 'Attack from Mars' }] }))
            .rejects.toMatchObject({ code: 'POLL_PICKS_OFF' });
        await SeasonScheduler.getInstance().tick(new Date('2026-10-11T05:00:00.000Z'));
        await SeasonScheduler.getInstance().tick(WED_NOON);
        const db = await getDatabase();
        expect(await db.all('SELECT id FROM season_polls WHERE tournament_id = ?', tournamentId)).toHaveLength(0);
        expect(post).not.toHaveBeenCalled();
    });

    it('an "admin decides" tie holds the next poll until the rotation it fed has passed', async () => {
        const { pollId, roomId, season } = await seasonWithDraft({ tieRule: 'admin' });
        await SeasonScheduler.getInstance().tick(WED_NOON);
        await SeasonPollService.vote(roomId, pollId, '100000000000000001', 1);
        await SeasonPollService.vote(roomId, pollId, '100000000000000002', 2);
        const next = await SeasonPollService.createDraft(season, { candidates: [{ game_name: 'Medieval Madness' }] });

        await SeasonScheduler.getInstance().tick(new Date('2026-10-16T01:00:30.000Z'));
        expect((await SeasonPollService.getPoll(pollId))!).toMatchObject({ status: 'resolved', tied: 1, result_game_name: null });
        expect((await SeasonPollService.getPoll(next.id))!.opens_at).toBeNull();

        // Still before the rotation — held.
        await SeasonScheduler.getInstance().tick(new Date('2026-10-16T03:59:00.000Z'));
        expect((await SeasonPollService.getPoll(next.id))!.opens_at).toBeNull();

        // The rotation passed with nothing chosen: the queue moves on.
        await SeasonScheduler.getInstance().tick(new Date('2026-10-16T04:01:00.000Z'));
        expect((await SeasonPollService.getPoll(next.id))!.opens_at).toBe('2026-10-19T04:00:00.000Z');
    });

    describe('no tables prepared (A49): DMs to the room admins, never the channel', () => {
        const ADMIN_A = '300000000000000001';
        const OWNER_B = '300000000000000002';
        const SUNDAY = new Date('2026-10-11T05:00:00.000Z'); // < 24 h before the Monday 04:00Z open

        async function withAdmins(opts: Parameters<typeof createSeason>[0] = {}) {
            const ctx = await createSeason(opts);
            const db = await getDatabase();
            await db.run(`INSERT INTO game_room_admins (game_room_id, discord_user_id, role) VALUES (?, ?, 'admin')`, ctx.roomId, ADMIN_A);
            await db.run(`INSERT INTO game_room_admins (game_room_id, discord_user_id, role) VALUES (?, ?, 'owner')`, ctx.roomId, OWNER_B);
            post.mockImplementation(async (route: string, o?: { body?: any }) => {
                if (route === Routes.userChannels()) return { id: `dm-${o?.body?.recipient_id}` };
                if (o?.body?.poll) {
                    return { id: `msg-${++messageCounter}`, poll: { answers: o.body.poll.answers.map((_: unknown, i: number) => ({ answer_id: i + 1 })) } };
                }
                return {};
            });
            return ctx;
        }

        /** Every DM body, by recipient. */
        const dms = () => post.mock.calls
            .filter(c => typeof c[0] === 'string' && c[0].startsWith('/channels/dm-'))
            .map(c => ({ to: (c[0] as string).split('/')[2]!.slice(3), text: c[1]?.body?.content as string }));
        const channelTexts = () => post.mock.calls
            .filter(c => !(typeof c[0] === 'string' && (c[0].startsWith('/channels/dm-') || c[0] === Routes.userChannels())))
            .map(c => c[1]?.body?.content).filter((t): t is string => typeof t === 'string');
        const activity = async (tournamentId: string) => (await getDatabase()).all<Array<{ event_type: string; severity: string; summary: string }>>(
            'SELECT event_type, severity, summary FROM activity_log WHERE tournament_id = ? AND event_type LIKE ? ORDER BY id', tournamentId, 'poll_%',
        );

        it('a day before the open: one DM per admin, no placeholder draft, nothing in the poll channel', async () => {
            const { tournamentId } = await withAdmins();
            const db = await getDatabase();

            await SeasonScheduler.getInstance().tick(new Date('2026-10-10T12:00:00.000Z')); // > 24 h before
            expect(dms()).toHaveLength(0);

            await SeasonScheduler.getInstance().tick(SUNDAY);
            await SeasonScheduler.getInstance().tick(new Date(SUNDAY.getTime() + 60_000));
            expect(dms().map(d => d.to).sort()).toEqual([ADMIN_A, OWNER_B]);
            expect(dms()[0]!.text).toContain('the next pick poll has no tables yet');
            expect(dms()[0]!.text).toContain(`<t:${Date.parse(DERIVED_OPEN) / 1000}:F>`);
            expect(dms()[0]!.text).not.toMatch(/week \d/);
            expect(await db.all('SELECT id FROM season_polls WHERE tournament_id = ?', tournamentId)).toHaveLength(0);
            expect(channelTexts()).toHaveLength(0);
            expect(await activity(tournamentId)).toEqual([
                expect.objectContaining({ event_type: 'poll_reminder', severity: 'info', summary: expect.stringContaining('2 of 2 room admins told') }),
            ]);
        });

        it('the open time passes with no tables: one "did not open" DM per admin, once', async () => {
            const { tournamentId } = await withAdmins();
            await SeasonScheduler.getInstance().tick(SUNDAY);
            await SeasonScheduler.getInstance().tick(WED_NOON);
            await SeasonScheduler.getInstance().tick(new Date(WED_NOON.getTime() + 60_000));

            const missed = dms().filter(d => d.text.includes('did not open'));
            expect(missed.map(d => d.to).sort()).toEqual([ADMIN_A, OWNER_B]);
            expect(missed[0]!.text).toContain(`voting still closes <t:${Date.parse(DERIVED_CLOSE) / 1000}:F>`);
            expect(missed[0]!.text).toContain(`<t:${Date.parse(NEXT_ROTATION) / 1000}:F>`);
            expect(dms()).toHaveLength(4); // the reminder + the missed alert, each to both
            expect((await activity(tournamentId)).map(r => [r.event_type, r.severity])).toEqual([
                ['poll_reminder', 'info'], ['poll_not_opened', 'problem'],
            ]);
            expect(pollPosts()).toHaveLength(0);
            expect(channelTexts()).toHaveLength(0);
        });

        it('an empty draft gets the same alerts, and posts within a minute once tables are added', async () => {
            const { season, tournamentId } = await withAdmins();
            await addCatalogueGame('Attack from Mars');
            const draft = await SeasonPollService.createDraft(season, {});

            await SeasonScheduler.getInstance().tick(WED_NOON);
            expect(dms().filter(d => d.text.includes('did not open'))).toHaveLength(2);
            expect((await SeasonPollService.getPoll(draft.id))!.status).toBe('draft');

            await SeasonPollService.updatePoll(season, draft.id, { candidates: [{ game_name: 'Attack from Mars' }] }, WED_NOON);
            await SeasonScheduler.getInstance().tick(new Date(WED_NOON.getTime() + 60_000));
            expect((await SeasonPollService.getPoll(draft.id))!).toMatchObject({ status: 'open', closes_at: DERIVED_CLOSE });
            expect(pollPosts()).toHaveLength(1);
            expect(dms()).toHaveLength(2);
            expect((await activity(tournamentId)).map(r => r.event_type)).toEqual(['poll_not_opened', 'poll_opened']);
        });

        it('a prepared draft sends no alert', async () => {
            const { season } = await withAdmins();
            await addCatalogueGame('Attack from Mars');
            await SeasonPollService.createDraft(season, { candidates: [{ game_name: 'Attack from Mars' }] });
            await SeasonScheduler.getInstance().tick(SUNDAY);
            expect(dms()).toHaveLength(0);
        });

        it('a room with Discord off sends no DM but still records a problem row', async () => {
            const { roomId, tournamentId } = await withAdmins();
            await GameRoomSettingsService.set(roomId, 'DISCORD_ENABLED', 'false');
            await SeasonScheduler.getInstance().tick(SUNDAY);
            expect(dms()).toHaveLength(0);
            expect(await activity(tournamentId)).toEqual([
                expect.objectContaining({ event_type: 'poll_reminder', severity: 'problem', summary: expect.stringContaining('0 of 0') }),
            ]);
        });
    });

    it('a failing post leaves a draft, and the third failure cancels it with an explanation', async () => {
        const { pollId } = await seasonWithDraft();
        post.mockImplementation(async (_route: string, opts?: { body?: any }) => {
            if (opts?.body?.poll) throw Object.assign(new Error('Missing Permissions'), { status: 403, code: 50013 });
            return {};
        });
        await SeasonScheduler.getInstance().tick(WED_NOON);
        let poll = (await SeasonPollService.getPoll(pollId))!;
        expect(poll).toMatchObject({ status: 'draft', posted_at: null });

        await SeasonScheduler.getInstance().tick(new Date(WED_NOON.getTime() + 60_000));
        await SeasonScheduler.getInstance().tick(new Date(WED_NOON.getTime() + 120_000));
        poll = (await SeasonPollService.getPoll(pollId))!;
        expect(poll.status).toBe('cancelled');
        expect(textPosts().some(t => t.includes('Send Polls'))).toBe(true);
    });
});

describe('forum poll channel (E8)', () => {
    const THREAD = '900000000000000777';

    beforeEach(() => {
        _resetChannelTypeCacheForTests();
        get.mockImplementation(async (route: string) => {
            if (route === Routes.channel(SEASON_CHANNEL)) return { id: SEASON_CHANNEL, type: 15 };
            return { users: [] };
        });
    });

    it('posts a text-only forum post, the poll INTO its thread, and stores the THREAD id + POLL message id (E19)', async () => {
        const { season, pollId } = await seasonWithDraft();
        post.mockImplementation(async (route: string, opts?: { body?: any }) => {
            if (route === Routes.threads(SEASON_CHANNEL)) return { id: THREAD, message: { id: THREAD } };
            if (route === Routes.channelMessages(THREAD) && opts?.body?.poll) {
                const answers = opts.body.poll.answers.map((_: unknown, i: number) => ({ answer_id: i + 1 }));
                return { id: 'poll-msg-1', poll: { answers } };
            }
            return {};
        });
        await SeasonScheduler.getInstance().tick(WED_NOON);

        const threadPosts = post.mock.calls.filter(c => c[0] === Routes.threads(SEASON_CHANNEL));
        expect(threadPosts).toHaveLength(1);
        const body = threadPosts[0]![1].body;
        expect(body.name).toBe(SeasonPollService.defaultQuestion(season.name, 1).slice(0, 100));
        // The starter carries the headline only: no poll (Discord drops it) and no tally (it would go stale).
        expect(body.message.poll).toBeUndefined();
        expect(body.message.content).toContain(`**${SeasonPollService.defaultQuestion(season.name, 1)}**`);
        expect(body.message.content).not.toContain('combined tally');
        expect(post.mock.calls.some(c => c[0] === Routes.channelMessages(SEASON_CHANNEL))).toBe(false);

        const inThread = post.mock.calls.filter(c => c[0] === Routes.channelMessages(THREAD) && c[1]?.body?.poll);
        expect(inThread).toHaveLength(1);
        expect(inThread[0]![1].body.poll.answers.map((a: any) => a.poll_media.text)).toEqual(['Attack from Mars', 'Medieval Madness']);
        expect(inThread[0]![1].body.content).toContain('combined tally');

        const poll = (await SeasonPollService.getPoll(pollId))!;
        expect(poll).toMatchObject({ status: 'open', discord_channel_id: THREAD, discord_message_id: 'poll-msg-1' });
        // Every later message about this poll goes into its thread.
        expect(await SeasonPollService.pollChannelFor(season, poll)).toBe(THREAD);
    });

    it('a forum that refuses the post names the forum permissions', async () => {
        const { pollId } = await seasonWithDraft();
        post.mockImplementation(async (route: string) => {
            if (route === Routes.threads(SEASON_CHANNEL)) throw Object.assign(new Error('Missing Permissions'), { status: 403, code: 50013 });
            return {};
        });
        await SeasonScheduler.getInstance().tick(WED_NOON);
        await SeasonScheduler.getInstance().tick(new Date(WED_NOON.getTime() + 60_000));
        await SeasonScheduler.getInstance().tick(new Date(WED_NOON.getTime() + 120_000));
        expect((await SeasonPollService.getPoll(pollId))!.status).toBe('cancelled');
        const notices = post.mock.calls
            .filter(c => c[0] === Routes.threads(SEASON_CHANNEL) && typeof c[1]?.body?.message?.content === 'string')
            .map(c => c[1].body.message.content as string);
        expect(notices.some(t => t.includes('Create Posts') && t.includes('Send Messages in Threads') && t.includes('Send Polls'))).toBe(true);
    });
});
