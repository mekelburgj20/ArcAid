import { v4 as uuidv4 } from 'uuid';
import { getDatabase } from '../database/database.js';
import { IdentityLinkService } from './IdentityLinkService.js';
import { formerlyNamedSql } from '../utils/catalogueNameSql.js';
import { applyLibraryDefaults } from '../utils/gameLibraryDefaults.js';
import { logInfo, logWarn } from '../utils/logger.js';
import { settleRoomRatings } from '../utils/ratingTarget.js';
import type { EventAggregateMethod, EventTieBreak } from '../types/index.js';
import { catalogueLinkFor } from './CatalogueEntryResolver.js';

/**
 * Live Event format — write side (v2.135.0, ADR 0017).
 *
 * An "event" tournament is time-boxed: N rounds, each its own `games` row
 * pre-created with `status='SCHEDULED'`, each with a wall-clock window. The
 * per-minute `EventScheduler` flips them ACTIVE and COMPLETED; the
 * `EventSubmissionGate` refuses scores outside their windows; `EventResultService`
 * reads the standings back out.
 *
 * Events register NO cron. Their `cadence` is `{"timezone": tz}` only, which
 * `Scheduler.scheduleTournament` already treats as "no cadence configured" and
 * skips — so `runMaintenance` / `processSlotMaintenance` / `TimeoutManager`
 * never touch an event. That is load-bearing: those paths would rotate the
 * rounds out from under the schedule.
 */

export type EventConfigErrorCode =
    | 'NO_ROUNDS'
    | 'TOO_MANY_ROUNDS'
    | 'DUPLICATE_ROUND_NO'
    | 'INVALID_ROUND_WINDOW'
    | 'ROUNDS_OVERLAP'
    | 'CHECKIN_AFTER_START'
    | 'ROUND_LOCKED'
    | 'GAME_NAME_IN_ROTATION'
    | 'TOO_MANY_TABLES'
    | 'DUPLICATE_TABLE'
    | 'ROUND_WINDOW_MISMATCH';

export class EventConfigError extends Error {
    constructor(public code: EventConfigErrorCode, message: string) {
        super(message);
        this.name = 'EventConfigError';
    }
}

/** Hard ceiling on rounds per event — a sanity bound, not a product limit. */
export const MAX_EVENT_ROUNDS = 12;
/** A21: tables in one round, and in the whole event. Sanity bounds too. */
export const MAX_TABLES_PER_ROUND = 20;
export const MAX_EVENT_TABLES = 60;

/**
 * ONE TABLE of a round (A21). A round with several tables is several inputs
 * with the same `roundNo` and the same window; each becomes its own `games`
 * row, so every per-game reader (boards, the gate, Witness, AtGames) works on
 * a table exactly as it did on a one-table round.
 */
export interface EventRoundInput {
    roundNo: number;
    gameName: string;
    /**
     * v2.339.0: the catalogue game the host chose. Read only while it is an
     * approved row of that name; it outranks the chain (`roundCatalogueId`).
     */
    globalGameId?: string | null | undefined;
    /** ISO UTC. */
    scheduledStartAt: string;
    scheduledEndAt: string;
}

export interface EventConfigInput {
    rounds: EventRoundInput[];
    /** NULL/undefined = check-in is open from creation. */
    checkinOpensAt?: string | null;
    checkinRequired?: boolean;
    aggregateMethod?: EventAggregateMethod;
    minElapsedSec?: number | null;
    endGraceSec?: number;
    /** A21: tables that count toward a player's total; null = all. */
    bestN?: number | null;
    /** A21, Average Rank: tables needed to be ranked; null = all. */
    minTables?: number | null;
    /** A21, Countdown: points for 1st; null = 100. */
    pointsTop?: number | null;
    tieBreak?: EventTieBreak;
}

export interface EventRoundRow {
    id: string;
    tournament_id: string;
    game_room_id: string | null;
    name: string;
    status: string;
    round_no: number;
    scheduled_start_at: string;
    scheduled_end_at: string;
    start_date: string | null;
    end_date: string | null;
    iscored_id: string | null;
    /** The catalogue game the table is linked to; null = not settled. */
    global_game_id: string | null;
}

