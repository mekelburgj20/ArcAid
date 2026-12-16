import { EmbedBuilder } from 'discord.js';
import { getDatabase } from '../database/database.js';
import { logInfo, logError, logWarn } from '../utils/logger.js';
import { sendChannelEmbed, resolveAnnouncementChannelId } from '../utils/discord.js';
import { eventPageUrl } from '../utils/publicLinks.js';
import { EventSlugService } from '../services/EventSlugService.js';
import { emitLeaderboardUpdated } from '../api/websocket.js';
import { applyLibraryDefaults } from '../utils/gameLibraryDefaults.js';
import { eventEndGraceSec } from '../services/EventSubmissionGate.js';
import { EventService, type EventRoundRow, type EventTournamentRow } from '../services/EventService.js';
import { ActivityLogService } from '../services/ActivityLogService.js';
import { escapeMd } from '../utils/runRecapText.js';

/**
 * Live Event clock (v2.135.0, ADR 0017).
 *
 * A per-minute tick, registered beside the picker-timeout checker in
 * `Scheduler.start()`. It is the ONLY thing that moves an event forward:
 * check-in opens, rounds flip ACTIVE, rounds close, the event freezes.
 *
 * ## Why it is safe to run at-least-once
 *
 * The tick is stateless — it reads the schedule from the DB every time — so
 * `Scheduler.reload()` (stop + start, fired whenever a tournament is saved)
 * costs nothing but a re-registration. More importantly a container restart
 * mid-tick must not double-announce or double-flip, so:
 *
 *   - every status flip is a guarded `UPDATE … WHERE status = <expected>` and
 *     acts only when `changes === 1`;
 *   - every announcement is guarded on an idempotency stamp
 *     (`checkin_announced_at`, `event_finished_at`) written in the same step.
 *
 * ## Why events carry no cron
 *
 * An event's `cadence` is `{"timezone": tz}` with no `cron`, which
 * `Scheduler.scheduleTournament` skips outright. That keeps `runMaintenance`,
 * `processSlotMaintenance` and `TimeoutManager` away from event rounds — they
 * would rotate, complete and re-pick the rounds out from under the schedule.
 */

/** Discord embed colour for event announcements — distinct from the four rotation colours. */
const EVENT_COLOR = 0xFF4D6D;

const MEDALS = ['🥇', '🥈', '🥉'];

/**
 * How often a live AtGames-linked event is read from AtGames: every tick
 * (v2.233.0; was 2 min in v2.231.0, too slow for people watching the board).
 */
export const ATGAMES_AUTO_PULL_INTERVAL_MS = 60_000;
/**
 * The per-minute tick does not land on the same millisecond each time; a tick
 * 59.97 s after the last read must still count as a minute, or reads slip to
 * every OTHER tick (the 2-minute interval read every 3 minutes in practice).
 */
export const ATGAMES_AUTO_PULL_SLACK_MS = 10_000;
/** After a failed read (bad password, AtGames down), wait this long before trying again. */
export const ATGAMES_AUTO_PULL_BACKOFF_MS = 15 * 60_000;

/**
 * Whether the clock should read this event from AtGames now.
 *
 * A round about to close always gets a read, even inside the backoff: the
 * round closes later in this same tick, the event can finish with it, and a
 * score left on AtGames after that would never be counted. Otherwise read
 * every interval, and back off after a failure so a wrong password is not
 * retried against AtGames every minute.
 */
export function atgamesPullDue(
    nowMs: number,
    closingThisTick: boolean,
    lastAttemptMs: number | undefined,
    lastFailed: boolean,
): boolean {
    if (closingThisTick) return true;
    if (lastAttemptMs === undefined) return true;
    const wait = lastFailed ? ATGAMES_AUTO_PULL_BACKOFF_MS : ATGAMES_AUTO_PULL_INTERVAL_MS;
    return nowMs - lastAttemptMs >= wait - ATGAMES_AUTO_PULL_SLACK_MS;
}

