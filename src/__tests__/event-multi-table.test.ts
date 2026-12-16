import { describe, it, expect, beforeEach, vi } from 'vitest';
import crypto from 'crypto';

/**
 * A21 (owner 2026-12-15): a Live Event round may hold several tables, all
 * open for the round's one window, and an event can be ranked by the Rankings
 * page's methods. GamerDad89's "Dunesday" is the shape: one two-week round,
 * two tables, the best total wins.
 *
 * Pinned here: the save rules (one window per round, no table twice in a
 * round, a started round frozen), the standings for every method with ties
 * shared like Rankings, the host's "best single finish" tie-breaker, and one
 * Discord post per round however many tables it has.
 */

const sent: Array<{ embed: any }> = [];

vi.mock('../utils/discord.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../utils/discord.js')>();
    return {
        ...actual,
        resolveAnnouncementChannelId: async () => 'announce-channel',
        sendChannelEmbed: async (_channelId: string, embed: any) => {
            sent.push({ embed: embed.data ?? embed });
        },
    };
});

const { setupTestDb, createTestRoom } = await import('./helpers.js');
const { getDatabase } = await import('../database/database.js');
const { EventService, EventConfigError } = await import('../services/EventService.js');
const { EventResultService } = await import('../services/EventResultService.js');
const { EventScheduler } = await import('../engine/EventScheduler.js');
const { checkEventSubmission } = await import('../services/EventSubmissionGate.js');

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const base = Date.parse('2026-12-18T05:00:00.000Z');

function table(roundNo: number, gameName: string, startMs: number, lengthMin: number) {
    return {
        roundNo,
        gameName,
        scheduledStartAt: new Date(startMs).toISOString(),
        scheduledEndAt: new Date(startMs + lengthMin * MINUTE).toISOString(),
    };
}

async function makeRoom() {
    const roomId = await createTestRoom(`a21-${crypto.randomUUID().slice(0, 8)}`);
    const db = await getDatabase();
    // iScored OFF: the repo's .env holds production creds (see event-format.test.ts).
    await db.run(
        `INSERT OR REPLACE INTO game_room_settings (game_room_id, key, value) VALUES (?, 'ISCORED_ENABLED', 'false')`,
        roomId,
    );
    return roomId;
}

async function makeEvent(roomId: string, name = 'Dunesday') {
    const db = await getDatabase();
    const id = crypto.randomUUID();
    await db.run(
        `INSERT INTO tournaments (id, name, type, mode, cadence, is_active, game_room_id, format)
         VALUES (?, ?, 'DG', 'pinball', '{"timezone":"America/New_York"}', 1, ?, 'event')`,
        id, name, roomId,
    );
    return id;
}

async function score(roomId: string, tournamentId: string, gameId: string, gameName: string,
    user: string, value: number, at: number) {
    const db = await getDatabase();
    await db.run(
        `INSERT INTO score_history (
            game_name, game_room_id, game_id, iscored_username, discord_user_id, score, source,
            submitted_from_room_id, submitted_during_tournament_id, submitted_by_user_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'community', ?, ?, ?, ?)`,
        gameName, roomId, gameId, user, `u-${user.toLowerCase()}`, value, roomId, tournamentId,
        `u-${user.toLowerCase()}`, new Date(at).toISOString().replace('T', ' ').slice(0, 19),
    );
}

async function refusal(p: Promise<unknown>): Promise<string> {
    try { await p; } catch (err) {
        if (err instanceof EventConfigError) return err.code;
        throw err;
    }
    return 'saved';
}