export interface EventTournamentRow {
    id: string;
    name: string;
    type: string;
    game_room_id: string | null;
    format: string;
    is_active: number;
    start_date: string | null;
    end_date: string | null;
    checkin_opens_at: string | null;
    checkin_required: number;
    aggregate_method: EventAggregateMethod;
    /** A21 (migration 271): NULL on every event saved before. */
    event_best_n?: number | null;
    event_min_tables?: number | null;
    event_points_top?: number | null;
    event_tie_break?: string | null;
    min_elapsed_sec: number | null;
    end_grace_sec: number | null;
    checkin_announced_at: string | null;
    event_finished_at: string | null;
    event_result: string | null;
    discord_channel_id: string | null;
    /** v2.226.0 (E16) — raw per-kind announcement overrides (parseTournamentAnnounceRoutes). */
    discord_announce_routes?: string | null;
    /** v2.136.0 (ADR 0018) — non-null identifies a room-less Throwdown. */
    throwdown_code?: string | null;
    rematch_of_tournament_id?: string | null;
    created_by_user_id?: string | null;
    /**
     * v2.169.0 (W20) — 'prevent' (default): a score whose witness verdict is
     * `flagged` does not count; 'flag': it counts with the badge. Read through
     * `normalizeWitnessFlagMode`, so a missing value is 'prevent'.
     */
    witness_flag_mode?: string | null;
}

export type EventState =
    | 'upcoming'        // before check-in opens
    | 'checkin'         // check-in open, round 1 not started
    | 'live'            // inside a round window
    | 'between_rounds'  // a round has ended, another is still to come
    | 'finished'
    | 'cancelled';

export interface ParticipantRow {
    tournament_id: string;
    user_id: string;
    checked_in_at: string;
    source: 'checkin' | 'qualifier' | 'admin';
    added_by: string | null;
}

/** W39 — a self check-in to an invite-only event by someone not on its roster. */
export class NotOnRosterError extends Error {
    readonly code = 'NOT_ON_ROSTER';
    constructor(public eventName: string) {
        super(`"${eventName}" is invite-only and you are not on its roster.`);
        this.name = 'NotOnRosterError';
    }
}

export class EventService {
    /** The event tournament row, or null when `id` is a rotation tournament / missing. */
    static async getEvent(tournamentId: string): Promise<EventTournamentRow | null> {
        const db = await getDatabase();
        const row = await db.get<EventTournamentRow>(
            `SELECT * FROM tournaments WHERE id = ? AND format = 'event'`,
            tournamentId,
        );
        if (!row) return null;
        // W39 — never let the invite code (a secret) ride out on a public event payload.
        const { invite_code: _inviteCode, ...rest } = row as EventTournamentRow & { invite_code?: string | null };
        return rest as EventTournamentRow;
    }

    /**
     * Round TABLES in schedule order: one row per table (A21), by round number,
     * then in the order the tables were added (rowid). Empty for a rotation
     * tournament. Group them with `groupRounds` where a round is meant.
     */
    static async getRounds(tournamentId: string): Promise<EventRoundRow[]> {
        const db = await getDatabase();
        return db.all<EventRoundRow[]>(
            `SELECT id, tournament_id, game_room_id, name, status, round_no,
                    scheduled_start_at, scheduled_end_at, start_date, end_date, iscored_id, global_game_id
               FROM games
              WHERE tournament_id = ? AND round_no IS NOT NULL
              ORDER BY round_no ASC, rowid ASC`,
            tournamentId,
        );
    }

    /**
     * The tables grouped into rounds, in round order (A21). Every table of a
     * round shares its window, so `tables[0]`'s window is the round's.
     */
    static groupRounds<T extends { round_no: number }>(tables: T[]): Array<{ roundNo: number; tables: T[] }> {
        const out: Array<{ roundNo: number; tables: T[] }> = [];
        for (const table of tables) {
            const last = out[out.length - 1];
            if (last && last.roundNo === table.round_no) last.tables.push(table);
            else out.push({ roundNo: table.round_no, tables: [table] });
        }
        return out;
    }

