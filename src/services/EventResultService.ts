import { getDatabase } from '../database/database.js';
import { resolveProfiles } from './PlayerProfileResolver.js';
import { IdentityLinkService } from './IdentityLinkService.js';
import { EventService, type EventRoundRow, type EventTournamentRow } from './EventService.js';
import { eventEndGraceSec } from './EventSubmissionGate.js';
import { WitnessVerifyService, type WitnessVerdict } from './WitnessVerifyService.js';
import { normalizeWitnessFlagMode } from '../utils/witnessFlagMode.js';
import { playerKeySql } from '../utils/playerKeySql.js';
import type { EventAggregateMethod, EventTieBreak } from '../types/index.js';
import {
    competitionPlaces, placementPoints, countedGames, placementTotal, compareTotals, isRankMethod,
    DEFAULT_POINTS_TOP,
} from '../utils/placementPoints.js';

/**
 * Live Event boards + standings (v2.135.0, ADR 0017) — read side.
 *
 * ## Why rows are found by `submitted_during_tournament_id` first
 *
 * Same reason `TournamentScoresService` does it: `score_history.game_id` decays
 * to NULL (the dominant web submit path never supplied one pre-v2.135.0, and
 * every unpin/delete/cleanup path NULLs it deliberately per ADR 0005). The
 * tournament stamp is the durable key.
 *
 * But an event has SEVERAL rounds under ONE tournament id, and two rounds may
 * feature the SAME game — so the tournament stamp alone cannot separate them.
 * That is why the event submit path stamps `game_id` explicitly (the gate hands
 * the resolved round to `ScoreHistoryService.log`). Rows that predate that, or
 * that arrive from the iScored sync poller, fall back to
 * `(game name, created_at inside the round window)`.
 *
 * ## Identity
 *
 * The partition is copied verbatim from `TournamentScoresService` /
 * `LeaderboardService.recalculate` — a Discord user's several iScored aliases
 * fold into one row via `user_mappings`; pure-anon rows still partition per
 * name. Display names and avatars are attached at READ time by
 * `resolveProfiles`, never stored — the same doctrine that keeps
 * `leaderboard_cache` identity-stable, and it applies to the frozen
 * `event_result` blob too.
 */

export interface EventScoreRow {
    rank: number;
    /** Stable partition key for this player across rounds. */
    identity_key: string;
    discord_user_id: string;
    iscored_username: string;
    display_name: string | null;
    avatar_hash: string | null;
    avatar_url: string | null;
    score: number;
    created_at: string | null;
    platform: string | null;
    engine: string | null;
    device: string | null;
    photo_url: string | null;
    /** Seconds between the round's scheduled start and this submission. */
    elapsed_sec: number | null;
    /**
     * `elapsed_sec < min_elapsed_sec`. A HOST-FACING HINT, never an automatic
     * rejection: Arcaid cannot see play time from outside the cabinet, so a
     * fast submission is suspicious, not proven. See ADR 0017's trust model.
     */
    flagged: boolean;
    /** False = this score is on the board but its player never checked in. */
    participant: boolean;
    /**
     * v2.145.0 (P8, ADR 0020) — the Arcaid Witness verdict for this score, or
     * `null` when none applies (anything not AtGames-sourced). A HOST-FACING
     * BADGE like `flagged`: it never rejects a score or changes a rank, and
     * `unwitnessed` is neutral — most players have no paired cabinet.
     */
    witness: WitnessVerdict | null;
    /**
     * v2.190.0 (W22) — the `score_history` row this entry IS, its `source` and
     * its RAW `submitted_by_user_id`: what the room board and the game page need
     * to render a round's row like any other leaderboard row (per-row delete and
     * correction key on the id; ownership is the raw column, never the resolved
     * `discord_user_id`). Identity-stable facts of the row, never profile data.
     */
    history_id: number;
    source: string | null;
    submitted_by_user_id: string | null;
}

/**
 * v2.190.0 (W22) — `getRoundBoard`'s result plus the verdict of EVERY score of
 * the round (not only each player's chosen row), keyed by `score_history.id`.
 * The room board and the game page read this so a per-player history expand can
 * mark a flagged score that is nobody's best. Kept off `EventRoundBoard` so the
 * event page's payload is unchanged.
 */
export interface EventRoundBoardDetail {
    board: EventRoundBoard;
    verdictsByHistoryId: Map<number, WitnessVerdict>;
}