describe('A21 - saving a round with several tables', () => {
    let roomId: string;
    let tid: string;

    beforeEach(async () => {
        sent.length = 0;
        await setupTestDb();
        roomId = await makeRoom();
        tid = await makeEvent(roomId);
    });

    it('makes one SCHEDULED row per table, sharing the round window', async () => {
        const rows = await EventService.createOrUpdateEvent(tid, {
            rounds: [table(1, 'Dune', base, 14 * 24 * 60), table(1, 'Avengers, The', base, 14 * 24 * 60)],
            checkinRequired: false,
            aggregateMethod: 'sum',
        });
        expect(rows.map(r => [r.round_no, r.name, r.status])).toEqual([[1, 'Dune', 'SCHEDULED'], [1, 'Avengers, The', 'SCHEDULED']]);
        expect(new Set(rows.map(r => r.scheduled_end_at)).size).toBe(1);
        expect(EventService.roundCount(rows)).toBe(1);

        const event = (await EventService.getEvent(tid))!;
        expect(event.start_date).toBe(new Date(base).toISOString());
        expect(event.end_date).toBe(new Date(base + 14 * DAY).toISOString());
        expect(event.aggregate_method).toBe('sum');
    });

    it('refuses tables of one round with different windows, a table twice in a round, and too many tables', async () => {
        expect(await refusal(EventService.createOrUpdateEvent(tid, {
            rounds: [table(1, 'Dune', base, 60), table(1, 'Avengers, The', base, 90)],
        }))).toBe('ROUND_WINDOW_MISMATCH');
        expect(await refusal(EventService.createOrUpdateEvent(tid, {
            rounds: [table(1, 'Dune', base, 60), table(1, 'dune', base, 60)],
        }))).toBe('DUPLICATE_TABLE');
        expect(await refusal(EventService.createOrUpdateEvent(tid, {
            rounds: Array.from({ length: 21 }, (_, i) => table(1, `Table ${i}`, base, 60)),
        }))).toBe('TOO_MANY_TABLES');
        // Rounds still may not overlap one another.
        expect(await refusal(EventService.createOrUpdateEvent(tid, {
            rounds: [table(1, 'Dune', base, 60), table(1, 'Avengers, The', base, 60), table(2, 'Dune', base + 30 * MINUTE, 60)],
        }))).toBe('ROUNDS_OVERLAP');
        // The same table in two different rounds is fine (as it always was).
        expect(await refusal(EventService.createOrUpdateEvent(tid, {
            rounds: [table(1, 'Dune', base, 60), table(1, 'Avengers, The', base, 60), table(2, 'Dune', base + 60 * MINUTE, 60)],
        }))).toBe('saved');
    });

    it('keeps a table\'s row through edits of an upcoming round: same name, rename, add, remove', async () => {
        const first = await EventService.createOrUpdateEvent(tid, {
            rounds: [table(1, 'Dune', base, 60), table(1, 'Avengers, The', base, 60)],
        });
        const duneId = first.find(r => r.name === 'Dune')!.id;
        const avengersId = first.find(r => r.name === 'Avengers, The')!.id;

        // Dune stays, Avengers is renamed (takes over its row), a third is added.
        const second = await EventService.createOrUpdateEvent(tid, {
            rounds: [table(1, 'Godzilla', base, 90), table(1, 'Dune', base, 90), table(1, 'Elvira', base, 90)],
        });
        expect(second).toHaveLength(3);
        expect(second.find(r => r.name === 'Dune')!.id).toBe(duneId);
        const renamed = second.find(r => r.id === avengersId)!;
        expect(['Godzilla', 'Elvira']).toContain(renamed.name);
        expect(second.every(r => r.scheduled_end_at === new Date(base + 90 * MINUTE).toISOString())).toBe(true);

        // Dropping a table deletes its row.
        const third = await EventService.createOrUpdateEvent(tid, { rounds: [table(1, 'Dune', base, 90)] });
        expect(third.map(r => r.id)).toEqual([duneId]);
    });

    it('freezes a started round: its tables and window come back as stored or the save is refused', async () => {
        await EventService.createOrUpdateEvent(tid, {
            rounds: [table(1, 'Dune', base, 60), table(1, 'Avengers, The', base, 60), table(2, 'Elvira', base + 60 * MINUTE, 60)],
        });
        const db = await getDatabase();
        await db.run(`UPDATE games SET status = 'ACTIVE' WHERE tournament_id = ? AND round_no = 1`, tid);

        expect(await refusal(EventService.createOrUpdateEvent(tid, {
            rounds: [table(1, 'Dune', base, 60), table(2, 'Elvira', base + 60 * MINUTE, 60)],
        }))).toBe('ROUND_LOCKED');
        expect(await refusal(EventService.createOrUpdateEvent(tid, {
            rounds: [table(1, 'Dune', base, 60), table(1, 'Avengers, The', base, 60), table(1, 'Godzilla', base, 60),
                table(2, 'Elvira', base + 60 * MINUTE, 60)],
        }))).toBe('ROUND_LOCKED');
        // Same tables in another order, and a change to the round still to come: fine.
        expect(await refusal(EventService.createOrUpdateEvent(tid, {
            rounds: [table(1, 'Avengers, The', base, 60), table(1, 'Dune', base, 60), table(2, 'Godzilla', base + 60 * MINUTE, 60)],
        }))).toBe('saved');
    });

    it('opens every table of a live round to the submission gate, each stamped with its own row', async () => {
        const rows = await EventService.createOrUpdateEvent(tid, {
            rounds: [table(1, 'Dune', base, 60), table(1, 'Avengers, The', base, 60)],
            checkinRequired: false,
        });
        const db = await getDatabase();
        await db.run(`UPDATE games SET status = 'ACTIVE' WHERE tournament_id = ?`, tid);
        for (const row of rows) {
            const result = await checkEventSubmission({ roomId, gameName: row.name, userId: 'u1', now: new Date(base + 10 * MINUTE) });
            expect(result.ok).toBe(true);
            expect(result.event?.gameId).toBe(row.id);
        }
    });
});