    /** How many ROUNDS (not tables) these round rows hold. */
    static roundCount(tables: Array<{ round_no: number }>): number {
        return new Set(tables.map(t => t.round_no)).size;
    }

    /**
     * Create or replace an event's configuration + rounds.
     *
     * Editing rules, in the order they are enforced:
     *   - a round that has already STARTED (ACTIVE) or ENDED (COMPLETED) is
     *     immutable — `ROUND_LOCKED`. Rewriting the window of a live round
     *     would retroactively invalidate scores the gate has already accepted.
     *   - a round removed from the input is deleted ONLY while SCHEDULED.
     *   - `tournaments.start_date/end_date` are kept as MIN/MAX of the rounds.
     *
     * Each input is one TABLE of a round (A21). Tables are upserted by
     * `(round_no, table name)`, a renamed table taking over a leftover row of
     * its round (`planRoundWrites`), so an admin editing an upcoming round
     * keeps its `games.id` — and therefore its scores.
     */
    static async createOrUpdateEvent(tournamentId: string, config: EventConfigInput): Promise<EventRoundRow[]> {
        const db = await getDatabase();
        const tournament = await db.get<{ id: string; game_room_id: string | null; name: string; event_finished_at: string | null }>(
            'SELECT id, game_room_id, name, event_finished_at FROM tournaments WHERE id = ?', tournamentId,
        );
        if (!tournament) throw new EventConfigError('NO_ROUNDS', `Tournament ${tournamentId} not found`);

        const rounds = EventService.validateRounds(config);
        await EventService.assertNoRotationNameClash(tournament.game_room_id, tournamentId, rounds);

        // Locked-round guard runs BEFORE any write (inside the plan) so a
        // rejected save changes nothing at all.
        const existing = await EventService.getRounds(tournamentId);
        const plan = EventService.planRoundWrites(existing, rounds);

        await db.exec('BEGIN TRANSACTION');
        try {
            for (const id of plan.deletes) {
                await db.run('DELETE FROM games WHERE id = ? AND status = ?', id, 'SCHEDULED');
            }

            for (const { prior, input } of plan.updates) {
                await db.run(
                    `UPDATE games SET name = ?, scheduled_start_at = ?, scheduled_end_at = ?, game_room_id = ?
                      WHERE id = ? AND status = 'SCHEDULED'`,
                    input.gameName, input.scheduledStartAt, input.scheduledEndAt,
                    tournament.game_room_id, prior.id,
                );
                // C23.4: link first (the one chain), so the defaults read the new game's row.
                // C23.4.3: a name the chain cannot settle keeps the link the round has
                // (a person chose it), as long as it is still the same game.
                const sameGame = prior.name.toLowerCase() === input.gameName.toLowerCase();
                await db.run(
                    `UPDATE games SET global_game_id = COALESCE(?, CASE WHEN ? THEN global_game_id END) WHERE id = ?`,
                    await roundCatalogueId(db, input, tournamentId, tournament.game_room_id), sameGame ? 1 : 0, prior.id,
                );
                if (!sameGame) {
                    await applyLibraryDefaults(db, tournament.game_room_id, prior.id, input.gameName);
                }
            }

            for (const input of plan.inserts) {
                const gameId = uuidv4();
                await db.run(
                    `INSERT INTO games (id, tournament_id, name, status, game_room_id, round_no, scheduled_start_at, scheduled_end_at)
                     VALUES (?, ?, ?, 'SCHEDULED', ?, ?, ?, ?)`,
                    gameId, tournamentId, input.gameName, tournament.game_room_id,
                    input.roundNo, input.scheduledStartAt, input.scheduledEndAt,
                );
                // v2.233.0 (A34): the round names its catalogue game, so the Global
                // Scoreboard fan-out reads the id instead of re-matching the name.
                // C23.4: the one chain, and before the defaults that read it.
                await db.run('UPDATE games SET global_game_id = ? WHERE id = ?', await roundCatalogueId(db, input, tournamentId, tournament.game_room_id), gameId);
                await applyLibraryDefaults(db, tournament.game_room_id, gameId, input.gameName);
            }

            await db.run(
                `UPDATE tournaments
                    SET format = 'event',
                        start_date = ?, end_date = ?,
                        checkin_opens_at = ?, checkin_required = ?,
                        aggregate_method = ?, min_elapsed_sec = ?, end_grace_sec = COALESCE(?, end_grace_sec),
                        event_best_n = ?, event_min_tables = ?, event_points_top = ?, event_tie_break = ?
                  WHERE id = ?`,
                rounds[0]!.scheduledStartAt,
                // The latest end, not the last input's: every table of the last
                // round shares its end, but say what is meant.
                rounds.reduce((max, r) => (Date.parse(r.scheduledEndAt) > Date.parse(max) ? r.scheduledEndAt : max), rounds[0]!.scheduledEndAt),
                config.checkinOpensAt ?? null,
                config.checkinRequired === false ? 0 : 1,
                config.aggregateMethod ?? 'best',
                config.minElapsedSec ?? null,
                config.endGraceSec ?? null,
                config.bestN ?? null,
                config.minTables ?? null,
                config.pointsTop ?? null,
                config.tieBreak === 'best_finish' ? 'best_finish' : null,
                tournamentId,
            );
            await db.exec('COMMIT');
        } catch (error) {
            await db.exec('ROLLBACK');
            throw error;
        }

        // C23.4.2: ratings the room had under a round's name go with its link.
        for (const { gameName } of rounds) {
            await settleRoomRatings(db, { roomId: tournament.game_room_id, gameName })
                .catch(err => logWarn(`Event ${tournamentId}: moving the ratings of "${gameName}" failed (they move when next read):`, err));
        }

        logInfo(`Event '${tournament.name}' (${tournamentId}) saved with ${EventService.roundCount(rounds.map(r => ({ round_no: r.roundNo })))} round(s), ${rounds.length} table(s).`);
        // v2.140.0 — saving a round whose window is still ahead REOPENS a
        // finished event. An event created with its only round already in the
        // past marks itself finished within the minute, after which adding a
        // future round did nothing, silently — the scheduler only looks at
        // active events (owner hit this on the first live test, 2026-08-25).
        // The frozen result is cleared because finishing recomputes it from
        // score_history anyway, so nothing is lost; earlier rounds' scores are
        // still there and the new final result will include them.
        if (tournament.event_finished_at) {
            const nowMs = Date.now();
            const hasFutureRound = rounds.some(r => Date.parse(r.scheduledEndAt) > nowMs);
            if (hasFutureRound) {
                await db.run(
                    `UPDATE tournaments SET event_finished_at = NULL, event_result = NULL, is_active = 1
                      WHERE id = ? AND event_finished_at IS NOT NULL`,
                    tournamentId,
                );
            }
        }

        return EventService.getRounds(tournamentId);
    }