export interface EventRoundBoard {
    roundNo: number;
    gameId: string;
    gameName: string;
    status: string;
    scheduledStartAt: string;
    scheduledEndAt: string;
    startedAt: string | null;
    endedAt: string | null;
    scores: EventScoreRow[];
    /**
     * v2.169.0 (W20) — the event's rule for `flagged` witness verdicts.
     * 'prevent': such a score is left out of `scores` (the player's best
     * unflagged score ranks instead) and listed in `notCounted`.
     */
    witnessFlagMode: 'prevent' | 'flag';
    /**
     * Prevent mode only: per player, the best flagged score that would have
     * outranked what they have on the board (or their best flagged score when
     * they have nothing that counts). Shown, never ranked. Empty under 'flag'.
     */
    notCounted: Array<Omit<EventScoreRow, 'rank'>>;
}

export interface EventStandingRow {
    rank: number;
    identity_key: string;
    discord_user_id: string;
    iscored_username: string;
    display_name: string | null;
    avatar_hash: string | null;
    avatar_url: string | null;
    /**
     * Best score per COLUMN, one column per table in board order (A21: a
     * round may hold several tables); null = did not score that table.
     */
    roundScores: Array<number | null>;
    /** A21: the player's place on each table (competition rank among those who count); null = not played. */
    columnPlaces?: Array<number | null>;
    /** A21, Rankings methods only: the points each place earned (for `average_rank`, the place). */
    columnPoints?: Array<number | null>;
    /** A21, Rankings methods only: which tables count toward the total (the best N). */
    counted?: boolean[];
    /**
     * The aggregate under the event's `aggregate_method`: a score for the raw
     * methods, points for the Rankings methods, the average place (lower is
     * better) for `average_rank`.
     */
    total: number;
    roundsPlayed: number;
    /** Any round score flagged as implausibly fast. */
    flagged: boolean;
    /**
     * Any counted round score whose witness verdict is `flagged` — the table
     * was launched before that round opened. A boolean, so it is identity-stable
     * and freezes into `event_result` without violating that blob's doctrine.
     * Absent on results frozen before v2.145.0; readers treat missing as false.
     */
    witnessFlagged: boolean;
}

export interface EventStandingColumn {
    roundNo: number;
    gameId: string;
    gameName: string;
}

export interface EventStandings {
    aggregateMethod: EventAggregateMethod;
    checkinRequired: boolean;
    /** One entry per COLUMN (table), board order; a round with several tables repeats. */
    roundNumbers: number[];
    /** A21: the table behind each column. */
    columns: EventStandingColumn[];
    /** A21: the event's ranking options as they were applied. */
    bestN: number | null;
    minTables: number | null;
    pointsTop: number | null;
    tieBreak: EventTieBreak;
    standings: EventStandingRow[];
    /**
     * Players left out of the ranking: for `average`, who missed a table
     * (averaging a partial set would rank a one-table sniper above someone who
     * played every table); for `average_rank`, who played fewer than the
     * minimum tables.
     */
    incomplete: EventStandingRow[];
}

/**
 * The frozen `tournaments.event_result` payload. Identity-stable rows only.
 *
 * `witnessFlagged` (v2.145.0) freezes fine — it is a boolean fact about what
 * happened, not a rendering of who somebody is. Blobs frozen BEFORE v2.145.0
 * carry no such key, so every reader must treat it as missing-tolerant (false).
 */
export interface FrozenEventResult {
    v: 1;
    finishedAt: string;
    aggregateMethod: EventAggregateMethod;
    checkinRequired: boolean;
    roundNumbers: number[];
    /** A21: absent on results frozen before v2.329.0 (one table per round then). */
    columns?: EventStandingColumn[];
    bestN?: number | null;
    minTables?: number | null;
    pointsTop?: number | null;
    tieBreak?: EventTieBreak;
    standings: Array<Omit<EventStandingRow, 'display_name' | 'avatar_hash' | 'avatar_url'>>;
    incomplete: Array<Omit<EventStandingRow, 'display_name' | 'avatar_hash' | 'avatar_url'>>;
}

interface RawScoreRow {
    /** `score_history.id` (v2.190.0, W22). */
    history_id: number;
    identity_key: string;
    discord_user_id: string | null;
    submitted_by_user_id: string | null;
    iscored_username: string | null;
    score: number;
    created_at: string | null;
    platform: string | null;
    engine: string | null;
    device: string | null;
    photo_url: string | null;
    elapsed_sec: number | null;
    /** Needed by the witness verify-join: only `'atgames'` rows get a verdict. */
    source: string | null;
    /** `created_at` as epoch seconds — the witness join key (exit ≈ created). */
    created_epoch: number | null;
}