describe('A21 - standings over tables', () => {
    let roomId: string;
    let tid: string;
    let dune: string;
    let avengers: string;
    let elvira: string;
    const at = base + 5 * MINUTE;

    beforeEach(async () => {
        await setupTestDb();
        roomId = await makeRoom();
        tid = await makeEvent(roomId);
        const rows = await EventService.createOrUpdateEvent(tid, {
            rounds: [table(1, 'Dune', base, 60), table(1, 'Avengers, The', base, 60), table(2, 'Elvira', base + 60 * MINUTE, 60)],
            checkinRequired: false,
        });
        dune = rows.find(r => r.name === 'Dune')!.id;
        avengers = rows.find(r => r.name === 'Avengers, The')!.id;
        elvira = rows.find(r => r.name === 'Elvira')!.id;
    });

    const setOptions = async (sql: string) => {
        const db = await getDatabase();
        await db.run(`UPDATE tournaments SET ${sql} WHERE id = ?`, tid);
    };
    const standings = async () => (await EventResultService.computeStandings(tid))!;
    const table2 = (s: Awaited<ReturnType<typeof standings>>) =>
        s.standings.map(r => [r.iscored_username, r.rank, r.total]);

    it('gives each table its own column, in round then table order', async () => {
        const s = await standings();
        expect(s.columns.map(c => [c.roundNo, c.gameName])).toEqual([[1, 'Dune'], [1, 'Avengers, The'], [2, 'Elvira']]);
        expect(s.roundNumbers).toEqual([1, 1, 2]);
    });

    it('Dunesday: the best total of table scores wins, and an equal total shares the place', async () => {
        await setOptions(`aggregate_method = 'sum'`);
        await score(roomId, tid, dune, 'Dune', 'Ann', 100, at);
        await score(roomId, tid, avengers, 'Avengers, The', 'Ann', 200, at);
        await score(roomId, tid, dune, 'Dune', 'Bob', 300, at + MINUTE);
        await score(roomId, tid, dune, 'Dune', 'Cat', 250, at);
        await score(roomId, tid, avengers, 'Avengers, The', 'Cat', 50, at);
        await score(roomId, tid, dune, 'Dune', 'Zed', 300, at + 2 * MINUTE);

        const s = await standings();
        // Ann 300 (best single 200), Bob 300 (300), Cat 300 (250), Zed 300 (300):
        // raw methods break a tied total by the best single score, then share.
        expect(table2(s)).toEqual([['Bob', 1, 300], ['Zed', 1, 300], ['Cat', 3, 300], ['Ann', 4, 300]]);
        const bob = s.standings[0]!;
        expect(bob.roundScores).toEqual([300, null, null]);
        expect(bob.columnPlaces).toEqual([1, null, null]);
    });

    it('never breaks a tie by name', async () => {
        await setOptions(`aggregate_method = 'sum'`);
        await score(roomId, tid, dune, 'Dune', 'Zed', 500, at);
        await score(roomId, tid, dune, 'Dune', 'Ann', 500, at + MINUTE);
        const s = await standings();
        expect(s.standings.map(r => r.rank)).toEqual([1, 1]);
        // Listed by who got there first; the place is shared.
        expect(s.standings.map(r => r.iscored_username)).toEqual(['Zed', 'Ann']);
    });

    it('Max 10 ranks each table and adds the points, ties sharing the place on a table', async () => {
        await setOptions(`aggregate_method = 'max_10'`);
        // Dune: Ann 900, Bob 900, Cat 100 -> places 1, 1, 3.
        await score(roomId, tid, dune, 'Dune', 'Ann', 900, at);
        await score(roomId, tid, dune, 'Dune', 'Bob', 900, at);
        await score(roomId, tid, dune, 'Dune', 'Cat', 100, at);
        // Avengers: Cat 1 000 000 (scores are never compared across tables), Ann 10.
        await score(roomId, tid, avengers, 'Avengers, The', 'Cat', 1_000_000, at);
        await score(roomId, tid, avengers, 'Avengers, The', 'Ann', 10, at);

        const s = await standings();
        // Ann 100 + 80 = 180; Cat 65 + 100 = 165; Bob 100.
        expect(table2(s)).toEqual([['Ann', 1, 180], ['Cat', 2, 165], ['Bob', 3, 100]]);
        const ann = s.standings[0]!;
        expect(ann.columnPlaces).toEqual([1, 2, null]);
        expect(ann.columnPoints).toEqual([100, 80, null]);
        expect(ann.counted).toEqual([true, true, false]);
    });

    it('counts only the best N tables when the host sets it', async () => {
        await setOptions(`aggregate_method = 'max_10', event_best_n = 1`);
        await score(roomId, tid, dune, 'Dune', 'Ann', 900, at);
        await score(roomId, tid, avengers, 'Avengers, The', 'Ann', 10, at);
        await score(roomId, tid, avengers, 'Avengers, The', 'Bob', 20, at);
        const s = await standings();
        expect(table2(s)).toEqual([['Ann', 1, 100], ['Bob', 1, 100]]);
        expect(s.standings[0]!.counted).toEqual([true, false, false]);
        expect(s.bestN).toBe(1);
    });

    it('Countdown starts from the host\'s top value; PAPA pays 100, 90, 85', async () => {
        await score(roomId, tid, dune, 'Dune', 'Ann', 3, at);
        await score(roomId, tid, dune, 'Dune', 'Bob', 2, at);
        await score(roomId, tid, dune, 'Dune', 'Cat', 1, at);

        await setOptions(`aggregate_method = 'best_game_linear', event_points_top = 20`);
        expect(table2(await standings())).toEqual([['Ann', 1, 20], ['Bob', 2, 19], ['Cat', 3, 18]]);

        await setOptions(`aggregate_method = 'best_game_papa'`);
        expect(table2(await standings())).toEqual([['Ann', 1, 100], ['Bob', 2, 90], ['Cat', 3, 85]]);
    });

    it('Average Rank: lower is better, and a player short of the minimum tables is listed apart', async () => {
        await setOptions(`aggregate_method = 'average_rank', event_min_tables = 2`);
        await score(roomId, tid, dune, 'Dune', 'Ann', 900, at);
        await score(roomId, tid, dune, 'Dune', 'Bob', 800, at);
        await score(roomId, tid, avengers, 'Avengers, The', 'Bob', 900, at);
        await score(roomId, tid, avengers, 'Avengers, The', 'Ann', 800, at);
        await score(roomId, tid, elvira, 'Elvira', 'Ann', 5, at + 60 * MINUTE);
        await score(roomId, tid, dune, 'Dune', 'Cat', 1, at);

        const s = await standings();
        // Ann places 1, 2, 1 -> 1.33; Bob 2, 1 -> 1.5; Cat played one table.
        expect(table2(s)).toEqual([['Ann', 1, 1.33], ['Bob', 2, 1.5]]);
        expect(s.incomplete.map(r => r.iscored_username)).toEqual(['Cat']);
    });

    it('the "best single finish" tie-breaker separates a tied total by the better place', async () => {
        // Countdown from 10 pays 11 - place, so places (1, 4) and (2, 3) tie exactly.
        await setOptions(`aggregate_method = 'best_game_linear', event_points_top = 10`);
        for (const [user, d, a] of [['Ann', 900, 600], ['Bob', 800, 700], ['Cat', 700, 800], ['Dee', 600, 900]] as const) {
            await score(roomId, tid, dune, 'Dune', user, d, at);
            await score(roomId, tid, avengers, 'Avengers, The', user, a, at);
        }
        // Everyone: places sum to 5 -> 10 + 7 = 9 + 8 = 17 points.
        let s = await standings();
        expect(s.standings.map(r => r.rank)).toEqual([1, 1, 1, 1]);

        await setOptions(`event_tie_break = 'best_finish'`);
        s = await standings();
        // Ann and Dee each won a table (best place 1), Bob and Cat best 2nd.
        expect(table2(s).map(([name, rank]) => [name, rank]).sort()).toEqual([['Ann', 1], ['Bob', 3], ['Cat', 3], ['Dee', 1]]);
        expect(s.tieBreak).toBe('best_finish');
    });

    it('places only checked-in players when check-in is required', async () => {
        await setOptions(`aggregate_method = 'max_10', checkin_required = 1`);
        await EventService.checkIn(tid, 'u-ann');
        await score(roomId, tid, dune, 'Dune', 'Ghost', 999, at);
        await score(roomId, tid, dune, 'Dune', 'Ann', 100, at);
        const s = await standings();
        expect(table2(s)).toEqual([['Ann', 1, 100]]);
        expect(s.standings[0]!.columnPlaces![0]).toBe(1);
    });

    it('freezes the columns and the ranking options with the result', async () => {
        await setOptions(`aggregate_method = 'max_10', event_best_n = 2, event_tie_break = 'best_finish'`);
        const frozen = EventResultService.freeze(await standings(), new Date().toISOString());
        expect(frozen.columns!.map(c => c.gameName)).toEqual(['Dune', 'Avengers, The', 'Elvira']);
        expect(frozen.bestN).toBe(2);
        expect(frozen.tieBreak).toBe('best_finish');
    });

    it('reads an event saved before A21 exactly as before (NULL options)', async () => {
        const s = await standings();
        expect(s.aggregateMethod).toBe('best');
        expect([s.bestN, s.minTables, s.pointsTop, s.tieBreak]).toEqual([null, null, null, 'none']);
    });
});