    /**
     * What a save writes, decided before anything is written (A21).
     *
     * A round that has STARTED or ENDED is immutable: its tables, names and
     * window must come back exactly as stored, or the save is `ROUND_LOCKED`
     * (rewriting a live round would retroactively invalidate scores the gate
     * already accepted). A round that has not started is free: each input table
     * keeps the row of the same name in that round, a renamed table takes over
     * a leftover row (so a one-table round renamed keeps its `games.id`, as it
     * always did), leftover rows go and new tables are added.
     */
    static planRoundWrites(
        existing: EventRoundRow[],
        inputs: EventRoundInput[],
    ): { deletes: string[]; updates: Array<{ prior: EventRoundRow; input: EventRoundInput }>; inserts: EventRoundInput[] } {
        const deletes: string[] = [];
        const updates: Array<{ prior: EventRoundRow; input: EventRoundInput }> = [];
        const inserts: EventRoundInput[] = [];
        const inputsByRound = new Map<number, EventRoundInput[]>();
        for (const input of inputs) inputsByRound.set(input.roundNo, [...(inputsByRound.get(input.roundNo) ?? []), input]);
        const existingByRound = new Map(EventService.groupRounds(existing).map(r => [r.roundNo, r.tables]));
        const lockedWord = (rows: EventRoundRow[]) =>
            (rows.some(r => r.status === 'ACTIVE') ? 'started' : 'finished');

        for (const [roundNo, rows] of existingByRound) {
            const wanted = inputsByRound.get(roundNo);
            const started = rows.some(r => r.status !== 'SCHEDULED');
            if (!wanted) {
                if (started) {
                    throw new EventConfigError('ROUND_LOCKED',
                        `Round ${roundNo} has already ${lockedWord(rows)} and can no longer be removed.`);
                }
                deletes.push(...rows.map(r => r.id));
                continue;
            }
            if (started) {
                const names = (list: string[]) => list.map(n => n.toLowerCase()).sort().join('\n');
                const unchanged = names(rows.map(r => r.name)) === names(wanted.map(w => w.gameName))
                    && wanted.every(w => w.scheduledStartAt === rows[0]!.scheduled_start_at
                        && w.scheduledEndAt === rows[0]!.scheduled_end_at);
                if (!unchanged) {
                    throw new EventConfigError('ROUND_LOCKED',
                        `Round ${roundNo} has already ${lockedWord(rows)} and can no longer be changed.`);
                }
                continue;
            }
            const free = [...rows];
            const unmatched: EventRoundInput[] = [];
            for (const input of wanted) {
                const i = free.findIndex(r => r.name.toLowerCase() === input.gameName.toLowerCase());
                if (i >= 0) updates.push({ prior: free.splice(i, 1)[0]!, input });
                else unmatched.push(input);
            }
            for (const input of unmatched) {
                const prior = free.shift();
                if (prior) updates.push({ prior, input });
                else inserts.push(input);
            }
            deletes.push(...free.map(r => r.id));
        }
        for (const [roundNo, wanted] of inputsByRound) {
            if (!existingByRound.has(roundNo)) inserts.push(...wanted);
        }
        return { deletes, updates, inserts };
    }