/** A21: rows of several events and rounds, as one list per (event, round), in first-seen order. */
function groupByRound<T extends { tournament_id: string; round_no: number }>(rows: T[]): T[][] {
    const groups = new Map<string, T[]>();
    for (const row of rows) {
        const key = `${row.tournament_id}\n${row.round_no}`;
        groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    return [...groups.values()];
}

/** Joins sections under Discord's embed description limit (4,096), dropping whole sections past it. */
function fitEmbedText(sections: string[]): string {
    const LIMIT = 4000;
    let out = '';
    for (let i = 0; i < sections.length; i++) {
        const next = out ? `${out}\n\n${sections[i]}` : sections[i]!;
        if (next.length > LIMIT) {
            const rest = sections.length - i;
            return `${out}\n\n_${rest} more table${rest === 1 ? '' : 's'} on the event page._`;
        }
        out = next;
    }
    return out;
}

interface DueRoundRow extends EventRoundRow {
    tournament_name: string;
    tournament_type: string;
    discord_channel_id: string | null;
    discord_announce_routes: string | null;
    end_grace_sec: number | null;
}

export class EventScheduler {
    private static instance: EventScheduler;
    /** Reentrancy guard: a slow tick (iScored board creation) must not overlap the next minute's. */
    private running = false;
    /** Last AtGames read per event. In memory: a restart just reads again on the next tick. */
    private atgamesPulls = new Map<string, { atMs: number; failed: boolean }>();

    public static getInstance(): EventScheduler {
        if (!EventScheduler.instance) EventScheduler.instance = new EventScheduler();
        return EventScheduler.instance;
    }

    /**
     * One sweep. Each step is independently try/caught so a failure in one
     * (a Discord outage, an iScored timeout) cannot stall the others — a round
     * that fails to get an iScored board still opens on Arcaid.
     *
     * `now` is injectable so tests can drive the clock.
     */
    public async tick(now: Date = new Date()): Promise<void> {
        if (this.running) {
            logWarn('EventScheduler: previous tick still running, skipping this minute.');
            return;
        }
        this.running = true;
        try {
            for (const step of [
                () => this.openCheckIns(now),
                () => this.startDueRounds(now),
                // Before endDueRounds: a round's last read must land before it closes.
                () => this.pullAtGamesScores(now),
                () => this.endDueRounds(now),
                () => this.finishCompletedEvents(now),
            ]) {
                try { await step(); } catch (error) { logError('EventScheduler step failed:', error); }
            }
        } finally {
            this.running = false;
        }
    }

    // --- Step 1: check-in opens -------------------------------------------

    private async openCheckIns(now: Date): Promise<void> {
        const db = await getDatabase();
        const nowIso = now.toISOString();
        const due = await db.all<Array<EventTournamentRow & { room_slug: string | null }>>(
            `SELECT t.*, r.slug AS room_slug
               FROM tournaments t
               LEFT JOIN game_rooms r ON r.id = t.game_room_id
              WHERE t.format = 'event' AND t.is_active = 1
                AND t.checkin_announced_at IS NULL
                AND t.event_finished_at IS NULL
                AND (t.checkin_opens_at IS NULL OR t.checkin_opens_at <= ?)`,
            nowIso,
        );

        for (const event of due) {
            // Stamp FIRST and act only if we won the race — a second process
            // (or a restart replaying this minute) then finds 0 changes and
            // announces nothing.
            const res = await db.run(
                `UPDATE tournaments SET checkin_announced_at = ?
                  WHERE id = ? AND checkin_announced_at IS NULL`,
                nowIso, event.id,
            ) as { changes?: number };
            if (!res.changes) continue;

            const rounds = await EventService.getRounds(event.id);
            const first = rounds[0];
            // A21: a round may hold several tables; the post counts rounds.
            const roundCount = EventService.roundCount(rounds);
            logInfo(`Event check-in open: '${event.name}' (${event.id}), ${roundCount} round(s), ${rounds.length} table(s).`);

            // The event page IS where a player checks in, so an announcement
            // without its link tells them to do something and not where —
            // nothing else in the product surfaces this URL (found the hard
            // way, 2026-08-25).
            const eventSlug = event.game_room_id
                ? (await EventSlugService.forRoom(event.game_room_id)).get(event.id) ?? event.id
                : event.id;
            const eventLink = event.room_slug ? `\n${eventPageUrl(event.room_slug, eventSlug)}` : '';
            await this.announce(event, new EmbedBuilder()
                .setTitle(`Check-in open: ${event.name}`)
                .setDescription(
                    (event.checkin_required === 1
                        ? `Check in before round 1 starts${first ? ` <t:${Math.floor(Date.parse(first.scheduled_start_at) / 1000)}:R>` : ''} — only checked-in players can post a score.`
                        : `${event.name} is open. ${roundCount} round${roundCount === 1 ? '' : 's'} to play.`) + eventLink,
                )
                .setColor(EVENT_COLOR)
                .setFooter({ text: `${roundCount} round${roundCount === 1 ? '' : 's'}` })
                .setTimestamp());

            await this.feed(event, 'event_checkin_open', '📋', `Check-in open: ${event.name}`,
                event.checkin_required === 1 ? 'Check in before round 1 starts.' : undefined);
        }
    }

    // --- Step 2: rounds start ---------------------------------------------

    private async startDueRounds(now: Date): Promise<void> {
        const db = await getDatabase();
        const nowIso = now.toISOString();
        const due = await db.all<DueRoundRow[]>(
            `SELECT g.id, g.tournament_id, g.game_room_id, g.name, g.status, g.round_no,
                    g.scheduled_start_at, g.scheduled_end_at, g.start_date, g.end_date, g.iscored_id,
                    t.name AS tournament_name, t.type AS tournament_type,
                    t.discord_channel_id, t.discord_announce_routes, t.end_grace_sec
               FROM games g
               JOIN tournaments t ON t.id = g.tournament_id
              WHERE t.format = 'event' AND t.is_active = 1
                AND g.status = 'SCHEDULED' AND g.round_no IS NOT NULL
                AND g.scheduled_start_at <= ?
                AND g.scheduled_end_at > ?`,
            nowIso, nowIso,
        );

        const opened: DueRoundRow[] = [];
        for (const round of due) {
            // THE FLIP COMES FIRST, the iScored board second.
            //
            // The advertised window is the product promise; the iScored mirror
            // is a convenience. A Playwright login against a misconfigured
            // account costs ~40s (two attempts with backoff), and doing it
            // before the flip would hold the round shut for that whole time —
            // and, because `tick()` is reentrancy-guarded, push the NEXT minute's
            // work behind it too. Opening on time and attaching the board a few
            // seconds later is strictly better: the only exposure is a score
            // submitted inside that gap, whose iScored sync no-ops.
            //
            // `start_date` is the SCHEDULED time, never the tick time, so the
            // elapsed-since-start figure every score is judged by matches what
            // players were told.
            const res = await db.run(
                `UPDATE games SET status = 'ACTIVE', start_date = ?
                  WHERE id = ? AND status = 'SCHEDULED'`,
                round.scheduled_start_at, round.id,
            ) as { changes?: number };
            if (!res.changes) continue;

            try {
                const iscoredId = await this.createIScoredBoard(round);
                if (iscoredId) {
                    await db.run(
                        'UPDATE games SET iscored_id = COALESCE(iscored_id, ?) WHERE id = ?',
                        iscoredId, round.id,
                    );
                }
            } catch (error) {
                logError(`EventScheduler: iScored board creation failed for round ${round.round_no} of '${round.tournament_name}' — the round is open without one:`, error);
            }

            await applyLibraryDefaults(db, round.game_room_id, round.id, round.name);

            const { LeaderboardService } = await import('../services/LeaderboardService.js');
            await LeaderboardService.invalidate(round.id);
            if (round.game_room_id) emitLeaderboardUpdated(round.game_room_id, { gameId: round.id });

            logInfo(`Event round ${round.round_no} live: '${round.name}' for '${round.tournament_name}'.`);
            void ActivityLogService.record({
                roomId: round.game_room_id ?? null, category: 'lifecycle', eventType: 'event_round_started',
                tournamentId: round.tournament_id, tournamentName: round.tournament_name, gameId: round.id, gameName: round.name,
                summary: `Round ${round.round_no} (${round.name}) started`,
            });
            opened.push(round);
        }

        // A21: ONE post per round, naming every table that opened with it, not
        // one post per table (a ten-table round would be ten posts).
        for (const tables of groupByRound(opened)) {
            const round = tables[0]!;
            const names = tables.map(t => t.name);
            const endsAt = Math.floor(Date.parse(round.scheduled_end_at) / 1000);
            await this.announce(round, new EmbedBuilder()
                .setTitle(tables.length === 1
                    ? `Round ${round.round_no} is LIVE: ${round.name}`
                    : `Round ${round.round_no} is LIVE: ${tables.length} tables`)
                .setDescription((tables.length === 1 ? '' : `${names.map(n => `**${escapeMd(n)}**`).join('\n')}\n\n`)
                    + `Scores count until <t:${endsAt}:t> (<t:${endsAt}:R>). Get them in.`)
                .setColor(EVENT_COLOR)
                .setFooter({ text: round.tournament_name })
                .setTimestamp());

            await this.feed(round, 'event_round_start', '🔴',
                `Round ${round.round_no} live: ${names.join(', ')}`, round.tournament_name,
                tables.length === 1 ? round.name : undefined);
        }
    }

    /**
     * Mirror the round onto iScored when the room has it enabled. Copied from
     * the admin activate route so an event round appears on the board exactly
     * as a rotation game does — tagged with the tournament type, unlocked and
     * visible.
     */
    private async createIScoredBoard(round: DueRoundRow): Promise<string | null> {
        if (!round.game_room_id) return null;
        const { GameRoomSettingsService } = await import('../services/GameRoomSettingsService.js');
        if ((await GameRoomSettingsService.get(round.game_room_id, 'ISCORED_ENABLED')) === 'false') return null;

        const { getIScoredCredsForRoom } = await import('../utils/iscoredCreds.js');
        const creds = await getIScoredCredsForRoom(round.game_room_id);
        if (!creds) return null;

        const { IScoredSessionRegistry } = await import('./IScoredSessionRegistry.js');
        const { createIScoredGame } = await import('./iscoredGameCreate.js');
        return IScoredSessionRegistry.getInstance().withSession(creds, async (client) => {
            const id = await createIScoredGame(client, {
                roomId: round.game_room_id, name: round.name, tag: round.tournament_type, gameId: round.id,
            });
            await client.setGameTags(id, round.tournament_type);
            await client.setGameStatus(id, { locked: false, hidden: false });
            return id;
        });
    }

    // --- Step 3: rounds end ------------------------------------------------

    // --- AtGames auto-pull -----------------------------------------------

    /**
     * Reads every live AtGames-linked event from AtGames and writes new scores
     * (v2.231.0, A32). It is the same `syncTournament` the host's "Pull scores"
     * button runs, so the window check, the dedup and the identity link behave
     * identically; a repeat read adds nothing.
     */
    private async pullAtGamesScores(now: Date): Promise<void> {
        const db = await getDatabase();
        const rows = await db.all<Array<{
            tournament_id: string; tournament_name: string; game_room_id: string | null;
            end_grace_sec: number | null; scheduled_end_at: string | null;
        }>>(
            `SELECT t.id AS tournament_id, t.name AS tournament_name, t.game_room_id, t.end_grace_sec,
                    g.scheduled_end_at
               FROM tournaments t
               JOIN games g ON g.tournament_id = t.id
              WHERE t.format = 'event' AND t.is_active = 1
                AND t.atgames_tournament_id IS NOT NULL AND t.atgames_tournament_id != ''
                AND (t.max_attempts IS NULL OR t.max_attempts < 1)
                AND g.round_no IS NOT NULL AND g.status = 'ACTIVE'`,
        );
        if (rows.length === 0) return;

        const nowMs = now.getTime();
        const events = new Map<string, { name: string; roomId: string | null; closing: boolean }>();
        for (const r of rows) {
            const endMs = r.scheduled_end_at ? Date.parse(r.scheduled_end_at) : NaN;
            // The same test endDueRounds uses to close the round in this tick.
            const closing = Number.isFinite(endMs)
                && endMs + eventEndGraceSec({ end_grace_sec: r.end_grace_sec }) * 1000 <= nowMs;
            const e = events.get(r.tournament_id);
            if (e) e.closing = e.closing || closing;
            else events.set(r.tournament_id, { name: r.tournament_name, roomId: r.game_room_id, closing });
        }

        const { AtGamesEventSyncService } = await import('../services/AtGamesEventSyncService.js');
        for (const [tournamentId, ev] of events) {
            const last = this.atgamesPulls.get(tournamentId);
            if (!atgamesPullDue(nowMs, ev.closing, last?.atMs, last?.failed ?? false)) continue;
            try {
                const result = await AtGamesEventSyncService.syncTournament(tournamentId);
                this.atgamesPulls.set(tournamentId, { atMs: nowMs, failed: false });
                if (ev.roomId) {
                    for (const gameId of result.affectedGameIds) emitLeaderboardUpdated(ev.roomId, { gameId });
                }
            } catch (err) {
                this.atgamesPulls.set(tournamentId, { atMs: nowMs, failed: true });
                const msg = err instanceof Error ? err.message : String(err);
                logWarn(`AtGames auto-pull failed for event '${ev.name}' (${tournamentId}): ${msg}`);
                // One row per event per distinct reason, so a bad password
                // shows on Room Admin -> Activity once, not every 15 minutes.
                void ActivityLogService.record({
                    roomId: ev.roomId, category: 'score', eventType: 'atgames_pull_failed', severity: 'problem',
                    tournamentId, tournamentName: ev.name, source: 'atgames',
                    summary: `AtGames scores could not be read: ${msg}`,
                    dedupeKey: `atgames_pull_failed:${tournamentId}:${msg.slice(0, 120)}`,
                });
            }
        }
    }

    private async endDueRounds(now: Date): Promise<void> {
        const db = await getDatabase();
        const active = await db.all<DueRoundRow[]>(
            `SELECT g.id, g.tournament_id, g.game_room_id, g.name, g.status, g.round_no,
                    g.scheduled_start_at, g.scheduled_end_at, g.start_date, g.end_date, g.iscored_id,
                    t.name AS tournament_name, t.type AS tournament_type,
                    t.discord_channel_id, t.discord_announce_routes, t.end_grace_sec
               FROM games g
               JOIN tournaments t ON t.id = g.tournament_id
              WHERE t.format = 'event' AND t.is_active = 1
                AND g.status IN ('ACTIVE', 'SCHEDULED') AND g.round_no IS NOT NULL`,
        );

        const closed: DueRoundRow[] = [];
        for (const round of active) {
            // The SAME grace the gate honours, via the SAME helper — a round
            // that closed while the gate was still accepting scores would drop
            // them on the floor.
            const closesAt = Date.parse(round.scheduled_end_at) + eventEndGraceSec(round) * 1000;
            if (now.getTime() < closesAt) continue;

            if (round.status === 'SCHEDULED') {
                // The round's ENTIRE window elapsed without a tick — the app was
                // down for longer than the round lasted. It never opened, so
                // there is nothing to deactivate (and `deactivateGame` would
                // throw on a non-ACTIVE row); mark it done so the event can
                // still reach its final state. Without this the event is stuck
                // forever: `finishCompletedEvents` waits for no SCHEDULED or
                // ACTIVE rounds to remain.
                const skipped = await db.run(
                    `UPDATE games SET status = 'COMPLETED', start_date = ?, end_date = ?
                      WHERE id = ? AND status = 'SCHEDULED'`,
                    round.scheduled_start_at, round.scheduled_end_at, round.id,
                ) as { changes?: number };
                if (skipped.changes) {
                    logWarn(`EventScheduler: round ${round.round_no} of '${round.tournament_name}' was never opened — its whole window passed while the scheduler was not running. Marking it COMPLETED.`);
                }
                continue;
            }

            const { TournamentEngine } = await import('./TournamentEngine.js');
            try {
                await TournamentEngine.getInstance().deactivateGame(round.id);
            } catch (error) {
                // deactivateGame throws when the row is no longer ACTIVE — i.e.
                // another tick or an admin "end now" already closed it. Anything
                // else is a real failure worth surfacing.
                logWarn(`EventScheduler: could not close round ${round.round_no} of '${round.tournament_name}':`, error);
                continue;
            }

            const { LeaderboardService } = await import('../services/LeaderboardService.js');
            await LeaderboardService.invalidate(round.id);
            if (round.game_room_id) emitLeaderboardUpdated(round.game_room_id, { gameId: round.id });

            logInfo(`Event round ${round.round_no} closed: '${round.name}' for '${round.tournament_name}'.`);
            closed.push(round);
        }

        // A21: one results post per round, every table that closed with it.
        for (const tables of groupByRound(closed)) await this.announceRoundResults(tables);
    }

    /** The top three of each table of one round, in ONE post (A21). */
    private async announceRoundResults(tables: DueRoundRow[]): Promise<void> {
        const round = tables[0]!;
        const event = await EventService.getEvent(round.tournament_id);
        if (!event) return;
        const rows = await EventService.getRounds(round.tournament_id);

        const { EventResultService } = await import('../services/EventResultService.js');
        const sections: Array<{ name: string; lines: string; leader: string | null }> = [];
        for (const table of tables) {
            const row = rows.find(r => r.id === table.id);
            if (!row) continue;
            const board = await EventResultService.getRoundBoard(event, row);
            const top = board.scores.slice(0, 3);
            // A42 (v2.239.0): no "+MM:SS since the round opened" here. Round timing
            // is for the tournament runner (Room Admin -> Activity), not the post.
            sections.push({
                name: table.name,
                lines: top.length
                    ? top.map((s, i) => {
                        const name = escapeMd(s.display_name || s.iscored_username);
                        return `${MEDALS[i] ?? ''} **${name}** — ${s.score.toLocaleString()}${s.flagged ? ' ⚠️' : ''}`;
                    }).join('\n')
                    : (tables.length === 1 ? '_No scores were posted this round._' : '_No scores were posted._'),
                leader: top[0]
                    ? `${top[0].display_name || top[0].iscored_username} took it with ${top[0].score.toLocaleString()}.`
                    : null,
            });
        }
        if (sections.length === 0) return;

        const single = sections.length === 1;
        await this.announce(round, new EmbedBuilder()
            .setTitle(single ? `Round ${round.round_no} results: ${sections[0]!.name}` : `Round ${round.round_no} results`)
            .setDescription(single
                ? sections[0]!.lines
                : fitEmbedText(sections.map(s => `**${escapeMd(s.name)}**\n${s.lines}`)))
            .setColor(EVENT_COLOR)
            .setFooter({ text: round.tournament_name })
            .setTimestamp());

        await this.feed(round, 'event_round_end', '🏁',
            `Round ${round.round_no} finished: ${sections.map(s => s.name).join(', ')}`,
            single ? (sections[0]!.leader ?? undefined) : undefined,
            single ? sections[0]!.name : undefined);
    }

    // --- Step 4: the event finishes ---------------------------------------

    /**
     * W33: a finished event leaves no live card behind. Its rounds are already
     * COMPLETED (finishing waits for that), but a NON-round game can be ACTIVE
     * on it — TWR Tournament #1 got one from a stray rotation cron that
     * auto-picked "JP's Pokemon Pinball" (2026-10-24), and it sat on the board
     * looking live after the event ended. Closed the way a round is closed
     * (final sync + iScored lock + COMPLETED), with a local fallback so a
     * failed iScored session can't leave it open.
     */
    private async closeLeftoverCards(event: EventTournamentRow): Promise<void> {
        const db = await getDatabase();
        const leftovers = await db.all<Array<{ id: string; name: string }>>(
            `SELECT id, name FROM games WHERE tournament_id = ? AND status = 'ACTIVE'`,
            event.id,
        );
        if (leftovers.length === 0) return;
        const { TournamentEngine } = await import('./TournamentEngine.js');
        const { LeaderboardService } = await import('../services/LeaderboardService.js');
        for (const game of leftovers) {
            try {
                await TournamentEngine.getInstance().deactivateGame(game.id);
            } catch (error) {
                logWarn(`EventScheduler: could not deactivate leftover card '${game.name}' (${game.id}) on finished event '${event.name}' — closing it locally:`, error);
                await db.run(
                    `UPDATE games SET status = 'COMPLETED', end_date = COALESCE(end_date, ?) WHERE id = ? AND status = 'ACTIVE'`,
                    new Date().toISOString(), game.id,
                );
            }
            await LeaderboardService.invalidate(game.id);
            logWarn(`EventScheduler: closed leftover non-round card '${game.name}' (${game.id}) on finished event '${event.name}'.`);
        }
    }

    private async finishCompletedEvents(now: Date): Promise<void> {
        const db = await getDatabase();
        const nowIso = now.toISOString();
        const candidates = await db.all<EventTournamentRow[]>(
            `SELECT t.* FROM tournaments t
              WHERE t.format = 'event' AND t.is_active = 1 AND t.event_finished_at IS NULL
                AND NOT EXISTS (
                    SELECT 1 FROM games g
                     WHERE g.tournament_id = t.id AND g.round_no IS NOT NULL
                       AND g.status IN ('SCHEDULED', 'ACTIVE')
                )
                AND EXISTS (SELECT 1 FROM games g WHERE g.tournament_id = t.id AND g.round_no IS NOT NULL)`,
        );

        for (const event of candidates) {
            const { EventResultService, formatEventTotal, eventMethodLabel } = await import('../services/EventResultService.js');
            // Computed ONCE: the frozen blob is the display-stripped view of the
            // same standings the announcement reads names from.
            const standings = await EventResultService.computeStandings(event.id);
            if (!standings) continue;
            const result = EventResultService.freeze(standings, nowIso);

            // is_active = 0 gives the event the same "completed tournament"
            // semantics MergeService and the alias-link freeze gate already
            // understand: its scores stop being re-attributed by later identity
            // links, so a frozen result stays frozen.
            const res = await db.run(
                `UPDATE tournaments SET event_result = ?, event_finished_at = ?, is_active = 0
                  WHERE id = ? AND event_finished_at IS NULL`,
                JSON.stringify(result), nowIso, event.id,
            ) as { changes?: number };
            if (!res.changes) continue;

            logInfo(`Event finished: '${event.name}' (${event.id}), ${result.standings.length} ranked player(s).`);
            await this.closeLeftoverCards(event);

            // Names come from the LIVE standings, never from the frozen blob —
            // that blob holds identity keys only, by design.
            const winner = standings.standings[0];
            const podium = standings.standings.slice(0, 3);
            void ActivityLogService.record({
                category: 'lifecycle', eventType: 'event_finished',
                userId: winner?.discord_user_id ?? null,
                tournamentId: event.id, tournamentName: event.name,
                summary: winner ? `${event.name} finished; winner decided` : `${event.name} finished with no scores`,
                details: { rankedPlayers: result.standings.length },
            });

            await this.announce(event, new EmbedBuilder()
                .setTitle(`${event.name} — final standings`)
                .setDescription(podium.length
                    ? podium.map(p => `${MEDALS[p.rank - 1] ?? `${p.rank}.`} **${escapeMd(p.display_name || p.iscored_username)}** — ${formatEventTotal(standings.aggregateMethod, p.total)}`).join('\n')
                    : '_No scores were posted._')
                .setColor(EVENT_COLOR)
                .setFooter({ text: `Ranked by ${eventMethodLabel(result.aggregateMethod)}` })
                .setTimestamp());

            await this.feed(event, 'event_finished', '🏆', `${event.name} is done`,
                winner ? `${winner.display_name || winner.iscored_username} wins.` : undefined);

            if (winner) await EventScheduler.notifyWinner(event, winner.discord_user_id);
        }
    }

    private static async notifyWinner(event: EventTournamentRow, userId: string): Promise<void> {
        try {
            const { NotificationService } = await import('../services/NotificationService.js');
            await NotificationService.notify({
                userId,
                type: 'tournamentWin',
                message: `You won **${event.name}**! Final standings are up.`,
                roomId: event.game_room_id,
                tournamentId: event.id,
            });
        } catch (error) {
            logWarn('EventScheduler: winner notification failed:', error);
        }
    }

    // --- shared helpers ----------------------------------------------------

    /**
     * v2.194.0 (W30) - the post leads with the TOURNAMENT (title / existing
     * footer); the room it lives in is appended to the footer, so invitees stop
     * mistaking the room name for the tournament. A room-less Throwdown has no
     * room and is left as is.
     */
    private static async nameRoomInFooter(embed: EmbedBuilder, gameRoomId: string | null): Promise<void> {
        if (!gameRoomId) return;
        const db = await getDatabase();
        const room = await db.get<{ name: string }>('SELECT name FROM game_rooms WHERE id = ?', gameRoomId);
        if (!room?.name) return;
        const existing = embed.data.footer?.text;
        embed.setFooter({ text: existing ? `${existing} · in ${room.name}` : `in ${room.name}` });
    }

    private async announce(
        target: { tournament_id?: string; discord_channel_id?: string | null; discord_announce_routes?: string | null; game_room_id: string | null },
        embed: EmbedBuilder,
    ): Promise<void> {
        try {
            // The SHARED resolver, not a local fallback chain: it is the one
            // place that honours the per-room Discord toggle and the 'none'
            // ("don't announce") sentinel, and a local copy here is exactly
            // how the owner's test event ended up posting into the live
            // Daily Grind channel (2026-08-25).
            // Every event post (check-in, round start/end, results) is a
            // tournament-kind post (v2.221.0, E8).
            const channelId = await resolveAnnouncementChannelId(target.game_room_id, target.discord_channel_id, 'tournament', target.discord_announce_routes);
            if (!channelId) return;
            await EventScheduler.nameRoomInFooter(embed, target.game_room_id);
            await sendChannelEmbed(channelId, embed);
        } catch (error) {
            logWarn('EventScheduler: Discord announcement failed:', error);
        }
    }

    private async feed(
        target: { id?: string; tournament_id?: string; game_room_id: string | null },
        type: string, icon: string, title: string, subtitle?: string, gameName?: string,
    ): Promise<void> {
        if (!target.game_room_id) return;
        try {
            const { LobbyFeedService } = await import('../services/LobbyFeedService.js');
            await LobbyFeedService.emit({
                gameRoomId: target.game_room_id,
                type, icon, title, subtitle, gameName,
                tournamentId: target.tournament_id ?? target.id,
            });
        } catch (error) {
            logWarn('EventScheduler: lobby feed emit failed:', error);
        }
    }
}
