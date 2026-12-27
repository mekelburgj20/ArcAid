import { parseCadence, parsePlatformRules, parseCleanupRule, type TournamentFormState } from '../components/tournamentFormState';
import { DEFAULT_TIMEZONE } from './timezone';
import { defaultEventState, DEFAULT_POINTS_TOP, utcIsoToWallTime, wallTimeToUtcIso, type RoundDraft } from './eventTime';
import { isRankMethod, parseEventMethod } from './rankMethods';
import { seasonPayload, seasonStateFromRow } from './seasonForm';
import { pollPayload, pollStateFromRow } from './pollForm';
import { integrityModeFromRow, integrityPayload, sanctionedRulesFromRow } from './integrityForm';
import { parseTournamentAnnounceRoutes, serializeTournamentAnnounceRoutes } from './announceRoutes';

/**
 * Plain functions shared between the Tournaments admin page's create and
 * edit flows. Split out of `pages/Tournaments.tsx` (which default-exports a
 * component) so these stay import-anywhere — colocating them there trips
 * `react-refresh/only-export-components` (Vite fast-refresh requires a
 * component file to export ONLY components).
 */

export interface Tournament {
  /** B36 — read only: an event's readable address, never sent back. */
  event_slug?: string;
  id: string;
  name: string;
  type: string;
  mode: string;
  cadence: string;
  platform_rules: string;
  guild_id?: string;
  discord_channel_id?: string;
  /** v2.226.0 (E16) — per-kind overrides, read only through `parseTournamentAnnounceRoutes`. */
  discord_announce_routes?: string | null;
  discord_role_id?: string;
  is_active: number;
  display_order: number;
  max_active_games: number;
  cleanup_rule: string;
  winner_picks: number;
  auto_pick: number;
  eligibility_days: number;
  winner_pick_window_min: number;
  runnerup_pick_window_min: number;
  /** Next-win disposition (ROADMAP, locked 2026-08-09). Absent on a row from
   *  before the migration — treated as ON (matches the DB default of 1),
   *  same `!== 0` pattern as `winner_picks`/`auto_pick` below. */
  allow_dynasty?: number;
  /** v2.135.0 (ADR 0017). Absent on rows written before the migration = rotation. */
  format?: string;
  checkin_opens_at?: string | null;
  checkin_required?: number;
  aggregate_method?: string;
  /** A21 — tables that count toward an event's total; null = every table. */
  event_best_n?: number | null;
  /** A21 — Average Rank's fewest tables to be ranked; null = every table. */
  event_min_tables?: number | null;
  /** A21 — Countdown's points for 1st; null = 100. */
  event_points_top?: number | null;
  /** A21 — what breaks a tied event total; null = 'none'. */
  event_tie_break?: 'none' | 'best_finish' | null;
  min_elapsed_sec?: number | null;
  end_grace_sec?: number | null;
  event_finished_at?: string | null;
  /** P7 — the AtGames private tournament this event reads its scores from. */
  atgames_tournament_id?: string | null;
  /** The code players type at the cabinet to join it. */
  atgames_invite_code?: string | null;
  /** Embedded by `GET /:roomId/tournaments` for event rows only. */
  rounds?: EventRoundRow[];
  /** Season block (migration 181, docs/season-format-plan.md §3.1). NULL table count = not a season. */
  season_table_count?: number | null;
  season_ranking_group_id?: string | null;
  season_paused_at?: string | null;
  season_finished_at?: string | null;
  /** Pick by poll (migration 182, ADR 0026) — a rotation method, independent of seasons. */
  poll_picks?: number | null;
  poll_opens_before_h?: number | null;
  poll_closes_before_h?: number | null;
  poll_tie_rule?: string | null;
  /** Compact progress, embedded for season and poll-picked rows only. */
  season?: SeasonSummary;
  /** Integrity mode (migration for v2.165.0, ADR 0027). null / absent = open. */
  integrity_mode?: 'open' | 'sanctioned' | null;
  /** The stored Sanctioned rule set as a JSON string; null = the defaults. */
  sanctioned_rules?: string | null;
  /** W123.2 (migration 234) — midnight games are kept off the board. 1 = on. */
  refuse_midnight?: number | null;
  /** A6 (migration 268): players may ask an admin to allow a game in cooldown once. 1 = on. */
  cooldown_overrides_enabled?: number | null;
  /** Limited attempts (migration 186, ADR 0029). null = unlimited. */
  max_attempts?: number | null;
  /** W38 (migration 193) — players press Start attempts first. 1 = on. */
  require_attempt_start?: number | null;
  /** W126 (migration 223) — practice games per player per table while paused. null = players cannot pause, 0 = unlimited. */
  practice_games?: number | null;
  /** W39 (migration 194) — who may play. Absent = 'members'. */
  entry_mode?: 'members' | 'invited' | null;
  /** W39 — the self-serve ways onto the roster, as stored JSON `{link, request}`. */
  entry_methods?: string | null;
  /** Flagged witness scores in an event (migration 188, W20). Absent = 'prevent'. */
  witness_flag_mode?: 'prevent' | 'flag' | null;
}