    /**
     * Holds every round to a catalogue game (v2.233.0, A34; owner 2026-11-08:
     * block a name the catalogue does not have).
     *
     * A typed name that matches no approved `global_games` row joins nothing:
     * not the Global Scoreboard, not AtGames, not later history under the
     * right name ("Arkanoid" vs AtGames' "Arkanoid (Pinball)"). Matching names
     * are rewritten to the catalogue's own spelling. A round keeping the name
     * it already has is exempt, so an event saved before this rule (or a round
     * already played) can still be edited.
     *
     * v2.339.0 (owner 2026-12-26): `shared` lists the tables whose name several
     * catalogue games hold when nothing says which: no `globalGameId` from the
     * host, no link the table already has, and a tie on the one chain. The
     * routes refuse those and ask, because an unlinked table shows no art, and
     * its scores cannot reach the Global Scoreboard. A round that has started
     * is not asked about (its tables are fixed).
     *
     * Called by the admin save routes BEFORE anything is written. Not inside
     * createOrUpdateEvent: Throwdowns and tests save rounds through that too.
     */
    static async checkRoundGames(
        tournamentId: string | null,
        rounds: EventRoundInput[],
        roomId: string | null = null,
    ): Promise<{ rounds: EventRoundInput[]; missing: string[]; shared: Array<{ roundNo: number; gameName: string }> }> {
        const db = await getDatabase();
        const existing = tournamentId ? await EventService.getRounds(tournamentId) : [];
        // A21: a round holds several tables, so "the name it already has" is a
        // (round, table name) pair.
        const kept = new Map(existing.map(r => [`${r.round_no}\n${r.name.toLowerCase()}`, r]));
        const started = new Set(existing.filter(r => r.status !== 'SCHEDULED').map(r => r.round_no));
        const shared: Array<{ roundNo: number; gameName: string }> = [];
        const ask = async (round: EventRoundInput, link: string | null) => {
            if (link || started.has(round.roundNo) || await chosenRow(db, round)) return;
            if (await catalogueLinkFor({ name: round.gameName, tournamentId, roomId }, db) === 'tie') {
                shared.push({ roundNo: round.roundNo, gameName: round.gameName });
            }
        };
        const missing: string[] = [];
        const out: EventRoundInput[] = [];
        for (const round of rounds) {
            const name = (round.gameName ?? '').trim();
            const prior = kept.get(`${round.roundNo}\n${name.toLowerCase()}`);
            if (prior) { await ask(round, prior.global_game_id); out.push(round); continue; }
            const hit = name
                ? await db.get<{ name: string }>(
                    `SELECT name FROM global_games WHERE status = 'approved' AND LOWER(name) = LOWER(?) LIMIT 1`, name,
                )
                : undefined;
            if (hit) {
                const named = { ...round, gameName: hit.name };
                await ask(named, null);
                out.push(named);
            } else { if (name) missing.push(name); out.push(round); }
        }
        return { rounds: out, missing: [...new Set(missing)], shared };
    }