describe('A21 - one Discord post per round', () => {
    it('announces a two-table round once when it opens and once when it closes', async () => {
        sent.length = 0;
        await setupTestDb();
        const roomId = await makeRoom();
        const tid = await makeEvent(roomId);
        const rows = await EventService.createOrUpdateEvent(tid, {
            rounds: [table(1, 'Dune', base, 60), table(1, 'Avengers, The', base, 60)],
            checkinRequired: false,
            aggregateMethod: 'sum',
        });
        const scheduler = EventScheduler.getInstance();

        await scheduler.tick(new Date(base + MINUTE));
        const live = sent.filter(s => /is LIVE/.test(s.embed.title ?? ''));
        expect(live).toHaveLength(1);
        expect(live[0]!.embed.title).toBe('Round 1 is LIVE: 2 tables');
        expect(live[0]!.embed.description).toContain('Dune');
        expect(live[0]!.embed.description).toContain('Avengers, The');

        await score(roomId, tid, rows[0]!.id, 'Dune', 'Ann', 1234, base + 5 * MINUTE);
        await scheduler.tick(new Date(base + 62 * MINUTE));
        const results = sent.filter(s => /results/.test(s.embed.title ?? ''));
        expect(results).toHaveLength(1);
        expect(results[0]!.embed.title).toBe('Round 1 results');
        expect(results[0]!.embed.description).toContain('Ann');
        expect(results[0]!.embed.description).toContain('_No scores were posted._');

        const final = sent.find(s => /final standings/.test(s.embed.title ?? ''));
        expect(final?.embed.description).toContain('1,234');
        expect(final?.embed.footer?.text).toMatch(/^Ranked by Sum of table scores/);
    });
});
