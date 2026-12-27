import { describe, it, expect, beforeEach } from 'vitest';
import crypto from 'crypto';
import { setupTestDb, createTestRoom } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { EventService } from '../services/EventService.js';
import { EventResultService } from '../services/EventResultService.js';
import { TournamentScoresService } from '../services/TournamentScoresService.js';
import { RunRecapService } from '../services/RunRecapService.js';
import { StatsService } from '../services/StatsService.js';
import { AtGamesIdentityService } from '../services/AtGamesIdentityService.js';
import { resolveRefs } from '../services/SeasonRecapService.js';
import { getRoomTableStandings } from '../services/RoomTableStandings.js';
import { RankingService } from '../services/RankingService.js';

/**
 * A52 (owner ruling 2026-12-14): an AtGames score whose AtGames account is not
 * linked to an Arcaid player is its OWN player, even when its AtGames name is a
 * room player's name. Identity is a link, never a name match. Accepted: a
 * player who has not linked their AtGames account shows twice until they do;
 * once linked, their AtGames scores and their other scores are one player.
 *
 * The shape: room player "Bob" (an account, with "Bob" as its alias) typed
 * 5,000 on the event round; a stranger whose AtGames name is also "Bob" scored
 * 9,000 on a cabinet. A synced iScored "Bob" score of 3,000 sits in free play.
 */

const MINUTE = 60_000;
const GAME = 'Attack from Mars';
const ROOM_BOB = '400000000000000001';
const AG_ACCOUNT = 77;
const AG_ID = `atgames:${AG_ACCOUNT}`;

let roomId: string;
let tournamentId: string;
let roundId: string;

const sqlTime = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);