/** `GET /:roomId/tournaments` → `season` sub-object on season / poll-picked rows. */
export interface SeasonSummary {
  poll_picks: boolean;
  /** null for a poll-only (season-less) tournament. */
  tables_done: number | null;
  table_count: number | null;
  paused: boolean;
  finished: boolean;
  open_poll_id: string | null;
}

/** True when the row is a Season (a rotation tournament with a season block). */
export function isSeasonTournament(t: Pick<Tournament, 'format' | 'season_table_count'>): boolean {
  return t.format !== 'event' && t.season_table_count != null;
}

/** True when the row's tables are picked by a community poll (ADR 0026). */
export function isPollTournament(t: Pick<Tournament, 'format' | 'poll_picks'>): boolean {
  return t.format !== 'event' && !!t.poll_picks;
}

/**
 * A round's TABLE as `GET /:roomId/tournaments` and `EventService.getRounds`
 * ship it: one row per table (A21), ordered by `round_no` then table order.
 * The tables of one round share `round_no` and the window.
 */
export interface EventRoundRow {
  id: string;
  name: string;
  status: string;
  round_no: number;
  scheduled_start_at: string;
  scheduled_end_at: string;
  /** The catalogue game the table is linked to; null = not settled. */
  global_game_id?: string | null;
}

/** Rounds the server will refuse to change (`ROUND_LOCKED`), so the form greys them out. */
export function lockedRoundNumbers(t: Tournament): number[] {
  return [...new Set((t.rounds ?? []).filter(r => r.status !== 'SCHEDULED').map(r => r.round_no))];
}

/**
 * The per-table rows grouped back into the form's rounds (A21): one draft per
 * `round_no`, its tables in the order the server listed them, its window from
 * the round's first table (every table of a round shares it).
 */
export function roundDraftsFromRows(rows: EventRoundRow[], timeZone: string): RoundDraft[] {
  const byRound = new Map<number, RoundDraft>();
  for (const r of rows) {
    const draft = byRound.get(r.round_no);
    if (draft) { draft.gameNames.push(r.name); continue; }
    byRound.set(r.round_no, {
      roundNo: r.round_no,
      gameNames: [r.name],
      startLocal: utcIsoToWallTime(r.scheduled_start_at, timeZone),
      endLocal: utcIsoToWallTime(r.scheduled_end_at, timeZone),
    });
  }
  // The tables' catalogue links, in the same order; left out when no table has one.
  for (const draft of byRound.values()) {
    const ids = rows.filter(r => r.round_no === draft.roundNo).map(r => r.global_game_id ?? null);
    if (ids.some(Boolean)) draft.gameIds = ids;
  }
  return [...byRound.values()].sort((a, b) => a.roundNo - b.roundNo);
}