    /**
     * Shape + ordering validation. Returns the rounds sorted by `roundNo`,
     * which is also guaranteed to be chronological order.
     */
    private static validateRounds(config: EventConfigInput): EventRoundInput[] {
        // Stable sort: a round's tables keep the order they were listed in.
        const tables = [...(config.rounds ?? [])].sort((a, b) => a.roundNo - b.roundNo);
        if (tables.length === 0) throw new EventConfigError('NO_ROUNDS', 'An event needs at least one round.');
        if (tables.length > MAX_EVENT_TABLES) {
            throw new EventConfigError('TOO_MANY_TABLES', `An event can have at most ${MAX_EVENT_TABLES} tables in all.`);
        }
        const rounds = EventService.groupRounds(tables.map(t => ({ ...t, round_no: t.roundNo })));
        if (rounds.length > MAX_EVENT_ROUNDS) {
            throw new EventConfigError('TOO_MANY_ROUNDS', `An event can have at most ${MAX_EVENT_ROUNDS} rounds.`);
        }

        // A21: a round is one window, holding up to MAX_TABLES_PER_ROUND
        // different tables. Two entries of one table in a round would be one
        // board twice: the gate finds a round's table by its name.
        for (const { roundNo, tables: list } of rounds) {
            if (list.length > MAX_TABLES_PER_ROUND) {
                throw new EventConfigError('TOO_MANY_TABLES', `Round ${roundNo} can have at most ${MAX_TABLES_PER_ROUND} tables.`);
            }
            const names = new Set<string>();
            for (const r of list) {
                const start = Date.parse(r.scheduledStartAt);
                const end = Date.parse(r.scheduledEndAt);
                if (!r.gameName?.trim() || Number.isNaN(start) || Number.isNaN(end) || end <= start) {
                    throw new EventConfigError('INVALID_ROUND_WINDOW',
                        `Round ${roundNo} needs a game for each table and an end time after its start time.`);
                }
                if (start !== Date.parse(list[0]!.scheduledStartAt) || end !== Date.parse(list[0]!.scheduledEndAt)) {
                    throw new EventConfigError('ROUND_WINDOW_MISMATCH',
                        `Every table in round ${roundNo} must share the round's start and end time.`);
                }
                const key = r.gameName.trim().toLowerCase();
                if (names.has(key)) {
                    throw new EventConfigError('DUPLICATE_TABLE', `"${r.gameName.trim()}" is listed twice in round ${roundNo}.`);
                }
                names.add(key);
            }
        }

        // Rounds must not overlap AND must run in round-number order — a
        // "Round 2" scheduled before Round 1 would make the standings' per-round
        // columns read backwards and break the "check-in closes at round 1
        // start" rule.
        for (let i = 1; i < rounds.length; i++) {
            const prev = rounds[i - 1]!.tables[0]!;
            const cur = rounds[i]!.tables[0]!;
            if (Date.parse(cur.scheduledStartAt) < Date.parse(prev.scheduledEndAt)) {
                throw new EventConfigError('ROUNDS_OVERLAP',
                    `Round ${cur.roundNo} starts before round ${prev.roundNo} ends.`);
            }
        }

        if (config.checkinOpensAt) {
            const opens = Date.parse(config.checkinOpensAt);
            if (Number.isNaN(opens) || opens >= Date.parse(tables[0]!.scheduledStartAt)) {
                throw new EventConfigError('CHECKIN_AFTER_START',
                    'Check-in must open before round 1 starts (it closes when round 1 starts).');
            }
        }
        return tables;
    }