/**
 * The canonical identity partition of an event board: `playerKeySql` with the
 * `user_mappings` leg (`sh` + `um`): the account, else an unlinked AtGames
 * row's account link or `atgames:<id>` (never its name, A52), else the
 * account a name is linked to, else `'iscored:'||LOWER(name)`. Kept as one
 * constant so the round board and the standings can never drift apart on who
 * counts as the same player.
 */
export const IDENTITY_KEY_SQL = playerKeySql('sh', 'um');

/**
 * The row predicate of ONE event round's board (alias `sh`, `um` joined for
 * `IDENTITY_KEY_SQL`): the round's own rows by tournament stamp, then
 * `game_id` or, for rows without one, the (name, window + end grace)
 * fallback. Shared by `getRoundBoardDetail` and the run recap (B31) so the
 * recap's rows are exactly the board's rows. The window fallback is generous by
 * the same grace the gate allows, so a score the gate ACCEPTED at end+30s can
 * never be invisible on the board that accepted it.
 */
export function roundRowsWhere(
    event: EventTournamentRow,
    round: EventRoundRow,
): { sql: string; params: unknown[] } {
    return {
        sql: `sh.submitted_during_tournament_id = ?
                       AND sh.orphaned_at IS NULL
                       AND (
                            sh.game_id = ?
                            OR (sh.game_id IS NULL
                                AND LOWER(sh.game_name) = LOWER(?)
                                AND CAST(strftime('%s', sh.created_at) AS INTEGER)
                                      >= CAST(strftime('%s', ?) AS INTEGER)
                                AND CAST(strftime('%s', sh.created_at) AS INTEGER)
                                      <= CAST(strftime('%s', ?) AS INTEGER) + ?)
                       )`,
        params: [
            event.id,
            round.id,
            round.name,
            round.scheduled_start_at,
            round.scheduled_end_at,
            eventEndGraceSec(event),
        ],
    };
}

/**
 * An event's ranking options, read off its row (A21). Every event saved before
 * migration 271 reads NULL in each, which ranks exactly as it did.
 */
export function eventRankingOptions(event: Pick<EventTournamentRow,
    'aggregate_method' | 'event_best_n' | 'event_min_tables' | 'event_points_top' | 'event_tie_break'>): {
    method: EventAggregateMethod;
    bestN: number | null;
    minTables: number | null;
    pointsTop: number | null;
    tieBreak: EventTieBreak;
} {
    const raw = event.aggregate_method;
    const method: EventAggregateMethod = raw === 'sum' || raw === 'average' || isRankMethod(raw) ? raw : 'best';
    const positive = (n: number | null | undefined) => (n != null && n >= 1 ? n : null);
    return {
        method,
        bestN: positive(event.event_best_n),
        minTables: positive(event.event_min_tables),
        pointsTop: positive(event.event_points_top),
        tieBreak: event.event_tie_break === 'best_finish' ? 'best_finish' : 'none',
    };
}

/** How an event's method reads in a post or a caption (A21). */
export function eventMethodLabel(method: EventAggregateMethod): string {
    switch (method) {
        case 'sum': return 'Sum of table scores';
        case 'average': return 'Average of table scores';
        case 'max_10': return 'Max 10';
        case 'best_game_papa': return 'Best Game (PAPA)';
        case 'best_game_linear': return 'Countdown';
        case 'average_rank': return 'Average Rank';
        default: return 'Best single table score';
    }
}