/** A positive whole number, else null (the form's 0 / blank = "every table"). */
function positiveOrNull(n: number): number | null {
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

/**
 * Convert form state to API payload.
 *
 * The two formats emit deliberately different cadences. A rotation sends its
 * cron; an EVENT sends `{timezone}` with NO cron, because a cron would hand it
 * to `Scheduler.scheduleTournament` and `runMaintenance` would rotate the
 * rounds out from under their own schedule. The server rejects the wrong
 * combination either way, but emitting it correctly here means an admin never
 * sees that error.
 *
 * Round times are entered as wall-clock in the event's timezone and converted
 * to UTC here — see `lib/eventTime.ts` for why that conversion is not a
 * one-liner.
 */
export function toPayload(state: TournamentFormState, extra: Record<string, unknown> = {}) {
  const isEvent = state.format === 'event';
  const tz = state.event.timezone;
  // Pick by poll forces these server-side (TournamentService, ADR 0026);
  // sending the forced values keeps the request honest about what will be
  // stored. A Season alone forces nothing.
  const pollOn = !isEvent && state.poll.enabled;
  return {
    name: state.name,
    type: state.tag.trim().toUpperCase(),
    mode: state.mode,
    format: state.format,
    cadence: isEvent
      ? { autoRotate: true, autoLock: true, timezone: tz }
      : { cron: state.schedule.cron, autoRotate: true, autoLock: true, timezone: state.schedule.timezone },
    ...(isEvent ? {
      event: {
        // A21: ONE entry per table; a round's tables share its roundNo and window.
        rounds: state.event.rounds.flatMap(r => {
          const scheduledStartAt = wallTimeToUtcIso(r.startLocal, tz);
          const scheduledEndAt = wallTimeToUtcIso(r.endLocal, tz);
          return r.gameNames.map((gameName, i) => ({
            roundNo: r.roundNo,
            gameName: gameName.trim(),
            ...(r.gameIds?.[i] ? { globalGameId: r.gameIds[i] } : {}),
            scheduledStartAt,
            scheduledEndAt,
          }));
        }),
        checkinOpensAt: state.event.checkinOpensLocal
          ? wallTimeToUtcIso(state.event.checkinOpensLocal, tz)
          : null,
        checkinRequired: state.event.checkinRequired,
        aggregateMethod: state.event.aggregateMethod,
        // A21: each setting is sent only for the methods that read it; 0 /
        // blank in the form is null ("every table", "100").
        bestN: isRankMethod(state.event.aggregateMethod) ? positiveOrNull(state.event.bestN) : null,
        minTables: state.event.aggregateMethod === 'average_rank' ? positiveOrNull(state.event.minTables) : null,
        pointsTop: state.event.aggregateMethod === 'best_game_linear' ? positiveOrNull(state.event.pointsTop) : null,
        tieBreak: state.event.tieBreak,
        // 0 means "no badge" in the form; the API wants null for that.
        minElapsedSec: state.event.minElapsedSec > 0 ? state.event.minElapsedSec : null,
        endGraceSec: state.event.endGraceSec,
      },
    } : {}),
    platform_rules: state.platformRules,
    discord_channel_id: state.channel,
    // '' clears every per-kind override; the server re-serializes the value.
    discord_announce_routes: serializeTournamentAnnounceRoutes(state.announceRoutes),
    display_order: state.displayOrder,
    max_active_games: pollOn ? 1 : state.maxActiveGames,
    cleanup_rule: state.cleanupRule,
    winner_picks: pollOn ? false : state.winnerPicks,
    auto_pick: pollOn ? false : state.autoPick,
    eligibility_days: pollOn ? 0 : state.eligibilityDays,
    winner_pick_window_min: state.winnerPickWindowMin,
    runnerup_pick_window_min: state.runnerupPickWindowMin,
    allow_dynasty: state.allowDynasty,
    // Season + Pick by poll: rotation only. `season_table_count: null` /
    // `poll_picks: false` switch them off; an event omits the keys entirely
    // (the server refuses either on an event).
    ...(isEvent ? {} : seasonPayload(state.season)),
    ...(isEvent ? {} : pollPayload(state.poll)),
    // Integrity mode + Sanctioned rules, both formats. The rules are sent in
    // BOTH modes so a tuned set survives a switch to Open play and back.
    ...integrityPayload(state.integrityMode, state.sanctionedRules),
    // W123.2 (ADR 0050): always sent, in both modes and both formats, so
    // unticking the box switches it off.
    refuse_midnight: state.refuseMidnight,
    cooldown_overrides_enabled: state.cooldownExceptions,
    // Limited attempts (ADR 0029): always sent; null = unlimited, so blanking
    // the field switches the limit off.
    max_attempts: state.maxAttempts ?? null,
    // W38: always sent; only a limited tournament reads it.
    require_attempt_start: state.requireAttemptStart,
    // W126: always sent, so unticking the box switches practice mode off
    // (null); only a limited tournament reads it.
    practice_games: state.practiceGames ?? null,
    // W39: always sent, both formats. The methods ride along in members mode
    // too, so a tuned choice survives a switch to Room members and back.
    entry_mode: state.entryMode,
    entry_methods: { link: state.entryLink, request: state.entryRequest },
    // W20: always sent; only an event reads it.
    witness_flag_mode: state.witnessFlagMode,
    // is_active is intentionally NOT hardcoded here. `extra` is spread last, so
    // each caller supplies it: handleCreate passes `is_active: true`;
    // handleEditSave passes the row's current value so editing a paused
    // tournament does not silently resume it (the central S7 bug). The
    // dedicated PATCH .../active endpoint is the only path that flips it.
    guild_id: '',
    discord_role_id: '',
    ...extra,
  };
}

/** W39 — the stored `entry_methods` JSON; anything unreadable reads as both off. */
function entryMethodsFromRow(raw: string | null | undefined): { link: boolean; request: boolean } {
  try {
    const o = raw ? JSON.parse(raw) as Record<string, unknown> : {};
    return { link: o.link === true, request: o.request === true };
  } catch {
    return { link: false, request: false };
  }
}

/**
 * Convert Tournament DB row to form state. `roomTimezone` fills a cadence that
 * carries no zone; a saved zone is the tournament's own override and wins.
 */
export function tournamentToFormState(t: Tournament, roomTimezone: string = DEFAULT_TIMEZONE): TournamentFormState {
  const format = t.format === 'event' ? 'event' as const : 'rotation' as const;
  // An event's timezone lives in its cadence — the ONE thing an event cadence
  // still carries.
  const tz = parseCadence(t.cadence, roomTimezone).timezone;
  // A saved event keeps its method (an old row with none was 'best', the
  // column's default); a rotation's hidden event half keeps the new-event default.
  const savedMethod = format === 'event' ? (parseEventMethod(t.aggregate_method) ?? 'best') : null;
  return {
    name: t.name,
    tag: t.type,
    mode: t.mode || 'pinball',
    format,
    event: {
      ...defaultEventState,
      timezone: tz,
      checkinOpensLocal: utcIsoToWallTime(t.checkin_opens_at, tz),
      checkinRequired: t.checkin_required !== 0,
      aggregateMethod: savedMethod ?? defaultEventState.aggregateMethod,
      savedAggregateMethod: savedMethod,
      bestN: t.event_best_n ?? 0,
      minTables: t.event_min_tables ?? 0,
      pointsTop: t.event_points_top ?? DEFAULT_POINTS_TOP,
      tieBreak: t.event_tie_break === 'best_finish' ? 'best_finish' : 'none',
      minElapsedSec: t.min_elapsed_sec ?? 0,
      endGraceSec: t.end_grace_sec ?? 60,
      rounds: (t.rounds ?? []).length > 0
        ? roundDraftsFromRows(t.rounds!, tz)
        : defaultEventState.rounds.map(r => ({ ...r, gameNames: [...r.gameNames] })),
    },
    channel: t.discord_channel_id || '',
    announceRoutes: parseTournamentAnnounceRoutes(t.discord_announce_routes),
    displayOrder: t.display_order || 0,
    maxActiveGames: t.max_active_games || 1,
    winnerPicks: t.winner_picks !== 0,
    autoPick: t.auto_pick !== 0,
    eligibilityDays: t.eligibility_days ?? 120,
    winnerPickWindowMin: t.winner_pick_window_min ?? 60,
    runnerupPickWindowMin: t.runnerup_pick_window_min ?? 30,
    allowDynasty: t.allow_dynasty !== 0,
    platformRules: parsePlatformRules(t.platform_rules),
    cleanupRule: parseCleanupRule(t.cleanup_rule),
    schedule: parseCadence(t.cadence, roomTimezone),
    season: seasonStateFromRow(t),
    poll: pollStateFromRow(t),
    integrityMode: integrityModeFromRow(t),
    sanctionedRules: sanctionedRulesFromRow(t.sanctioned_rules),
    refuseMidnight: t.refuse_midnight === 1,
    cooldownExceptions: t.cooldown_overrides_enabled === 1,
    maxAttempts: typeof t.max_attempts === 'number' && t.max_attempts >= 1 ? t.max_attempts : null,
    requireAttemptStart: t.require_attempt_start === 1,
    practiceGames: typeof t.practice_games === 'number' && Number.isInteger(t.practice_games) && t.practice_games >= 0
      ? t.practice_games : null,
    entryMode: t.entry_mode === 'invited' ? 'invited' : 'members',
    entryLink: entryMethodsFromRow(t.entry_methods).link,
    entryRequest: entryMethodsFromRow(t.entry_methods).request,
    witnessFlagMode: t.witness_flag_mode === 'flag' ? 'flag' : 'prevent',
  };
}