async function addScore(row: {
    source: string; name: string; discordUserId: string | null; submittedBy: string | null;
    score: number; inEvent?: boolean;
}) {
    const db = await getDatabase();
    await db.run(
        `INSERT INTO score_history (
            game_name, game_room_id, game_id, iscored_username, discord_user_id, score, source,
            submitted_from_room_id, submitted_during_tournament_id, submitted_by_user_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        GAME, roomId, row.inEvent === false ? null : roundId, row.name, row.discordUserId, row.score, row.source,
        roomId, row.inEvent === false ? null : tournamentId, row.submittedBy, sqlTime(Date.now() - 30 * MINUTE),
    );
}

async function eventBoard() {
    const event = (await EventService.getEvent(tournamentId))!;
    const [round] = await EventService.getRounds(tournamentId);
    return EventResultService.getRoundBoard(event, round!);
}

async function surfaces() {
    const board = await eventBoard();
    const standings = (await EventResultService.computeStandings(tournamentId))!;
    const scoresPage = (await TournamentScoresService.getTournamentScores(roomId, tournamentId))!;
    const recap = (await RunRecapService.getRunRecap(roomId, roundId))!;
    return { board, standings, scoresPage, recap };
}

beforeEach(async () => {
    await setupTestDb();
    roomId = await createTestRoom(`a52-${crypto.randomUUID().slice(0, 8)}`, 'A52 Room');
    const db = await getDatabase();
    await db.run(
        `INSERT OR REPLACE INTO game_room_settings (game_room_id, key, value) VALUES (?, 'ISCORED_ENABLED', 'false')`,
        roomId,
    );
    await db.run('INSERT INTO user_mappings (discord_user_id, iscored_username) VALUES (?, ?)', ROOM_BOB, 'Bob');
    await db.run('INSERT INTO user_profiles (discord_user_id, display_name) VALUES (?, ?)', ROOM_BOB, 'Bobby Room');

    tournamentId = crypto.randomUUID();
    await db.run(
        `INSERT INTO tournaments (id, name, type, mode, cadence, is_active, game_room_id, format, checkin_required)
         VALUES (?, 'Stream Night', 'DG', 'pinball', '{"timezone":"UTC"}', 1, ?, 'event', 0)`,
        tournamentId, roomId,
    );
    roundId = crypto.randomUUID();
    const now = Date.now();
    await db.run(
        `INSERT INTO games (id, tournament_id, name, status, game_room_id, round_no, scheduled_start_at, scheduled_end_at, start_date)
         VALUES (?, ?, ?, 'ACTIVE', ?, 1, ?, ?, ?)`,
        roundId, tournamentId, GAME, roomId,
        new Date(now - 60 * MINUTE).toISOString(), new Date(now + 60 * MINUTE).toISOString(),
        new Date(now - 60 * MINUTE).toISOString(),
    );

    // The room player, typed on the round.
    await addScore({ source: 'tournament', name: 'Bob', discordUserId: ROOM_BOB, submittedBy: ROOM_BOB, score: 5_000 });
    // An iScored "Bob" in free play (no account on the row).
    await addScore({ source: 'sync', name: 'Bob', discordUserId: 'iscored:bob', submittedBy: null, score: 3_000, inEvent: false });
});

describe('A52 - an unlinked AtGames player is never folded into a room player by name', () => {
    beforeEach(async () => {
        // The stranger's cabinet score, as the AtGames pull writes it while unlinked.
        await addScore({ source: 'atgames', name: 'Bob', discordUserId: AG_ID, submittedBy: null, score: 9_000 });
    });

    it('two rows on the event board, in the standings, on the tournament scores page and in the recap', async () => {
        const { board, standings, scoresPage, recap } = await surfaces();

        expect(board.scores.map(s => [s.score, s.display_name])).toEqual([[9_000, null], [5_000, 'Bobby Room']]);
        expect(board.scores[0]!.iscored_username).toBe('Bob');
        expect(standings.standings).toHaveLength(2);

        const scores = scoresPage.boards[0]!.scores;
        expect(scores.map(s => [s.score, s.display_name])).toEqual([[9_000, null], [5_000, 'Bobby Room']]);

        expect(recap.players).toHaveLength(2);
        const byScore = new Map(recap.players.map(p => [p.best, p]));
        expect(byScore.get(9_000)?.display_name ?? null).toBeNull();
        expect(byScore.get(9_000)?.iscored_username).toBe('Bob');
        expect(byScore.get(5_000)?.display_name).toBe('Bobby Room');
        // The recap's own id for that player never reaches anything it renders.
        expect(recap.discord_text).not.toContain('atgames:');
        // The room records' name lookup finds the AtGames player by its key.
        const refs = await resolveRefs(roomId, recap.players.map(p => p.key));
        expect(refs.size).toBe(2);
        const agRef = [...refs.values()].find(r => r.display_name === null)!;
        expect(agRef.iscored_username).toBe('Bob');
        expect(agRef.discord_user_id).toBeNull();
    });

    it('the room player\'s stats are their own scores, not the AtGames stranger\'s', async () => {
        const byId = await StatsService.getEnhancedPlayerStats(ROOM_BOB, roomId);
        expect(byId.personalBests).toEqual([
            expect.objectContaining({ game_name: GAME, best_score: 5_000, room_rank: 2, total_players: 2 }),
        ]);
        const byName = await StatsService.getEnhancedPlayerStatsByUsername('Bob', roomId);
        expect(byName.personalBests[0]).toMatchObject({ best_score: 5_000, room_rank: 2, total_players: 2 });

        const rankings = await StatsService.getGamePlayerRankings(GAME, roomId);
        expect(rankings.map(r => [r.best_score, r.times_played])).toEqual([[9_000, 1], [5_000, 1], [3_000, 1]]);
        expect(rankings[0]!.player_key).toBe(AG_ID);

        const standings = await getRoomTableStandings(roomId, GAME);
        // This read folds a linked alias (the synced "Bob" is the room player's), never an AtGames name.
        expect(standings.map(s => s.key)).toEqual([AG_ID, ROOM_BOB]);
    });

    it('once the AtGames account is linked to the room player, they are one player everywhere', async () => {
        await AtGamesIdentityService.linkAccount(AG_ACCOUNT, ROOM_BOB);

        const { board, standings, scoresPage, recap } = await surfaces();
        expect(board.scores.map(s => [s.score, s.display_name])).toEqual([[9_000, 'Bobby Room']]);
        expect(standings.standings).toHaveLength(1);
        expect(scoresPage.boards[0]!.scores.map(s => s.score)).toEqual([9_000]);
        expect(recap.players.map(p => [p.best, p.display_name])).toEqual([[9_000, 'Bobby Room']]);

        const stats = await StatsService.getEnhancedPlayerStats(ROOM_BOB, roomId);
        expect(stats.personalBests[0]).toMatchObject({ best_score: 9_000, room_rank: 1, total_players: 1 });
    });

    it('a link made after the event is over still folds its unclaimed AtGames rows into the player', async () => {
        const db = await getDatabase();
        await db.run('UPDATE tournaments SET is_active = 0 WHERE id = ?', tournamentId);
        const { rowsAttributed } = await AtGamesIdentityService.linkAccount(AG_ACCOUNT, ROOM_BOB);
        expect(rowsAttributed).toBe(0); // the freeze gate leaves the row as it was

        const board = await eventBoard();
        expect(board.scores.map(s => [s.score, s.display_name, s.identity_key])).toEqual([[9_000, 'Bobby Room', ROOM_BOB]]);
        const stats = await StatsService.getEnhancedPlayerStats(ROOM_BOB, roomId);
        expect(stats.personalBests[0]).toMatchObject({ best_score: 9_000, total_players: 1 });
    });
});

describe('A55 - who the boards say has no account to open', () => {
    async function rankingGroup() {
        const db = await getDatabase();
        await db.run(
            `INSERT INTO ranking_groups (id, name, description, rank_method, best_n, min_games, is_active, game_room_id)
             VALUES ('rg', 'Group', '', 'max_10', 5, 1, 1, ?)`, roomId);
        await db.run('INSERT INTO ranking_group_tournaments (ranking_group_id, tournament_id) VALUES (?, ?)', 'rg', tournamentId);
        return async () => (await RankingService.getRankings('rg')).map(r => [r.discord_user_id, r.display_name, r.total_points]);
    }

    it('an unlinked AtGames player carries its AtGames id, or the flag where no id is sent', async () => {
        await addScore({ source: 'atgames', name: 'Bob', discordUserId: AG_ID, submittedBy: null, score: 9_000 });
        const { board, scoresPage, recap } = await surfaces();
        expect(board.scores.map(s => s.discord_user_id)).toEqual([AG_ID, ROOM_BOB]);
        expect(scoresPage.boards[0]!.scores.map(s => s.discord_user_id)).toEqual([AG_ID, ROOM_BOB]);
        expect(recap.players.map(p => p.atgames_unlinked)).toEqual([true, false]);
        const refs = await resolveRefs(roomId, [AG_ID, ROOM_BOB]);
        expect(refs.get(AG_ID)).toMatchObject({ discord_user_id: null, atgames_unlinked: true });
        expect(refs.get(ROOM_BOB)).toMatchObject({ discord_user_id: ROOM_BOB, atgames_unlinked: false });
    });

    it('the rankings keep the two Bobs apart, and a link made after the event joins them', async () => {
        await addScore({ source: 'atgames', name: 'Bob', discordUserId: AG_ID, submittedBy: null, score: 9_000 });
        const rankings = await rankingGroup();
        expect(await rankings()).toEqual([[AG_ID, null, 100], [ROOM_BOB, 'Bobby Room', 80]]);

        await (await getDatabase()).run('UPDATE tournaments SET is_active = 0 WHERE id = ?', tournamentId);
        await AtGamesIdentityService.linkAccount(AG_ACCOUNT, ROOM_BOB);
        expect(await rankings()).toEqual([[ROOM_BOB, 'Bobby Room', 100]]);
        await AtGamesIdentityService.unlinkAccount(AG_ACCOUNT);
        expect(await rankings()).toEqual([[AG_ID, null, 100], [ROOM_BOB, 'Bobby Room', 80]]);
    });

    it('the Players list flags a name only an unlinked AtGames account has', async () => {
        const db = await getDatabase();
        await db.run(`UPDATE games SET status = 'COMPLETED', end_date = ? WHERE id = ?`, new Date().toISOString(), roundId);
        const add = (id: string, user: string, name: string) => db.run(
            'INSERT INTO submissions (id, game_id, discord_user_id, iscored_username, score, timestamp) VALUES (?, ?, ?, ?, 100, ?)',
            id, roundId, user, name, new Date().toISOString());
        await add('s1', AG_ID, 'Bob');
        await add('s2', 'iscored:ann', 'Ann');
        const flags = async () => (await StatsService.getEnhancedAllPlayerStats(roomId))
            .map((p: any) => [p.iscored_username, p.display_name, p.atgames_unlinked]).sort();
        expect(await flags()).toEqual([['Ann', null, false], ['Bob', null, true]]);
        await AtGamesIdentityService.linkAccount(AG_ACCOUNT, ROOM_BOB);
        expect(await flags()).toEqual([['Ann', null, false], ['Bob', 'Bobby Room', false]]);
    });
});

describe('A52 - a linked AtGames account is unchanged', () => {
    it('a score pulled while linked is the player\'s, one row with their typed score', async () => {
        // A linked pull writes the account into both columns.
        await addScore({ source: 'atgames', name: 'Bob', discordUserId: ROOM_BOB, submittedBy: ROOM_BOB, score: 9_000 });
        const db = await getDatabase();
        await db.run('INSERT INTO user_identity_links (provider_user_id, canonical_user_id) VALUES (?, ?)', AG_ID, ROOM_BOB);

        const { board, standings, scoresPage, recap } = await surfaces();
        expect(board.scores.map(s => [s.score, s.display_name, s.identity_key])).toEqual([[9_000, 'Bobby Room', ROOM_BOB]]);
        expect(standings.standings).toHaveLength(1);
        expect(scoresPage.boards[0]!.scores).toHaveLength(1);
        expect(recap.players).toHaveLength(1);
        const stats = await StatsService.getEnhancedPlayerStats(ROOM_BOB, roomId);
        expect(stats.personalBests[0]).toMatchObject({ best_score: 9_000, total_players: 1 });
    });

    it('an AtGames player with a name nobody else uses keeps its one row', async () => {
        await addScore({ source: 'atgames', name: 'Zed', discordUserId: 'atgames:88', submittedBy: null, score: 7_000 });
        await addScore({ source: 'atgames', name: 'Zed', discordUserId: 'atgames:88', submittedBy: null, score: 6_000 });
        const board = await eventBoard();
        expect(board.scores.map(s => [s.score, s.iscored_username])).toEqual([[7_000, 'Zed'], [5_000, 'Bob']]);
    });
});
