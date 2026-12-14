import { v4 as uuidv4 } from 'uuid';
import { getDatabase } from '../database/database.js';
import { IdentityLinkService } from './IdentityLinkService.js';
import { applyLibraryDefaults } from '../utils/gameLibraryDefaults.js';
import { logInfo, logWarn } from '../utils/logger.js';
import { settleRoomRatings } from '../utils/ratingTarget.js';
import type { EventAggregateMethod } from '../types/index.js';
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
    | 'GAME_NAME_IN_ROTATION';

export class EventConfigError extends Error {
    constructor(public code: EventConfigErrorCode, message: string) {
        super(message);
        this.name = 'EventConfigError';
    }
}

/** Hard ceiling on rounds per event — a sanity bound, not a product limit. */
export const MAX_EVENT_ROUNDS = 12;

export interface EventRoundInput {
    roundNo: number;
    gameName: string;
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

    /** Rounds in schedule order. Empty for a rotation tournament. */
    static async getRounds(tournamentId: string): Promise<EventRoundRow[]> {
        const db = await getDatabase();
        return db.all<EventRoundRow[]>(
            `SELECT id, tournament_id, game_room_id, name, status, round_no,
                    scheduled_start_at, scheduled_end_at, start_date, end_date, iscored_id
               FROM games
              WHERE tournament_id = ? AND round_no IS NOT NULL
              ORDER BY round_no ASC`,
            tournamentId,
        );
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
     * Rounds are upserted by `(tournament_id, round_no)`, so an admin editing
     * an upcoming round keeps its `games.id` — and therefore its scores.
     */
    static async createOrUpdateEvent(tournamentId: string, config: EventConfigInput): Promise<EventRoundRow[]> {
        const db = await getDatabase();
        const tournament = await db.get<{ id: string; game_room_id: string | null; name: string; event_finished_at: string | null }>(
            'SELECT id, game_room_id, name, event_finished_at FROM tournaments WHERE id = ?', tournamentId,
        );
        if (!tournament) throw new EventConfigError('NO_ROUNDS', `Tournament ${tournamentId} not found`);

        const rounds = EventService.validateRounds(config);
        await EventService.assertNoRotationNameClash(tournament.game_room_id, tournamentId, rounds);

        const existing = await EventService.getRounds(tournamentId);
        const byRoundNo = new Map(existing.map(r => [r.round_no, r]));
        const keptRoundNos = new Set(rounds.map(r => r.roundNo));

        // Locked-round guard runs BEFORE any write so a rejected save changes
        // nothing at all.
        for (const input of rounds) {
            const prior = byRoundNo.get(input.roundNo);
            if (!prior || prior.status === 'SCHEDULED') continue;
            const changed = prior.name.toLowerCase() !== input.gameName.toLowerCase()
                || prior.scheduled_start_at !== input.scheduledStartAt
                || prior.scheduled_end_at !== input.scheduledEndAt;
            if (changed) {
                throw new EventConfigError('ROUND_LOCKED',
                    `Round ${input.roundNo} has already ${prior.status === 'ACTIVE' ? 'started' : 'finished'} and can no longer be changed.`);
            }
        }
        for (const prior of existing) {
            if (keptRoundNos.has(prior.round_no)) continue;
            if (prior.status !== 'SCHEDULED') {
                throw new EventConfigError('ROUND_LOCKED',
                    `Round ${prior.round_no} has already ${prior.status === 'ACTIVE' ? 'started' : 'finished'} and can no longer be removed.`);
            }
        }

        await db.exec('BEGIN TRANSACTION');
        try {
            for (const prior of existing) {
                if (!keptRoundNos.has(prior.round_no)) {
                    await db.run('DELETE FROM games WHERE id = ? AND status = ?', prior.id, 'SCHEDULED');
                }
            }

            for (const input of rounds) {
                const prior = byRoundNo.get(input.roundNo);
                if (prior) {
                    if (prior.status === 'SCHEDULED') {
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
                            await roundCatalogueId(db, input.gameName, tournamentId, tournament.game_room_id), sameGame ? 1 : 0, prior.id,
                        );
                        if (!sameGame) {
                            await applyLibraryDefaults(db, tournament.game_room_id, prior.id, input.gameName);
                        }
                    }
                    continue;
                }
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
                await db.run('UPDATE games SET global_game_id = ? WHERE id = ?', await roundCatalogueId(db, input.gameName, tournamentId, tournament.game_room_id), gameId);
                await applyLibraryDefaults(db, tournament.game_room_id, gameId, input.gameName);
            }

            await db.run(
                `UPDATE tournaments
                    SET format = 'event',
                        start_date = ?, end_date = ?,
                        checkin_opens_at = ?, checkin_required = ?,
                        aggregate_method = ?, min_elapsed_sec = ?, end_grace_sec = COALESCE(?, end_grace_sec)
                  WHERE id = ?`,
                rounds[0]!.scheduledStartAt,
                rounds[rounds.length - 1]!.scheduledEndAt,
                config.checkinOpensAt ?? null,
                config.checkinRequired === false ? 0 : 1,
                config.aggregateMethod ?? 'best',
                config.minElapsedSec ?? null,
                config.endGraceSec ?? null,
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

        logInfo(`Event '${tournament.name}' (${tournamentId}) saved with ${rounds.length} round(s).`);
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
     * Called by the admin save routes BEFORE anything is written. Not inside
     * createOrUpdateEvent: Throwdowns and tests save rounds through that too.
     */
    static async checkRoundGames(
        tournamentId: string | null,
        rounds: EventRoundInput[],
    ): Promise<{ rounds: EventRoundInput[]; missing: string[] }> {
        const db = await getDatabase();
        const existing = tournamentId ? await EventService.getRounds(tournamentId) : [];
        const priorName = new Map(existing.map(r => [r.round_no, r.name.toLowerCase()]));
        const missing: string[] = [];
        const out: EventRoundInput[] = [];
        for (const round of rounds) {
            const name = (round.gameName ?? '').trim();
            if (priorName.get(round.roundNo) === name.toLowerCase()) { out.push(round); continue; }
            const hit = name
                ? await db.get<{ name: string }>(
                    `SELECT name FROM global_games WHERE status = 'approved' AND LOWER(name) = LOWER(?) LIMIT 1`, name,
                )
                : undefined;
            if (hit) out.push({ ...round, gameName: hit.name });
            else { if (name) missing.push(name); out.push(round); }
        }
        return { rounds: out, missing: [...new Set(missing)] };
    }

    /**
     * Shape + ordering validation. Returns the rounds sorted by `roundNo`,
     * which is also guaranteed to be chronological order.
     */
    private static validateRounds(config: EventConfigInput): EventRoundInput[] {
        const rounds = [...(config.rounds ?? [])].sort((a, b) => a.roundNo - b.roundNo);
        if (rounds.length === 0) throw new EventConfigError('NO_ROUNDS', 'An event needs at least one round.');
        if (rounds.length > MAX_EVENT_ROUNDS) {
            throw new EventConfigError('TOO_MANY_ROUNDS', `An event can have at most ${MAX_EVENT_ROUNDS} rounds.`);
        }

        const seen = new Set<number>();
        for (const r of rounds) {
            if (seen.has(r.roundNo)) throw new EventConfigError('DUPLICATE_ROUND_NO', `Round ${r.roundNo} is listed twice.`);
            seen.add(r.roundNo);
            const start = Date.parse(r.scheduledStartAt);
            const end = Date.parse(r.scheduledEndAt);
            if (!r.gameName?.trim() || Number.isNaN(start) || Number.isNaN(end) || end <= start) {
                throw new EventConfigError('INVALID_ROUND_WINDOW',
                    `Round ${r.roundNo} needs a game and an end time after its start time.`);
            }
        }

        // Rounds must not overlap AND must run in round-number order — a
        // "Round 2" scheduled before Round 1 would make the standings' per-round
        // columns read backwards and break the "check-in closes at round 1
        // start" rule.
        for (let i = 1; i < rounds.length; i++) {
            if (Date.parse(rounds[i]!.scheduledStartAt) < Date.parse(rounds[i - 1]!.scheduledEndAt)) {
                throw new EventConfigError('ROUNDS_OVERLAP',
                    `Round ${rounds[i]!.roundNo} starts before round ${rounds[i - 1]!.roundNo} ends.`);
            }
        }

        if (config.checkinOpensAt) {
            const opens = Date.parse(config.checkinOpensAt);
            if (Number.isNaN(opens) || opens >= Date.parse(rounds[0]!.scheduledStartAt)) {
                throw new EventConfigError('CHECKIN_AFTER_START',
                    'Check-in must open before round 1 starts (it closes when round 1 starts).');
            }
        }
        return rounds;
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

/** C23.4: a round's catalogue row through the one chain; a tie or no row links nothing. */
async function roundCatalogueId(
    db: Parameters<typeof catalogueLinkFor>[1],
    gameName: string, tournamentId: string, roomId: string | null,
): Promise<string | null> {
    const link = await catalogueLinkFor({ name: gameName, tournamentId, roomId }, db);
    return link && link !== 'tie' ? link.id : null;
}