    /**
     * A round's game name must not collide with a game that a ROTATION
     * tournament in the same room currently has ACTIVE.
     *
     * Both the submission gate and `ScoreHistoryService.log`'s tournament
     * auto-resolve key on `(room, LOWER(game name))`; with the same name live in
     * both formats there is no way to tell which competition a score belongs to.
     * Caught at save time, where the admin can just rename or reschedule.
     */
    private static async assertNoRotationNameClash(
        gameRoomId: string | null, tournamentId: string, rounds: EventRoundInput[],
    ): Promise<void> {
        if (!gameRoomId) return;
        const db = await getDatabase();
        for (const r of rounds) {
            const clash = await db.get<{ tname: string }>(
                `SELECT t.name AS tname
                   FROM games g JOIN tournaments t ON t.id = g.tournament_id
                  WHERE t.game_room_id = ? AND t.id != ? AND COALESCE(t.format, 'rotation') = 'rotation'
                    AND g.status = 'ACTIVE' AND LOWER(g.name) = LOWER(?)
                  LIMIT 1`,
                gameRoomId, tournamentId, r.gameName,
            );
            if (clash) {
                throw new EventConfigError('GAME_NAME_IN_ROTATION',
                    `"${r.gameName}" is currently active in "${clash.tname}". Scores could not be attributed to the right competition — finish or rename that game first, or pick a different table for round ${r.roundNo}.`);
            }
        }
    }

    /**
     * Where the event is right now. Derived from the SCHEDULE (not from the
     * rounds' statuses) so the answer is honest even when the per-minute tick
     * is a few seconds behind the clock.
     */
    static async getState(tournamentId: string, now: Date = new Date()): Promise<EventState | null> {
        const event = await EventService.getEvent(tournamentId);
        if (!event) return null;
        const rounds = await EventService.getRounds(tournamentId);
        return EventService.deriveState(event, rounds, now);
    }

    static deriveState(event: EventTournamentRow, rounds: EventRoundRow[], now: Date): EventState {
        if (event.event_finished_at) return 'finished';
        if (event.is_active === 0) return 'cancelled';
        if (rounds.length === 0) return 'upcoming';

        const t = now.getTime();
        if (event.checkin_opens_at && t < Date.parse(event.checkin_opens_at)) return 'upcoming';

        const first = rounds[0]!;
        if (t < Date.parse(first.scheduled_start_at)) return 'checkin';

        for (const r of rounds) {
            if (t >= Date.parse(r.scheduled_start_at) && t < Date.parse(r.scheduled_end_at)) return 'live';
        }
        const last = rounds[rounds.length - 1]!;
        if (t >= Date.parse(last.scheduled_end_at)) return 'finished';
        return 'between_rounds';
    }

    // --- Participants (the check-in roster) -------------------------------

    /**
     * Every participant lookup and write goes through the CANONICAL identity.
     * A player who checks in on the web with Google and submits from Discord is
     * one person; without this they would be two rows and the second submit
     * would be refused as not-checked-in.
     */
    static async canonicalId(userId: string): Promise<string> {
        return IdentityLinkService.resolveCanonical(userId);
    }

    static async listParticipants(tournamentId: string): Promise<ParticipantRow[]> {
        const db = await getDatabase();
        return db.all<ParticipantRow[]>(
            `SELECT tournament_id, user_id, checked_in_at, source, added_by
               FROM tournament_participants WHERE tournament_id = ? ORDER BY checked_in_at ASC`,
            tournamentId,
        );
    }