/** A standings total as text: points, an average place, or a score (A21). */
export function formatEventTotal(method: EventAggregateMethod, total: number): string {
    if (method === 'average_rank') return `average place ${total.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
    if (isRankMethod(method)) return `${Math.round(total).toLocaleString('en-US')} pts`;
    return Math.round(total).toLocaleString('en-US');
}

export class EventResultService {
    /**
     * Best-per-player rows for ONE round, ranked.
     *
     * @param participants canonical ids from `tournament_participants`; pass the
     *   already-loaded set so a multi-round standings computation resolves the
     *   roster once instead of per round.
     */
    static async getRoundBoard(
        event: EventTournamentRow,
        round: EventRoundRow,
        participants?: Set<string>,
    ): Promise<EventRoundBoard> {
        return (await EventResultService.getRoundBoardDetail(event, round, participants)).board;
    }

    /**
     * `getRoundBoard` plus every score's verdict by `score_history.id`
     * (v2.190.0, W22). ONE computation: `getRoundBoard` is this method's
     * `board`, so the room board and the game page (which read this) can never
     * rank a round differently from the standings, the frozen result and
     * Re-verify (which read `getRoundBoard`). Nothing here is cached.
     */
    static async getRoundBoardDetail(
        event: EventTournamentRow,
        round: EventRoundRow,
        participants?: Set<string>,
    ): Promise<EventRoundBoardDetail> {
        const db = await getDatabase();
        const roster = participants ?? await EventResultService.loadParticipantSet(event.id);
        const where = roundRowsWhere(event, round);

        // The window fallback is deliberately generous by the same grace the
        // gate allows, so a score the gate ACCEPTED at end+30s can never be
        // invisible on the board that accepted it.
        const rows = await db.all<RawScoreRow[]>(
            `SELECT history_id, identity_key, discord_user_id, submitted_by_user_id, iscored_username,
                    score, created_at, platform, engine, device, photo_url, elapsed_sec,
                    source, created_epoch
               FROM (
                    SELECT sh.id AS history_id,
                           ${IDENTITY_KEY_SQL} AS identity_key,
                           sh.discord_user_id,
                           sh.submitted_by_user_id,
                           sh.iscored_username,
                           sh.score,
                           sh.created_at,
                           sh.platform,
                           sh.engine,
                           sh.device,
                           sh.photo_url,
                           sh.source,
                           CAST(strftime('%s', sh.created_at) AS INTEGER) AS created_epoch,
                           CAST(strftime('%s', sh.created_at) AS INTEGER)
                             - CAST(strftime('%s', ?) AS INTEGER) AS elapsed_sec,
                           ROW_NUMBER() OVER (
                               PARTITION BY ${IDENTITY_KEY_SQL}
                               ORDER BY sh.score DESC, sh.created_at ASC
                           ) AS rn
                      FROM score_history sh
                      LEFT JOIN user_mappings um
                             ON um.iscored_username = sh.iscored_username COLLATE NOCASE
                     WHERE ${where.sql}
               )
              ORDER BY score DESC, created_at ASC`,
            round.scheduled_start_at,
            ...where.params,
        );

        // The witness verify-join, batched for the whole board (v2.145.0, P8).
        // `scheduled_start_at` is stored ISO, so the epoch conversion is done in
        // JS here while the SQL above does the same conversion with strftime —
        // both land on the same UTC second.
        const roundStartEpoch = Math.floor(Date.parse(round.scheduled_start_at) / 1000);
        const witnessVerdicts = await WitnessVerifyService.verdictsForRound({
            roundStartEpoch,
            rows: rows.map(row => ({
                identityKey: row.identity_key,
                createdEpoch: row.created_epoch,
                source: row.source,
            })),
        });

        // v2.169.0 (W20) — choose each player's row. `rows` holds EVERY score
        // of the round, best first, so the verdict exists for all of them.
        // 'flag': the player's best row, exactly as before (badge, never gate).
        // 'prevent': the player's best row whose verdict is NOT `flagged`; a
        // flagged row above it is kept aside as `notCounted`.
        const flagMode = normalizeWitnessFlagMode(event.witness_flag_mode);
        const chosen: number[] = [];
        const setAside: number[] = [];
        const decided = new Set<string>();
        const asideFor = new Set<string>();
        rows.forEach((row, i) => {
            if (decided.has(row.identity_key)) return;
            const isFlagged = witnessVerdicts[i]?.status === 'flagged';
            if (flagMode === 'prevent' && isFlagged) {
                if (!asideFor.has(row.identity_key)) {
                    asideFor.add(row.identity_key);
                    setAside.push(i);
                }
                return;
            }
            decided.add(row.identity_key);
            chosen.push(i);
        });

        const picked = [...chosen, ...setAside];
        const profiles = await resolveProfiles(picked.map(i => rows[i]!) as Array<{
            submitted_by_user_id?: string | null;
            discord_user_id?: string | null;
            iscored_username?: string | null;
        }>);
        const profileOf = new Map(picked.map((rowIndex, p) => [rowIndex, profiles[p]!]));

        const minElapsed = event.min_elapsed_sec;
        const toRow = (i: number): Omit<EventScoreRow, 'rank'> => {
            const row = rows[i]!;
            const profile = profileOf.get(i)!;
            return {
                identity_key: row.identity_key,
                discord_user_id: profile.discord_user_id,
                iscored_username: row.iscored_username ?? '',
                display_name: profile.display_name ?? null,
                avatar_hash: profile.avatar_hash ?? null,
                avatar_url: profile.avatar_url ?? null,
                score: row.score,
                created_at: row.created_at,
                platform: row.platform,
                engine: row.engine,
                device: row.device,
                photo_url: row.photo_url,
                elapsed_sec: row.elapsed_sec,
                flagged: minElapsed != null && row.elapsed_sec != null && row.elapsed_sec < minElapsed,
                // When check-in isn't required, EVERYONE is a participant —
                // otherwise a handful of voluntary check-ins would grey out the
                // rest of an open event's board.
                participant: event.checkin_required !== 1 || roster.has(row.identity_key),
                witness: witnessVerdicts[i] ?? null,
                history_id: row.history_id,
                source: row.source,
                submitted_by_user_id: row.submitted_by_user_id,
            };
        };
        const scores: EventScoreRow[] = chosen.map((i, n) => ({ rank: n + 1, ...toRow(i) }));
        const notCounted = setAside.map(toRow);

        const verdictsByHistoryId = new Map<number, WitnessVerdict>();
        rows.forEach((row, i) => {
            const verdict = witnessVerdicts[i];
            if (verdict) verdictsByHistoryId.set(row.history_id, verdict);
        });

        const board: EventRoundBoard = {
            roundNo: round.round_no,
            gameId: round.id,
            gameName: round.name,
            status: round.status,
            scheduledStartAt: round.scheduled_start_at,
            scheduledEndAt: round.scheduled_end_at,
            startedAt: round.start_date,
            endedAt: round.end_date,
            scores,
            witnessFlagMode: flagMode,
            notCounted,
        };
        return { board, verdictsByHistoryId };
    }

    /**
     * v2.190.0 (W22) — the `score_history` ids that do NOT count anywhere a
     * round's standings decide: every `flagged` score of every event round of
     * `gameName` in `gameRoomId` whose event is under 'prevent'. Read off
     * `getRoundBoardDetail`, never re-derived, so the game page's all-time high
     * leaves out exactly the scores the standings leave out.
     *
     * One query for the rounds, then one round-board computation per round that
     * has started (a SCHEDULED round has no scores). Uncached by design.
     */
    static async preventedHistoryIds(gameRoomId: string, gameName: string): Promise<number[]> {
        return EventResultService.preventedIdsOfRounds(
            't.game_room_id = ? AND LOWER(g.name) = LOWER(?)', [gameRoomId, gameName],
        );
    }

    /**
     * B40.3 — the same ids for one CATALOGUE game over a set of rooms (the game
     * page's "My rooms" numbers). A round is taken by its link, or because the
     * table's scores there carry its name (a round saved before rounds had a
     * link); ids of another game's scores match nothing in the caller's read.
     */
    static async preventedHistoryIdsForCatalogueGame(globalGameId: string, gameRoomIds: string[]): Promise<number[]> {
        const rooms = JSON.stringify(gameRoomIds);
        return EventResultService.preventedIdsOfRounds(
            `t.game_room_id IN (SELECT value FROM json_each(?))
                AND (g.global_game_id = ? OR LOWER(g.name) IN (
                        SELECT LOWER(sh.game_name) FROM score_history sh
                         WHERE sh.global_game_id = ? AND sh.game_room_id IN (SELECT value FROM json_each(?))))`,
            [rooms, globalGameId, globalGameId, rooms],
        );
    }

    private static async preventedIdsOfRounds(which: string, params: string[]): Promise<number[]> {
        const db = await getDatabase();
        const rounds = await db.all<EventRoundRow[]>(
            `SELECT g.id, g.tournament_id, g.game_room_id, g.name, g.status, g.round_no,
                    g.scheduled_start_at, g.scheduled_end_at, g.start_date, g.end_date, g.iscored_id
               FROM games g
               JOIN tournaments t ON t.id = g.tournament_id
              WHERE t.format = 'event'
                AND (t.witness_flag_mode IS NULL OR t.witness_flag_mode <> 'flag')
                AND g.round_no IS NOT NULL
                AND g.status <> 'SCHEDULED'
                AND ${which}`,
            ...params,
        );
        const ids: number[] = [];
        const events = new Map<string, EventTournamentRow | null>();
        for (const round of rounds) {
            if (!events.has(round.tournament_id)) {
                events.set(round.tournament_id, await EventService.getEvent(round.tournament_id));
            }
            const event = events.get(round.tournament_id);
            if (!event) continue;
            const { board, verdictsByHistoryId } =
                await EventResultService.getRoundBoardDetail(event, round, new Set());
            if (board.witnessFlagMode !== 'prevent') continue;
            for (const [historyId, verdict] of verdictsByHistoryId) {
                if (verdict.status === 'flagged') ids.push(historyId);
            }
        }
        return ids;
    }

    /**
     * The roster as a set of identity keys that a `score_history` partition key
     * can be tested against directly.
     *
     * `tournament_participants.user_id` is always a CANONICAL id, while a score
     * row's partition key can be a raw provider id or an `iscored:<name>`
     * synthetic. Both sides are expanded through `IdentityLinkService` so a
     * Google check-in matches a Discord submit.
     */
    static async loadParticipantSet(tournamentId: string): Promise<Set<string>> {
        const participants = await EventService.listParticipants(tournamentId);
        const keys = new Set<string>();
        for (const p of participants) {
            keys.add(p.user_id);
            for (const linked of await IdentityLinkService.expandCandidates(p.user_id)) keys.add(linked);
        }
        return keys;
    }

    /** All round boards, in round order. */
    static async getBoards(tournamentId: string): Promise<EventRoundBoard[] | null> {
        const event = await EventService.getEvent(tournamentId);
        if (!event) return null;
        const rounds = await EventService.getRounds(tournamentId);
        const roster = await EventResultService.loadParticipantSet(tournamentId);
        const boards: EventRoundBoard[] = [];
        for (const round of rounds) {
            boards.push(await EventResultService.getRoundBoard(event, round, roster));
        }
        return boards;
    }

    /**
     * Aggregate the table boards into standings.
     *
     * Every board is one TABLE (A21: a round may hold several), and each is a
     * column of the standings. Raw-score methods:
     *
     * - `best`    — the player's single best table score.
     * - `sum`     — Σ of their table bests; a missed table contributes 0.
     * - `average` — mean over tables, but ONLY for players who scored on EVERY
     *   table. Everyone else is moved to `incomplete`, because averaging a
     *   partial set would put a one-table sniper above a player who played all.
     *
     * The Rankings methods (`max_10`, `best_game_papa`, `best_game_linear`,
     * `average_rank`; owner 2026-12-15) rank each table on its own (equal scores
     * share the place) and add the places' points over the player's best N
     * tables, through `utils/placementPoints.ts`, the rule ranking groups use.
     * `average_rank` averages places instead (lower is better) and lists a player
     * below the minimum tables in `incomplete`. With check-in required, a
     * non-participant is placed nowhere: places are among those who count.
     *
     * Ties share the place (competition ranks, as Rankings), after the raw
     * methods' best-single-score comparison. The host's `best_finish`
     * tie-breaker then separates a tie by the better single-table place, then
     * the next-best place. Tied players are listed by who got there first; that
     * order never changes a place.
     */
    static async computeStandings(tournamentId: string): Promise<EventStandings | null> {
        const event = await EventService.getEvent(tournamentId);
        if (!event) return null;
        const boards = await EventResultService.getBoards(tournamentId);
        if (!boards) return null;

        const checkinRequired = event.checkin_required === 1;
        const options = eventRankingOptions(event);
        const method = options.method;
        const rankMethod = isRankMethod(method) ? method : null;
        const columns = boards.map(b => ({ roundNo: b.roundNo, gameId: b.gameId, gameName: b.gameName }));
        const roundNumbers = boards.map(b => b.roundNo);

        interface Acc {
            row: EventScoreRow;
            roundScores: Array<number | null>;
            places: Array<number | null>;
            bestSingle: number;
            earliest: string;
            flagged: boolean;
            witnessFlagged: boolean;
        }
        const byPlayer = new Map<string, Acc>();

        boards.forEach((board, idx) => {
            // A non-participant's score stays visible on the TABLE board
            // (greyed out on the FE) but never enters the standings — that is
            // the whole point of requiring check-in. It takes no place either.
            const counted = board.scores.filter(score => !checkinRequired || score.participant);
            const places = competitionPlaces(counted.map(score => score.score));
            counted.forEach((score, k) => {
                let acc = byPlayer.get(score.identity_key);
                if (!acc) {
                    acc = {
                        row: score,
                        roundScores: columns.map(() => null),
                        places: columns.map(() => null),
                        bestSingle: score.score,
                        earliest: score.created_at ?? '',
                        flagged: false,
                        witnessFlagged: false,
                    };
                    byPlayer.set(score.identity_key, acc);
                }
                acc.roundScores[idx] = score.score;
                acc.places[idx] = places[k]!;
                if (score.score > acc.bestSingle) acc.bestSingle = score.score;
                if (score.created_at && (!acc.earliest || score.created_at < acc.earliest)) {
                    acc.earliest = score.created_at;
                }
                if (score.flagged) acc.flagged = true;
                // Only `flagged` propagates: `unwitnessed` is the neutral
                // default and must never accumulate into a mark against a
                // player who simply has no paired cabinet.
                if (score.witness?.status === 'flagged') acc.witnessFlagged = true;
            });
        });

        interface Ranked { entry: EventStandingRow; bestSingle: number; finishes: number[]; earliest: string }
        const complete: Ranked[] = [];
        const incomplete: Ranked[] = [];

        for (const acc of byPlayer.values()) {
            const playedIdx = acc.roundScores.flatMap((s, i) => (s == null ? [] : [i]));
            let total: number;
            let columnPoints: Array<number | null> | undefined;
            let counted: boolean[] | undefined;
            let isIncomplete: boolean;
            if (rankMethod) {
                const games = playedIdx.map(i => ({
                    idx: i,
                    place: acc.places[i]!,
                    points: placementPoints(rankMethod, acc.places[i]!, options.pointsTop ?? DEFAULT_POINTS_TOP),
                }));
                const kept = countedGames(rankMethod, games, options.bestN);
                const keptIdx = new Set(kept.map(g => g.idx));
                total = placementTotal(rankMethod, kept);
                columnPoints = acc.places.map((place, i) => (place == null
                    ? null : placementPoints(rankMethod, place, options.pointsTop ?? DEFAULT_POINTS_TOP)));
                counted = columns.map((_, i) => keptIdx.has(i));
                isIncomplete = rankMethod === 'average_rank'
                    && playedIdx.length < Math.min(options.minTables ?? columns.length, columns.length);
            } else {
                const played = playedIdx.map(i => acc.roundScores[i]!);
                total = method === 'sum'
                    ? played.reduce((a, b) => a + b, 0)
                    : method === 'average'
                        ? (played.length ? played.reduce((a, b) => a + b, 0) / played.length : 0)
                        : acc.bestSingle;
                // Only `average` is distorted by a partial set — `best` and
                // `sum` rank partial players perfectly sensibly against full ones.
                isIncomplete = method === 'average' && played.length !== columns.length;
            }

            const entry: EventStandingRow = {
                rank: 0,
                identity_key: acc.row.identity_key,
                discord_user_id: acc.row.discord_user_id,
                iscored_username: acc.row.iscored_username,
                display_name: acc.row.display_name,
                avatar_hash: acc.row.avatar_hash,
                avatar_url: acc.row.avatar_url,
                roundScores: acc.roundScores,
                columnPlaces: acc.places,
                ...(columnPoints ? { columnPoints } : {}),
                ...(counted ? { counted } : {}),
                total,
                roundsPlayed: playedIdx.length,
                flagged: acc.flagged,
                witnessFlagged: acc.witnessFlagged,
            };
            const finishes = playedIdx.map(i => acc.places[i]!).sort((a, b) => a - b);
            (isIncomplete ? incomplete : complete).push({ entry, bestSingle: acc.bestSingle, finishes, earliest: acc.earliest });
        }

        /** < 0: `a` ranks above `b`; 0: they share a place. */
        const compare = (a: Ranked, b: Ranked): number => {
            const byTotal = rankMethod
                ? compareTotals(rankMethod, a.entry.total, b.entry.total)
                : b.entry.total - a.entry.total;
            if (byTotal !== 0) return byTotal;
            if (!rankMethod && b.bestSingle !== a.bestSingle) return b.bestSingle - a.bestSingle;
            if (options.tieBreak === 'best_finish') {
                for (let i = 0; i < Math.min(a.finishes.length, b.finishes.length); i++) {
                    if (a.finishes[i] !== b.finishes[i]) return a.finishes[i]! - b.finishes[i]!;
                }
            }
            return 0;
        };
        const rank = (list: Ranked[]): EventStandingRow[] => {
            list.sort((a, b) => compare(a, b) || a.earliest.localeCompare(b.earliest));
            list.forEach((r, i) => {
                const prev = list[i - 1];
                r.entry.rank = prev && compare(prev, r) === 0 ? prev.entry.rank : i + 1;
            });
            return list.map(r => r.entry);
        };

        return {
            aggregateMethod: method,
            checkinRequired,
            roundNumbers,
            columns,
            bestN: options.bestN,
            minTables: options.minTables,
            pointsTop: options.pointsTop,
            tieBreak: options.tieBreak,
            standings: rank(complete),
            incomplete: rank(incomplete),
        };
    }

    /**
     * Freeze the final standings into `tournaments.event_result`.
     *
     * Display fields are STRIPPED before storing — a name or an avatar baked in
     * here would go stale the moment the player renames, exactly the bug that
     * read-time profile resolution exists to prevent (v2.74.0, S24.1). The
     * frozen blob keeps identity keys only; `GET /events/:id` re-attaches
     * profiles on the way out.
     */
    static async compute(tournamentId: string, finishedAt: string): Promise<FrozenEventResult | null> {
        const standings = await EventResultService.computeStandings(tournamentId);
        if (!standings) return null;
        return EventResultService.freeze(standings, finishedAt);
    }

    /**
     * Re-freeze a FINISHED event's result from today's data (v2.148.0, ADR 0021).
     *
     * The host action behind it is "Re-run verification": witness reports,
     * check-ins and identity links keep arriving AFTER an event ends — a
     * cabinet that was offline all night uploads in the morning, a player links
     * their AtGames account the next day — and the frozen blob is a snapshot of
     * what was known at the buzzer. Recomputing costs nothing and can only make
     * the record more accurate.
     *
     * It deliberately reuses `computeStandings` + `freeze` — the SAME pair
     * `EventScheduler.finishCompletedEvents` uses — and does nothing else. In
     * particular it does NOT touch `event_finished_at` (the event finished when
     * it finished; the frozen timestamp is preserved verbatim), does not touch
     * `is_active` (which the alias-link freeze gate reads), and ANNOUNCES
     * NOTHING: a re-verification is bookkeeping, and a second podium post to
     * Discord hours later would read as a second event.
     *
     * Returns `null` when the tournament is not a finished event.
     */
    static async recomputeFrozenResult(tournamentId: string): Promise<{
        finishedAt: string;
        standings: number;
        incomplete: number;
        witnessFlagged: number;
    } | null> {
        const db = await getDatabase();
        const row = await db.get<{ format: string | null; event_finished_at: string | null }>(
            'SELECT format, event_finished_at FROM tournaments WHERE id = ?', tournamentId,
        );
        if (!row || row.format !== 'event' || !row.event_finished_at) return null;

        const standings = await EventResultService.computeStandings(tournamentId);
        if (!standings) return null;
        const result = EventResultService.freeze(standings, row.event_finished_at);

        // Guarded on the stamp still being present, so a concurrent reopen
        // (`EventService.createOrUpdateEvent` clears it when a future round is
        // added back) can never be overwritten by a result computed for the
        // finished version of the same event.
        await db.run(
            `UPDATE tournaments SET event_result = ?
              WHERE id = ? AND event_finished_at IS NOT NULL`,
            JSON.stringify(result), tournamentId,
        );

        const flagged = [...result.standings, ...result.incomplete].filter(s => s.witnessFlagged).length;
        return {
            finishedAt: row.event_finished_at,
            standings: result.standings.length,
            incomplete: result.incomplete.length,
            witnessFlagged: flagged,
        };
    }

    /** Pure display-strip of an already-computed standings set. */
    static freeze(standings: EventStandings, finishedAt: string): FrozenEventResult {
        const strip = (rows: EventStandingRow[]) => rows.map(({
            display_name: _dn, avatar_hash: _ah, avatar_url: _au, ...rest
        }) => rest);
        return {
            v: 1,
            finishedAt,
            aggregateMethod: standings.aggregateMethod,
            checkinRequired: standings.checkinRequired,
            roundNumbers: standings.roundNumbers,
            columns: standings.columns,
            bestN: standings.bestN,
            minTables: standings.minTables,
            pointsTop: standings.pointsTop,
            tieBreak: standings.tieBreak,
            standings: strip(standings.standings),
            incomplete: strip(standings.incomplete),
        };
    }
}