    static async isParticipant(tournamentId: string, userId: string): Promise<ParticipantRow | null> {
        const db = await getDatabase();
        const canonical = await EventService.canonicalId(userId);
        const row = await db.get<ParticipantRow>(
            `SELECT tournament_id, user_id, checked_in_at, source, added_by
               FROM tournament_participants WHERE tournament_id = ? AND user_id = ?`,
            tournamentId, canonical,
        );
        return row ?? null;
    }

    /**
     * Idempotent: checking in twice keeps the FIRST `checked_in_at`, because
     * that timestamp is what the late-check-in guard compares against round 1's
     * start. An `admin` add upgrades an existing row's source (the admin path
     * deliberately bypasses the late guard — that IS the straggler mechanism).
     */
    static async checkIn(
        tournamentId: string, userId: string,
        source: ParticipantRow['source'] = 'checkin', addedBy?: string | null,
    ): Promise<ParticipantRow> {
        const db = await getDatabase();
        const canonical = await EventService.canonicalId(userId);
        // W39 (ADR 0033 §6) — an invite-only event: a self check-in needs a
        // roster spot (checking in is not a way in), while the host's add IS
        // a way in, so it puts the player on the roster too.
        const { TournamentEntryService } = await import('./TournamentEntryService.js');
        const entry = await TournamentEntryService.getConfig(tournamentId);
        if (entry?.mode === 'invited') {
            if (source === 'admin') {
                await TournamentEntryService.addToRoster(tournamentId, canonical, 'host', addedBy ?? null);
            } else if (!await TournamentEntryService.isOnRoster(tournamentId, canonical)) {
                throw new NotOnRosterError(entry.name);
            }
        }
        await db.run(
            `INSERT INTO tournament_participants (tournament_id, user_id, checked_in_at, source, added_by)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(tournament_id, user_id) DO UPDATE SET
                source = CASE WHEN excluded.source = 'admin' THEN 'admin' ELSE tournament_participants.source END,
                added_by = COALESCE(excluded.added_by, tournament_participants.added_by)`,
            tournamentId, canonical, new Date().toISOString(), source, addedBy ?? null,
        );
        const row = await EventService.isParticipant(tournamentId, canonical);
        if (!row) throw new Error(`Check-in write for ${canonical} on ${tournamentId} did not persist`);
        return row;
    }

    static async withdraw(tournamentId: string, userId: string): Promise<boolean> {
        const db = await getDatabase();
        const canonical = await EventService.canonicalId(userId);
        const res = await db.run(
            'DELETE FROM tournament_participants WHERE tournament_id = ? AND user_id = ?',
            tournamentId, canonical,
        ) as { changes?: number };
        if (res.changes) logInfo(`Participant ${canonical} withdrew from event ${tournamentId}.`);
        return !!res.changes;
    }

    static async participantCount(tournamentId: string): Promise<number> {
        const db = await getDatabase();
        const row = await db.get<{ n: number }>(
            'SELECT COUNT(*) AS n FROM tournament_participants WHERE tournament_id = ?', tournamentId,
        );
        return row?.n ?? 0;
    }
}

type LinkDb = Parameters<typeof catalogueLinkFor>[1];

/** The host's own choice of catalogue game, while it is an approved row of the table's name. */
async function chosenRow(dbIn: LinkDb, input: EventRoundInput): Promise<string | null> {
    if (!input.globalGameId) return null;
    const db = dbIn ?? await getDatabase();
    const row = await db.get<{ id: string }>(
        `SELECT gg.id FROM global_games gg
          WHERE gg.id = ? AND gg.status = 'approved' AND (LOWER(gg.name) = LOWER(?) OR ${formerlyNamedSql('gg')})`,
        input.globalGameId, input.gameName.trim(), input.gameName.trim(),
    );
    return row?.id ?? null;
}

/** C23.4: a round's catalogue row: the host's choice, else the one chain; a tie or no row links nothing. */
async function roundCatalogueId(
    db: LinkDb,
    input: EventRoundInput, tournamentId: string, roomId: string | null,
): Promise<string | null> {
    const chosen = await chosenRow(db, input);
    if (chosen) return chosen;
    const link = await catalogueLinkFor({ name: input.gameName, tournamentId, roomId }, db);
    return link && link !== 'tie' ? link.id : null;
}
