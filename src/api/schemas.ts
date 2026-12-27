import { z } from 'zod';
import { containsBlockedTerm } from '../utils/contentBlocklist.js';
import { normalizeTournamentRulesInput } from '../utils/platformRules.js';
import { THEME_IDS } from '../utils/themeIds.js';
import { FLOOR_CHOICES } from '../utils/floorSetting.js';
import { APPEAL_NOTE_MAX, APPEAL_REASON_MAX } from '../utils/appealLimits.js';
import { CATALOGUE_TYPES } from '../utils/catalogueType.js';
import { RELEASABLE_FIELDS } from '../utils/catalogueEdits.js';
import { serializeTournamentAnnounceRoutes } from '../utils/discordAnnounceRoutes.js';
import {
    CALLOUT_ACTIONS, CALLOUT_CATEGORIES, CalloutAction, CalloutCategory,
} from '../utils/callouts.js';

// S22 Phase 1 content moderation (v2.43.0) — shared field-level refine so a
// blocked-term name fails Zod validation before it ever reaches a service.
// Applied per-field (not per-object) so `.omit()`/`.default()` composition
// on the containing z.object() keeps working (ZodEffects from an
// object-level `.refine()` loses those methods).
const blockedTermMessage = "This name isn't allowed.";
function noBlockedTerm(value: string): boolean {
    return !containsBlockedTerm(value);
}

// Simple cron expression validation (5 or 6 fields)
const cronSchema = z.string().regex(
    /^(\*|([0-9]|1[0-9]|2[0-9]|3[0-9]|4[0-9]|5[0-9])|\*\/([0-9]|1[0-9]|2[0-9]|3[0-9]|4[0-9]|5[0-9])) (\*|([0-9]|1[0-9]|2[0-3])|\*\/([0-9]|1[0-9]|2[0-3])) (\*|L|([1-9]|1[0-9]|2[0-9]|3[0-1])|\*\/([1-9]|1[0-9]|2[0-9]|3[0-1])) (\*|([1-9]|1[0-2])|\*\/([1-9]|1[0-2])) (\*|([0-6])|\*\/([0-6]))$/,
    'Invalid cron expression (must be 5 fields: min hour day month weekday)'
);

const discordIdSchema = z.string().regex(/^\d{17,20}$/, 'Must be a valid Discord ID (17-20 digits)');

/**
 * `tournaments.platform_rules` — ADR 0016 P2 §2's two-axis shape.
 *
 * The preprocess step runs `normalizeTournamentRulesInput`, the SAME lift the
 * read path uses, so a client still POSTing the pre-0016 flat shape (a stale
 * browser tab, an older integration) is upgraded rather than rejected — and
 * every write persists the new shape. See `src/utils/platformRules.ts`.
 */
const axisRulesSchema = z.object({
    required: z.array(z.string()).default([]),
    excluded: z.array(z.string()).default([]),
}).default({ required: [], excluded: [] });

const emptyPlatformRules = {
    engines: { required: [], excluded: [] },
    devices: { required: [], excluded: [] },
    restrictedText: '',
};

const platformRulesSchema = z.preprocess(
    (value) => (value === undefined ? undefined : normalizeTournamentRulesInput(value)),
    z.object({
        engines: axisRulesSchema,
        devices: axisRulesSchema,
        restrictedText: z.string().optional().default(''),
    }),
).default(emptyPlatformRules);

/**
 * Live Event configuration (v2.135.0, ADR 0017).
 *
 * Required when `format === 'event'`, forbidden otherwise — enforced by the
 * `superRefine` on the tournament schema below, because Zod cannot express
 * "this field is required depending on that field's value" declaratively.
 *
 * Round WINDOWS are validated here only for shape (parseable, end after start).
 * Ordering, overlap and the check-in-before-round-1 rule live in
 * `EventService.validateRounds`, which is the single source of truth for them —
 * the Discord and admin "start now" paths reach that validation without passing
 * through Zod at all, so duplicating the rules here would let the two drift.
 */
const isoDateTime = z.string().refine(
    (v) => !Number.isNaN(Date.parse(v)),
    'Must be an ISO-8601 date-time',
);

const eventRoundSchema = z.object({
    roundNo: z.number().int().min(1).max(12),
    gameName: z.string().min(1).max(200),
    /** v2.339.0: which catalogue game, when several share the name. */
    globalGameId: z.string().min(1).max(100).nullish(),
    scheduledStartAt: isoDateTime,
    scheduledEndAt: isoDateTime,
});

export const EventConfigSchema = z.object({
    /**
     * A21: ONE ENTRY PER TABLE. The tables of a round share its `roundNo` and
     * its window; the per-round and per-event caps are `EventService`'s.
     */
    rounds: z.array(eventRoundSchema).min(1, 'An event needs at least one round').max(60),
    checkinOpensAt: isoDateTime.nullish(),
    checkinRequired: z.boolean().default(true),
    /** A21: the raw-score methods, then the four Rankings methods. */
    aggregateMethod: z.enum([
        'best', 'average', 'sum', 'max_10', 'best_game_papa', 'best_game_linear', 'average_rank',
    ]).default('best'),
    /** A21: how many of a player's tables count; null = all. */
    bestN: z.number().int().min(1).max(60).nullish(),
    /** A21, Average Rank only: tables a player must have played to be ranked; null = all. */
    minTables: z.number().int().min(1).max(60).nullish(),
    /** A21, Countdown only: the points for 1st; null = 100. Same bound as a ranking group's. */
    pointsTop: z.number().int().min(1).max(1000).nullish(),
    /** A21: 'best_finish' breaks a tied total by the better single-table place. */
    tieBreak: z.enum(['none', 'best_finish']).default('none'),
    /**
     * Display-only gear-up threshold. Capped at 24h: it is compared against
     * elapsed-since-round-start, so anything longer than a round can last would
     * flag every score in it.
     */
    minElapsedSec: z.number().int().min(0).max(86400).nullish(),
    /** Late-submit grace. 0 = hard buzzer; 600 is already a very generous host. */
    endGraceSec: z.number().int().min(0).max(600).default(60),
});

/**
 * Everything except `id`. Create adds it; Update does not have one. Both then
 * apply `tournamentFormatRefine`, so the two can never disagree about which
 * format/cadence combinations are legal.
 */
const TournamentBaseSchema = z.object({
    name: z.string().min(1, 'Name required').max(100).refine(noBlockedTerm, blockedTermMessage),
    type: z.string().min(1).max(50),
    mode: z.enum(['pinball', 'videogame']).default('pinball'),
    /**
     * v2.135.0 — 'rotation' is every tournament that existed before the Live
     * Event format. 'event' is time-boxed and registers NO cron.
     */
    format: z.enum(['rotation', 'event']).default('rotation'),
    cadence: z.object({
        /**
         * OPTIONAL as of v2.135.0, and required for `format: 'rotation'` by the
         * superRefine below. An event's cadence is `{timezone}` only — a cron
         * would hand it to `Scheduler.scheduleTournament`, and `runMaintenance`
         * would rotate the rounds out from under their own schedule.
         */
        cron: cronSchema.optional(),
        autoRotate: z.boolean().optional().default(true),
        autoLock: z.boolean().optional().default(true),
        timezone: z.string().optional(),
        announcementChannel: z.string().optional(),
    }),
    event: EventConfigSchema.optional(),
    platform_rules: platformRulesSchema,
    guild_id: z.string().optional().default(''),
    // 'none' = the v2.140.0 "Don't post to Discord" sentinel (honoured only by
    // resolveAnnouncementChannelId); accepted here since v2.226.0.
    discord_channel_id: discordIdSchema.optional().or(z.literal('')).or(z.literal('none')).default(''),
    /**
     * v2.226.0 (E16) — per-kind overrides, `{"version":1,"routes":{kind: id|'none'}}`.
     * Canonicalised through `serializeTournamentAnnounceRoutes`: unusable
     * entries are dropped and garbage becomes '' (= no overrides), never a 400.
     * Absent on an update = keep the stored value.
     */
    discord_announce_routes: z.string().max(4000).nullish()
        .transform(v => (v == null ? v : serializeTournamentAnnounceRoutes(v))),
    discord_role_id: discordIdSchema.optional().or(z.literal('')).default(''),
    is_active: z.boolean().default(true),
    display_order: z.number().int().min(0).default(0),
    // v2.158.1 — ceiling raised 10 -> 100 (owner ruling 2026-10-01: "I don't
    // want to impose a limit"). A ceiling stays only as a typo guard: every
    // active slot is an iScored board, a Discord embed and a maintenance pass,
    // so 1000 by accident would be an incident, 100 is a choice.
    max_active_games: z.number().int().min(1).max(100).default(1),
    winner_picks: z.boolean().default(true),
    auto_pick: z.boolean().default(true),
    // 0 is legal: a Season forces it (a community vote overrides cooldown) and
    // the form sends it explicitly — min(1) 400'd every season create (v2.161.2).
    eligibility_days: z.number().int().min(0).max(365).default(120),
    winner_pick_window_min: z.number().int().min(1).max(1440).default(60),
    runnerup_pick_window_min: z.number().int().min(1).max(1440).default(30),
    // Next-win disposition (v2.9x) — default ON = today's behavior (the same
    // winner may take the slot back-to-back). OFF blocks their 'use-my-queue'
    // path only; nominate/forfeit dispositions still honored either way.
    allow_dynasty: z.boolean().default(true),
    /**
     * Integrity mode (v2.165.0, ADR 0027; Castcade ADR 0005). `integrity_mode`
     * omitted = leave as stored (update) / 'open' (create). `sanctioned_rules`
     * is a partial rule set: omitted = unchanged, null = back to the defaults;
     * unknown keys are dropped and values clamped by `normalizeSanctionedRules`
     * on save, so the stored blob is always a complete, valid rule set.
     */
    integrity_mode: z.enum(['open', 'sanctioned']).optional(),
    sanctioned_rules: z.record(z.string(), z.unknown()).nullable().optional(),
    /**
     * W123.2 (ADR 0050) — keep midnight games off this tournament's board, in
     * Open play and Sanctioned play alike. Omitted = leave as stored (update)
     * / off (create).
     */
    refuse_midnight: z.boolean().optional(),
    /**
     * A6 - players may ask an admin to allow a queued table once before its
     * cooldown ends, and admins may allow one. Omitted = leave as stored
     * (update) / off (create).
     */
    cooldown_overrides_enabled: z.boolean().optional(),
    /**
     * Limited attempts (v2.167.0, ADR 0029): game starts per player per table.
     * Omitted = leave as stored (update) / unlimited (create); null = unlimited.
     */
    max_attempts: z.number().int().min(1).max(999).nullable().optional(),
    /**
     * v2.178.0 (W38, ADR 0033 §4) — "Players press Start attempts first".
     * Omitted = leave as stored (update) / off (create). Only meaningful with
     * `max_attempts`; stored regardless so switching the limit off and on
     * again does not lose it.
     */
    require_attempt_start: z.boolean().optional(),
    /**
     * W126 (ADR 0043) — Practice mode: how many practice games each player
     * gets on each table while their attempts are paused. `null` = players
     * cannot pause (the default), `0` = unlimited, `1..999` = that many.
     * Omitted = leave as stored (update) / null (create). Only meaningful with
     * `max_attempts`; stored regardless, like `require_attempt_start`.
     */
    practice_games: z.number().int().min(0).max(999).nullable().optional(),
    /**
     * v2.179.0 (W39, ADR 0033 §6) — who may play: every room member
     * (`members`, default) or only the roster (`invited`). Omitted = leave as
     * stored (update) / members (create).
     */
    entry_mode: z.enum(['members', 'invited']).optional(),
    /** W39 — which self-serve ways onto the roster are on. Omitted = leave as stored. */
    entry_methods: z.object({ link: z.boolean(), request: z.boolean() }).optional(),
    /**
     * v2.169.0 (W20) — an event score whose witness verdict is `flagged`:
     * 'prevent' = not counted (default), 'flag' = counted with the badge.
     * Omitted = leave as stored (update) / 'prevent' (create).
     */
    witness_flag_mode: z.enum(['prevent', 'flag']).optional(),
    /**
     * Season block (docs/season-format-plan.md §3.1). `season_table_count`:
     * omitted = leave the stored season as it is (update) / not a season
     * (create); null = switch the season off; N = a season of N tables. A
     * Season alone forces nothing (ADR 0026, v2.162.0).
     */
    season_table_count: z.number().int().min(1).max(200).nullable().optional(),
    /**
     * Pick by poll — a rotation method, independent of Seasons (ADR 0026,
     * plan §13). `poll_picks` omitted = leave as stored (update) / off
     * (create). The poll fields fall back to the stored value, then the column
     * default. Poll on forces winner_picks/auto_pick off, max_active_games = 1
     * and eligibility_days = 0 — `TournamentService` normalises those on save.
     * Old `season_poll_*` / `season_tie_*` keys are stripped as unknown.
     */
    poll_picks: z.boolean().optional(),
    poll_opens_before_h: z.number().int().min(2).max(24 * 32).optional(),
    poll_closes_before_h: z.number().int().min(1).max(24 * 32).optional(),
    poll_tie_rule: z.enum(['admin', 'random', 'first_nominated']).optional(),
    cleanup_rule: z.discriminatedUnion('mode', [
        z.object({ mode: z.literal('immediate') }),
        z.object({ mode: z.literal('retain'), count: z.number().int().min(0).max(50) }),
        z.object({ mode: z.literal('scheduled'), cron: cronSchema, timezone: z.string().optional() }),
        z.object({ mode: z.literal('never') }),
    ]).default({ mode: 'retain', count: 0 }),
});

/**
 * The two formats have mutually exclusive scheduling. Rejecting the wrong
 * combination here means neither `TournamentService` nor `EventService` has to
 * guess what a cron-carrying event or a round-less rotation meant.
 */
const tournamentFormatRefine = (
    value: z.infer<typeof TournamentBaseSchema>,
    ctx: z.RefinementCtx,
) => {
    if (value.format === 'event') {
        if (!value.event) {
            ctx.addIssue({ code: 'custom', path: ['event'], message: 'An event tournament needs an `event` configuration with at least one round.' });
        }
        if (value.cadence?.cron) {
            ctx.addIssue({ code: 'custom', path: ['cadence', 'cron'], message: 'An event tournament must not have a cron — its rounds carry their own schedule.' });
        }
    } else {
        if (!value.cadence?.cron) {
            ctx.addIssue({ code: 'custom', path: ['cadence', 'cron'], message: 'A rotation tournament needs a cron schedule.' });
        }
        if (value.event) {
            ctx.addIssue({ code: 'custom', path: ['event'], message: '`event` configuration is only valid when format is "event".' });
        }
    }
    // Season + Pick by poll (plan §3.1, §13). Only the fields present in the
    // body can be checked here; `TournamentService` re-validates the MERGED
    // blocks. Both ride the rotation clock, so both need a rotation + cron.
    if (value.season_table_count != null && value.format !== 'rotation') {
        ctx.addIssue({ code: 'custom', path: ['season_table_count'], message: 'A season must be a rotation tournament.' });
    }
    if (value.poll_picks === true) {
        if (value.format !== 'rotation') {
            ctx.addIssue({ code: 'custom', path: ['poll_picks'], message: 'Pick by poll needs a rotation tournament.' });
        }
        if (!value.cadence?.cron) {
            ctx.addIssue({ code: 'custom', path: ['cadence', 'cron'], message: 'Pick by poll needs a rotation schedule (cron).' });
        }
    }
    if (
        value.poll_opens_before_h !== undefined
        && value.poll_closes_before_h !== undefined
        && value.poll_opens_before_h <= value.poll_closes_before_h
    ) {
        ctx.addIssue({ code: 'custom', path: ['poll_opens_before_h'], message: 'The poll must open earlier than it closes (opens-before hours must exceed closes-before hours).' });
    }
};

export const CreateTournamentSchema = TournamentBaseSchema
    .extend({ id: z.string().uuid() })
    .superRefine(tournamentFormatRefine);

export const UpdateTournamentSchema = TournamentBaseSchema
    .superRefine(tournamentFormatRefine);

/**
 * v2.165.0 (ADR 0027) — what one tournament game requires in Sanctioned play.
 * Every key optional; `null` clears it. `required_vps_table_id` is the VPS
 * table id the companion reports as `vps_table`; `required_rom` the PinMAME
 * ROM name; `required_fingerprint` the blessed playfield fingerprint (Castcade
 * F4 — accepted now so a runner can store one as soon as a companion sends it).
 */
export const GameRequirementsSchema = z.object({
    required_vps_table_id: z.string().trim().max(40).nullable().optional(),
    required_rom: z.string().trim().max(40).nullable().optional(),
    required_fingerprint: z.string().trim().max(128).nullable().optional(),
});

// S7 — focused pause/resume toggle. Flips tournaments.is_active without
// round-tripping the full tournament config (so the FE pause toggle can't
// clobber concurrent edits). Scheduler.reload() picks up the change.
export const ToggleTournamentActiveSchema = z.object({ is_active: z.boolean() });

export const SettingsSchema = z.record(z.string().min(1), z.string());

export const HistoryQuerySchema = z.object({
    page: z.coerce.number().int().positive().default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    tournament_id: z.string().optional(),
    type: z.string().optional(),
    /** v2.238.0 (B24): a run's game id; the response answers the page holding it. */
    run: z.string().max(100).optional(),
    /** v2.241.0 (B26): week mode — 0 is the 7 days ending at the newest run in the filter. */
    week: z.coerce.number().int().min(0).max(5200).optional(),
    /** v2.241.0 (B26): '1' adds each run's whole final board (`standings`). */
    standings: z.enum(['0', '1']).optional(),
});

export const BackupRestoreParamsSchema = z.object({
    name: z.string().min(1).refine(
        (val) => !val.includes('..') && !val.includes('/') && !val.includes('\\'),
        'Invalid backup name'
    ),
});

export const MergePlayerSchema = z.object({
    fromUsername: z.string().min(1, 'Source username required').max(200),
    toUsername: z.string().min(1, 'Target username required').max(200),
});

export const CreateRankingGroupSchema = z.object({
    id: z.string().uuid(),
    name: z.string().min(1, 'Name required').max(100),
    description: z.string().max(500).default(''),
    rank_method: z.enum(['max_10', 'average_rank', 'best_game_papa', 'best_game_linear']),
    // max 200 = the season table-count cap (a season group's best_n is its table count).
    best_n: z.number().int().min(1).max(200).default(25),
    min_games: z.number().int().min(1).max(100).default(1),
    tournament_ids: z.array(z.string()).min(1, 'At least one tournament required'),
    /** Season format (migration 181) — best_game_linear's ("Countdown") 1st-place value.
     *  Omitted = 100 on create, unchanged on update. */
    points_top: z.number().int().min(1).max(1000).optional(),
    /** true = ARCHIVED games count too. Omitted = off on create, unchanged on update. */
    include_archived: z.boolean().optional(),
});

export const UpdateRankingGroupSchema = CreateRankingGroupSchema.omit({ id: true });

/**
 * The ONE theme enum for the API boundary (v2.133.0).
 *
 * Built from `THEME_IDS`, not hand-listed: the two schemas below used to carry
 * their own copies of a 17-id literal list, so a theme added or retired in one
 * place silently 400'd (or silently accepted a dead id) in the other. A RETIRED
 * id is deliberately rejected rather than folded — writes always store a live
 * id, and the read-time `normalizeThemeId` shim covers everything already in
 * the database (migrations 162 and 220 rewrote the stored rows).
 */
const themeIdSchema = z.enum(THEME_IDS);

// v2.130.0 — both fields are optional so the two writers (the admin theme
// select, and the Appearance control) can each post only what they changed.
// `.refine` keeps a bare `{}` (which would be a silent no-op write) out.
export const UpdatePreferencesSchema = z.object({
    ui_theme: themeIdSchema.nullable().optional(),
    appearance: z.enum(['dark', 'light', 'auto']).nullable().optional(),
    /** v2.137.0 — whether room scores reach the Global Scoreboard. */
    share_to_global: z.boolean().optional(),
    /** G29 (v2.264.0): the carpet floor switch; null = follow the room. */
    ui_floor: z.enum(FLOOR_CHOICES).nullable().optional(),
    /** B31.1: whether play stats show in run recaps (default on). */
    recap_play_stats: z.boolean().optional(),
    /** B31.1: whether time-of-day figures show in run recaps (default off). */
    recap_time_of_day: z.boolean().optional(),
}).refine(
    body => body.ui_theme !== undefined || body.appearance !== undefined || body.share_to_global !== undefined
        || body.ui_floor !== undefined || body.recap_play_stats !== undefined || body.recap_time_of_day !== undefined,
    { message: 'Provide ui_theme, appearance, ui_floor, share_to_global, recap_play_stats and/or recap_time_of_day' },
);

// PATCH /api/me/global-scores/:scoreId — a player posts a score they kept private
// to the Global Scoreboard afterwards (or takes it off again). Strict boolean;
// the same word as the account preference above on purpose.
export const UpdateGlobalScoreSharingSchema = z.object({
    share_to_global: z.boolean(),
});

// v2.132.0 — PUT /api/me/room-themes/:roomId. `theme: null` clears the
// override for that room; the field is REQUIRED (unlike the two above), since
// this endpoint has exactly one thing to say and an absent field would be an
// ambiguous no-op rather than a clear.
export const SetRoomThemeSchema = z.object({
    theme: themeIdSchema.nullable(),
});

// v2.236.0 (B23) — PUT /api/me/pinned-piles/:tournamentId
export const SetPilePinnedSchema = z.object({
    pinned: z.boolean(),
});

// S15 web push — the browser PushSubscription shape (endpoint + the two
// client-generated encryption keys). Push endpoints are always https URLs;
// the keys are base64url (p256dh ≈ 87 chars, auth ≈ 22) — bounds + charset
// keep garbage rows (which would fail on every future send) out of the table.
const PushKeyString = z.string().min(16).max(256).regex(/^[A-Za-z0-9_-]+$/);
export const PushSubscriptionSchema = z.object({
    endpoint: z.string().url().max(2048).startsWith('https://'),
    keys: z.object({
        p256dh: PushKeyString,
        auth: PushKeyString,
    }),
});

export const PushUnsubscribeSchema = z.object({
    endpoint: z.string().url().max(2048).startsWith('https://'),
});

export const CreateGameRoomSchema = z.object({
    name: z.string().min(1).max(100).refine(noBlockedTerm, blockedTermMessage),
    slug: z.string().min(1).max(50).regex(/^[a-z0-9_]+$/, 'Slug must be lowercase alphanumeric with underscores')
        .refine(noBlockedTerm, blockedTermMessage),
    description: z.string().max(500).default(''),
    is_public: z.boolean().default(true),
    logo_url: z.string().url().optional().or(z.literal('')),
    discord_guild_id: z.string().optional().default(''),
    // Sprint 13 — optional short label (≤6 chars) for RoomTag badges. Server
    // normalizes on write (uppercase + slice); null means fall back to slug.
    // n3 (S22 Phase 1 adversarial review) — short_tag renders publicly on
    // room cards; a 6-char field is short but some blocked terms still fit
    // whole ("gook", "nigga" doesn't but others do) or as a truncated hint.
    short_tag: z.string().max(6).nullable().optional()
        .refine((v) => v == null || noBlockedTerm(v), blockedTermMessage),
    // Standalone-room Phase 1 (v2.32.0) — when absent, behaves exactly as
    // before (connected room, Discord/iScored integrations left on their
    // normal defaults). 'standalone' seeds DISCORD_ENABLED/ISCORED_ENABLED
    // false at creation — a pure-web room with no Discord guild or iScored
    // board.
    mode: z.enum(['standalone', 'connected']).optional(),
});

/**
 * PUT /api/admin/rooms/:roomId body (v2.43.0 — S22 Phase 1 recon risk #2:
 * this route previously had NO Zod schema at all). Covers exactly the
 * fields `GameRoomService.update` whitelists — every field optional since
 * the route is a partial-update PATCH-style PUT (only supplied fields are
 * written). Blocklist refine on name/slug; no other behavior change.
 */
export const UpdateGameRoomSchema = z.object({
    name: z.string().min(1).max(100).refine(noBlockedTerm, blockedTermMessage).optional(),
    slug: z.string().min(1).max(50).regex(/^[a-z0-9_]+$/, 'Slug must be lowercase alphanumeric with underscores')
        .refine(noBlockedTerm, blockedTermMessage).optional(),
    description: z.string().max(500).optional(),
    is_public: z.boolean().optional(),
    logo_url: z.string().url().or(z.literal('')).nullable().optional(),
    discord_guild_id: z.string().nullable().optional(),
    // n3 (S22 Phase 1 adversarial review) — short_tag renders publicly on
    // room cards; a 6-char field is short but some blocked terms still fit
    // whole ("gook", "nigga" doesn't but others do) or as a truncated hint.
    short_tag: z.string().max(6).nullable().optional()
        .refine((v) => v == null || noBlockedTerm(v), blockedTermMessage),
});

// Public self-serve room creation (v2.33.0) — route segments that a bare-slug
// path (/<slug>, /<slug>/admin/*, etc.) would collide with. Hyphenated routes
// like /my-rooms and /create-room can't collide since the slug regex below
// excludes hyphens, but they're listed anyway for readers scanning this list.
export const RESERVED_ROOM_SLUGS = [
    'admin', 'login', 'auth', 'invite', 'privacy', 'terms', 'friends',
    'account', 'scoreboard', 'games', 'api', 'assets', 'kiosk', 'submit',
    'create', 'createroom', 'room', 'rooms', 'settings', 'static', 'public',
    'www', 'arcaid', 'help', 'about', 'cabinet-frame',
    // v2.243.0 (W96): /castcade/join/<invite> is a server-rendered page.
    'castcade',
    // B32.2: /standings is the Global Standings page.
    'standings',
    // B19: /share is where a score photo you already took goes.
    'share', 'share-target',
];

// Public self-serve room creation (v2.33.0). Deliberately narrower than
// CreateGameRoomSchema (super-admin path): no logo_url/discord_guild_id/
// short_tag/mode — those stay super-admin-only or server-forced (mode is
// always 'standalone' for this path, set in the route handler, not accepted
// from the client).
export const PublicCreateRoomSchema = z.object({
    name: z.string().min(1).max(100).refine(noBlockedTerm, blockedTermMessage),
    slug: z.string().min(1).max(50)
        .regex(/^[a-z0-9_]+$/, 'Slug must be lowercase alphanumeric with underscores')
        .refine((slug) => !RESERVED_ROOM_SLUGS.includes(slug), 'This name is reserved')
        .refine(noBlockedTerm, blockedTermMessage),
    description: z.string().max(500).default(''),
    is_public: z.boolean().default(true),
});

export const CreateLocalAdminSchema = z.object({
    username: z.string().min(1).max(50),
    password: z.string().min(8).max(100),
    display_name: z.string().max(100).optional(),
});

/**
 * Per-game background framing (v2.115.0). Omitted or null CLEARS the framing
 * back to the 100 / 50 / 50 default — the picker always sends its current
 * state, so an absent field means "unframed", never "leave as-is".
 */
const BgFramingFields = {
    // v2.119.0 (C2): floor 100 -> 50 (zoom-out); v2.122.1: 50 -> 10, so "fit
    // the whole image" is reachable for a wide strip on a tall card. 9 is a
    // client bug, not a value to silently round, so the schema rejects it;
    // `normalizeFraming` clamps as defence in depth behind this.
    bgZoom: z.number().min(10).max(300).nullable().optional(),
    bgPosX: z.number().min(0).max(100).nullable().optional(),
    bgPosY: z.number().min(0).max(100).nullable().optional(),
};

export const AssignStyleSchema = z.object({
    catalogueStyleId: z.string().min(1),
    headerDisabled: z.boolean().default(false),
    ...BgFramingFields,
});

export const AssignImageSchema = z.object({
    styleId: z.string().min(1),
    imageType: z.enum(['logo', 'background', 'both']),
    ...BgFramingFields,
});

/**
 * v2.122.1 — framing ALONE, for `PUT .../games/:id/framing` and its library
 * twin. The two schemas above can only carry framing alongside a style id,
 * which made zoom/position unsaveable on a card whose background is plain
 * catalogue art. Same field bounds, same "omitted means unframed" doctrine —
 * the editor always sends the full triple.
 */
export const AssignFramingSchema = z.object({
    ...BgFramingFields,
});

// Ranking-card backgrounds (owner-designed 2026-08-09) — a ranking group has
// no header/logo concept, just one background image slot. PUT to set,
// DELETE (no body) to clear, mirroring AssignStyleSchema/games' PUT+DELETE
// pair rather than accepting a nullable styleId in the body.
export const AssignRankingGroupStyleSchema = z.object({
    styleId: z.string().min(1),
});

export const StyleUploadSchema = z.object({
    name: z.string().min(1).max(200),
    author: z.string().min(1).max(100),
    notes: z.string().max(500).default(''),
});

/**
 * Upper bound for any submitted score. 1e15 — far above any real score
 * (including the 1T+ display case) but below Number.MAX_SAFE_INTEGER
 * (~9.007e15), so integer precision holds and the value stays within SQLite's
 * INTEGER range. Guards the guest submit paths against precision-loss /
 * overflow leaderboard poisoning (S11 item c).
 */
export const MAX_SCORE = 1_000_000_000_000_000;

/**
 * Throwdown creation (v2.136.0, ADR 0018) — the two-question form.
 *
 * `gameName` runs through the blocklist because it is free text that lands in a
 * shareable link's preview, which is the widest audience any user-typed string
 * in Arcaid reaches.
 */
export const CreateThrowdownSchema = z.object({
    gameName: z.string().min(1, 'Pick a game').max(200).refine(noBlockedTerm, blockedTermMessage),
    durationMinutes: z.number().int().min(5).max(7 * 24 * 60),
    /** Which game of that name, when several share it (C23.4.7). */
    globalGameId: z.string().max(100).optional(),
    engine: z.string().max(60).optional(),
    device: z.string().max(60).optional(),
    /** Set when this is the rematch of a finished Throwdown. */
    rematchOf: z.string().uuid().optional(),
});

export const ThrowdownScoreSchema = z.object({
    score: z.number().int().positive().max(MAX_SCORE),
    engine: z.string().max(60).optional(),
    device: z.string().max(60).optional(),
});


/**
 * v2.53.0 (ADR 0016) — engine + device score provenance, required on every web
 * submission path. Spread into all four submit schemas so the shape can never
 * diverge between them.
 *
 * Both are REQUIRED, and `'unknown'` is a legal value on either axis (never
 * NULL, never absent) — a client that genuinely can't determine one says so
 * explicitly. The values are re-validated against the game's resolved scope by
 * `ScoreProvenanceService.validate`; Zod only guarantees presence and shape.
 */
export const scoreProvenanceFields = {
    engine: z.string().min(1).max(50),
    device: z.string().min(1).max(50),
} as const;

export const CommunityScoreSchema = z.object({
    // v2.54.0 username lock: optional at the schema layer because an
    // AUTHENTICATED submitter's name is resolved server-side (see
    // `resolveSubmitUsername` in rooms.ts) and this field is ignored for them.
    // Guests still need one — the handler 400s when a guest omits it.
    // Length/emptiness rules for the guest path are unchanged.
    username: z.string().min(1).max(100).optional(),
    score: z.number().int().min(0).max(MAX_SCORE),
    // discord_user_id intentionally NOT accepted here — attribution is derived
    // server-side from the verified Bearer token (req.user.discordId), never
    // trusted from the request body (see rooms.ts POST handler).
    photo_url: z.string().url().optional(),
    // v2.5.0: per-score platform tag. v2.53.0 (ADR 0016): superseded by
    // engine+device below and now OPTIONAL — the server DERIVES the legacy
    // platform value from the pair so the read paths that still consume the
    // `platform` column keep working. Any client-supplied value is ignored.
    platform: z.string().min(1).optional(),
    ...scoreProvenanceFields,
});

export const ScoreSubmissionSchema = z.object({
    // Optional for authenticated submitters — see CommunityScoreSchema.
    username: z.string().min(1).max(100).optional(),
    score: z.preprocess(v => typeof v === 'string' ? parseInt(v as string, 10) : v, z.number().int().min(0).max(MAX_SCORE)),
    platform: z.string().min(1).optional(),
    // v2.155.1 — which CARD the player pressed "Submit" on. Optional (older
    // clients never send it); `SubmissionGameResolver` treats a mismatched or
    // absent value as "fall back to the name lookup", never as an error. See
    // the ambiguous-active-games fix.
    gameId: z.string().min(1).max(64).optional(),
    ...scoreProvenanceFields,
});

/**
 * Freeplay submission body. Multipart/form-data (multer parses files separately),
 * so string→number / string→boolean coercion is built in via z.preprocess.
 * Promoted from inline checks in `rooms.ts:1128` to a named schema so all three
 * web submit paths share validation shape.
 */
export const FreeplayScoreSchema = z.object({
    globalGameId: z.string().min(1),
    // Optional for authenticated submitters — see CommunityScoreSchema.
    username: z.string().min(1).max(100).optional(),
    score: z.preprocess(v => typeof v === 'string' ? parseInt(v as string, 10) : v, z.number().int().min(0).max(MAX_SCORE)),
    excludeGlobal: z.preprocess(
        v => v === 'true' || v === true,
        z.boolean(),
    ).default(false),
    platform: z.string().min(1).optional(),
    // v2.155.1 — see ScoreSubmissionSchema's gameId.
    gameId: z.string().min(1).max(64).optional(),
    ...scoreProvenanceFields,
});

/**
 * v2.53.0 — text fields of `POST /api/global/scores` (multipart, so everything
 * arrives as a string). Previously hand-parsed inline in `global.ts`; promoted
 * to a schema so the global path validates the same shape as the three
 * room-scoped ones.
 */
export const GlobalScoreSubmissionSchema = z.object({
    globalGameId: z.string().min(1),
    score: z.preprocess(v => typeof v === 'string' ? parseInt(v as string, 10) : v, z.number().int().min(0).max(MAX_SCORE)),
    // v2.54.0 username lock: `displayName` is deliberately ABSENT. This route is
    // `requireDiscordUser`, so the name is always resolved server-side via
    // `UserProfileService.resolveSubmitName` and the body has no say. The field
    // is omitted rather than declared-and-ignored so that an older client still
    // posting one has it silently stripped (z.object strips unknown keys) — the
    // same "ignored, not rejected" behaviour as before, including for values
    // that would have failed the old 50-char cap.
    excludeFromGlobal: z.preprocess(v => v === 'true' || v === true, z.boolean()).default(false),
    platform: z.string().min(1).optional(),
    ...scoreProvenanceFields,
});

/**
 * A51.2 (v2.307.0): optional catalogue id and VPS table. `globalGameId` is
 * authoritative over `gameName` when both are sent; a name-only body (old
 * clients) behaves exactly as before. `vpsTableId: null` = "any of its tables".
 */
const pickedCatalogueFields = {
    globalGameId: z.string().min(1).max(100).optional(),
    vpsTableId: z.string().min(1).max(100).nullable().optional(),
};

export const PickGameSchema = z.object({
    tournamentId: z.string().min(1),
    gameName: z.string().min(1).max(200),
    ...pickedCatalogueFields,
    /**
     * A6: what to do when the game is in cooldown. Omitted = refuse it;
     * 'wait' = queue it on hold; 'ask' = that, and ask an admin to allow it once.
     */
    onCooldown: z.enum(['wait', 'ask']).optional(),
});

/** An admin's answer to a request for a cooldown exception (A6). */
export const DecidePickExceptionSchema = z.object({
    decision: z.enum(['allow', 'deny']),
});

/**
 * Next-win disposition (ROADMAP, locked 2026-08-09) — the Picks page's
 * "If I win next…" control body. `nominee` required only when
 * disposition = 'nominate' (checked in the route, not here, since Zod's
 * declarative `refine` reporting is worse than a plain 400 with a clear
 * message).
 */
export const SetPickDispositionSchema = z.object({
    // 'auto' = the owner's "roll the dice" (2026-08-17): hand the pick straight
    // to the auto-picker. Distinct from having NO disposition, which means
    // "use my queue, and give me a window if it's empty".
    disposition: z.enum(['nominate', 'forfeit', 'auto']),
    nomineeDiscordId: z.string().min(1).optional(),
});

/** Admin on-behalf variant — same shape, plus the target player. */
export const AdminSetPickDispositionSchema = SetPickDispositionSchema.extend({
    forUserId: z.string().min(1),
});

/**
 * Admin queue-on-behalf body (v2.121.0) — "I won't be around to pick but I
 * want Medieval Madness if I win", relayed by an admin. `forUserId` is the
 * player whose queue the row lands in (`games.picker_discord_id`); the game
 * is resolved against the approved catalogue by the shared
 * `PickQueueService` pipeline, so the spelling here only has to be
 * case-insensitively right.
 */
export const AdminQueueOnBehalfSchema = z.object({
    forUserId: z.string().min(1),
    gameName: z.string().min(1).max(200),
    ...pickedCatalogueFields,
    /** A6: omitted = refuse a game in cooldown; 'wait' = queue it on hold; 'allow' = that, and allow it once. */
    onCooldown: z.enum(['wait', 'allow']).optional(),
});

/**
 * Input for the per-room game-library proposal flow. Used by:
 *   - POST /:roomId/game_library/proposals       (dedup preview)
 *   - POST /:roomId/game_library/submit_to_global (commit pending global submission)
 */
export const GameProposalSchema = z.object({
    name: z.string().min(1).max(200),
    manufacturer: z.string().max(100).optional(),
    year: z.preprocess(
        v => v === '' || v === null || v === undefined ? undefined : Number(v),
        z.number().int().min(1900).max(2100).optional(),
    ),
    type: z.enum(CATALOGUE_TYPES).default('pinball'),
    platforms: z.array(z.string().min(1)).optional(),
});

/** A value a multipart form sends as text. */
const formYear = z.preprocess(
    v => v === '' || v === null || v === undefined ? undefined : Number(v),
    z.number({ message: 'The year must be a number' }).int().min(1900, 'The year must be 1900 or later').max(2100, 'The year is too far ahead').optional(),
);
const formText = (max: number) => z.string().trim().max(max).optional();

/**
 * C20.2.1 - POST /:roomId/game_library/add: the game picked in the Add a game
 * search. JSON, or multipart when a picture comes along.
 */
export const AddGameSchema = z.object({
    source: z.enum(['catalogue', 'arcade', 'ra', 'igdb']),
    key: z.coerce.string().min(1).max(100),
    /** Arcade list: which of the game's names was picked. */
    title: formText(200),
    /** Arcade list: take RetroAchievements' picture of this game id. */
    raPictureKey: formText(20),
});

/** C20.2.1 - POST /:roomId/game_library/add/by-hand: a game no list has. */
export const AddGameByHandSchema = z.object({
    name: z.string().trim().min(1, 'Type the name of the game').max(200),
    type: z.enum(CATALOGUE_TYPES),
    manufacturer: formText(100),
    year: formYear,
    /** A multipart form sends the list as a JSON string. */
    platforms: z.preprocess(v => {
        if (typeof v !== 'string') return v;
        try { return JSON.parse(v); } catch { return v; }
    }, z.array(z.string().min(1).max(60)).max(40).optional()),
    /** The admin saw the games of the same name and says this is another one. */
    confirmed: z.preprocess(v => v === true || v === 'true', z.boolean()),
});

/** A list a multipart form sends as a JSON string; anything else as it came. */
const formList = (v: unknown): unknown => {
    if (typeof v !== 'string') return v;
    try { return JSON.parse(v); } catch { return v; }
};
const formFlag = z.preprocess(v => v === true || v === 'true', z.boolean());

/**
 * C20.2.2 - PUT /admin/catalogue/games/:id: only the fields the super admin
 * changed. JSON, or multipart when a `picture` comes along (then '' is "no
 * maker" / "no year"). Messages are shown on the page as they are. Strict: a
 * field the edit cannot change is refused rather than dropped without a word.
 */
export const EditCatalogueGameSchema = z.object({
    name: z.string({ message: 'A game needs a name' }).trim().min(1, 'A game needs a name').max(200, 'The name is too long').optional(),
    manufacturer: z.string({ message: 'The maker must be text' }).trim().max(100, 'The maker is too long').nullable().optional(),
    year: z.preprocess(
        v => v === '' ? null : typeof v === 'string' ? Number(v) : v,
        z.number({ message: 'The year must be a number' }).int('The year must be a whole number')
            .min(1900, 'The year must be 1900 or later').max(2100, 'The year is too far ahead').nullable().optional(),
    ),
    type: z.enum(CATALOGUE_TYPES, { message: 'Pick Pinball, Arcade or Video game' }).optional(),
    platforms: z.preprocess(formList, z.array(z.string().min(1).max(60), { message: 'The platforms must be a list' }).max(60, 'Too many platforms').optional()),
    remove_picture: formFlag.optional(),
    release: z.preprocess(formList, z.array(z.enum(RELEASABLE_FIELDS, { message: 'Imports can be given the maker, year, platforms or picture' })).max(RELEASABLE_FIELDS.length).optional()),
    /** The super admin read what the change does to games being played. */
    confirmed: formFlag.optional(),
}).strict();

/**
 * Bulk CSV preview body. Client parses CSV in-browser and posts the row
 * list as JSON. Cap at 500 rows so a malicious client can't trigger
 * unbounded dedup work; real CSVs from rooms are typically ≤200 rows.
 */
export const ImportCsvPreviewSchema = z.object({
    games: z.array(GameProposalSchema).min(1).max(500),
});

/**
 * Bulk CSV commit body. Each entry carries the original input. After step 2
 * the only valid decision is submit_to_global; auto_link rows are skipped
 * client-side because the catalogue IS the library.
 */
export const ImportCsvCommitSchema = z.object({
    games: z.array(z.object({
        input: GameProposalSchema,
        decision: z.literal('submit_to_global'),
    })).min(1).max(500),
});

/**
 * S23.4 — bulk historical score import. Same client-side-parse shape as the
 * game CSV importer above: the FE parses with PapaParse and posts JSON, the
 * preview response is held in browser memory and replayed on commit. No
 * server-side session.
 *
 * `score` accepts a string because CSVs routinely carry thousands separators
 * ("1,234,567") and the browser hands us raw cells; the preprocess strips
 * anything that isn't a digit before coercing. `date` is optional ISO — when
 * absent the row lands with the import's own timestamp.
 */
export const ScoreImportRowSchema = z.object({
    game_name: z.string().min(1).max(200),
    player_name: z.string().min(1).max(100),
    score: z.preprocess(
        v => typeof v === 'string' ? Number(v.replace(/[,\s_]/g, '')) : v,
        z.number().int().positive(),
    ),
    date: z.string().max(40).optional(),
    engine: z.string().min(1).max(50),
    device: z.string().min(1).max(50),
    photo_url: z.string().max(1000).optional(),
});

export const ScoreImportPreviewSchema = z.object({
    rows: z.array(z.unknown()).min(1).max(500),
});

export const ScoreImportCommitSchema = z.object({
    rows: z.array(ScoreImportRowSchema).min(1).max(500),
});

/** The bound is for storage, not `PICK_QUEUE_MAX`: two joined queues can be longer than that (A53). */
export const ReorderQueueSchema = z.object({
    gameIds: z.array(z.string().min(1)).min(1).max(200),
});

/**
 * PUT /:roomId/admin/leaderboard/card-order body (v2.118.0).
 *
 * The FULL ordered card-id list, not a delta — same contract as
 * `ReorderQueueSchema`, and what makes the drag robust to cards the admin
 * cannot see (hidden-when-empty, search-filtered). 200 is the storage bound
 * shared with `CARD_ORDER_MAX_IDS`; duplicates are a client bug, not a
 * silently-deduped input.
 */
export const CardOrderSchema = z.object({
    gameIds: z.array(z.string().min(1)).min(1).max(200)
        .refine(ids => new Set(ids).size === ids.length, { message: 'must not contain duplicates' }),
});

export const GameCommentSchema = z.object({
    display_name: z.string().min(1).max(50),
    type: z.enum(['comment', 'tip']),
    body: z.string().min(1).max(500).refine(b => b.trim() !== '', { message: 'must not be blank' }),
    /** C3 - also on the Global page of the linked catalogue game (the room form's box, on by default). */
    share_globally: z.boolean().optional(),
});

/** D6 - editing your own comment or tip, room or Global: the text only, never its kind. */
export const EditCommentSchema = GameCommentSchema.pick({ body: true });

export const UpdateGameStateSchema = z.object({
    status: z.enum(['QUEUED', 'ACTIVE', 'COMPLETED', 'ARCHIVED']),
    syncIScored: z.boolean().default(false),
    confirm: z.literal(true),
});

export const DeleteGameStateSchema = z.object({
    deleteFromIScored: z.boolean().default(false),
    confirm: z.literal(true),
    // Force-delete a game even when it is ACTIVE. Defaults false so a live game
    // can't be silently removed mid-round — the delete handler 409s without it.
    force: z.boolean().default(false),
});

/**
 * Granular per-game iScored actions.
 *
 * `recreate` (v2.123.2) is the REPAIR action: the game's iScored entry is gone
 * (deleted on iScored behind Arcaid's back), so every score push answers
 * "Access Denied". It creates a fresh entry, re-links `games.iscored_id`, and
 * replays the Arcaid-side per-player bests onto it. `create` is kept for API
 * compatibility — the admin UI routes its button to `recreate`.
 */
export const SyncIScoredActionSchema = z.object({
    action: z.enum(['lock', 'unlock', 'hide', 'unhide', 'delete', 'create', 'recreate']),
});

/**
 * Query params for GET /:roomId/admin/rotation-log (v2.146.0) — the room-admin
 * rotation decision trail. `before` is the opaque `created_at|id` cursor the
 * previous page returned as `nextCursor`; the caller never builds one.
 */
export const RotationLogQuerySchema = z.object({
    tournamentId: z.string().trim().min(1).max(100).optional(),
    before: z.string().trim().min(1).max(100).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
});

/**
 * Query params for GET /:roomId/room-scores — every score ever set in a room,
 * best-per-player-per-game across sources (reads score_history alone; see
 * RoomScoresService). Replaces the old bare-array /:roomId/community-leaderboards
 * endpoint (scores-page-redesign).
 */
export const RoomScoresQuerySchema = z.object({
    sort: z.enum(['recent', 'alpha', 'most_played']).default('recent'),
    limit: z.coerce.number().int().min(1).max(100).default(48),
    offset: z.coerce.number().int().min(0).default(0),
    search: z.string().trim().max(100).optional(),
});

/**
 * Report-a-problem (v2.25.0) — POST /global/games/:id/feedback body. The
 * disputed field's current value is snapshotted server-side, never trusted
 * from the client. At least one of suggested_value/note must be non-empty.
 */
export const GameFeedbackSchema = z.object({
    field: z.enum([
        'name', 'manufacturer', 'year', 'platforms', 'artwork', 'duplicate', 'other',
        // Contract §5 — "not score-eligible (game isn't score-based)". A
        // catalogue-fitness claim rather than a wrong-value claim, which is why
        // it is exempt from the correction/note requirement below.
        'not_score_eligible',
    ]),
    suggested_value: z.string().trim().max(300).optional(),
    note: z.string().trim().max(1000).optional(),
}).refine(
    (d) => d.field === 'not_score_eligible' || !!(d.suggested_value || d.note),
    { message: 'Provide a suggested correction or a note' },
);

/** POST /admin/catalogue/feedback/:id/resolve body. */
export const ResolveGameFeedbackSchema = z.object({
    resolution: z.enum(['fixed', 'upstream', 'dismissed']),
    note: z.string().trim().max(1000).optional(),
});

/**
 * S22 Phase 1 content moderation (v2.43.0) — POST /global/rooms/:roomId/report
 * body. Room existence + reporter identity come from the route (param +
 * verified token), not the body.
 */
export const RoomReportSchema = z.object({
    reason: z.string().trim().max(500).optional(),
});

/**
 * POST /global/report-name body. `roomId`/`targetUserId` are optional context
 * — the service handles both identity-keyed and room+name-keyed dedup.
 */
export const NameReportSchema = z.object({
    roomId: z.string().min(1).optional(),
    targetUserId: z.string().min(1).optional(),
    targetName: z.string().trim().min(1).max(64),
    reason: z.string().trim().max(500).optional(),
});

/**
 * v2.47.0 (S22 follow-ups Workstream 2) — POST /global/comments/:id/report
 * body. Comment id + reporter identity come from the route (param + verified
 * token), not the body — same shape as RoomReportSchema.
 */
export const CommentReportSchema = z.object({
    reason: z.string().trim().max(500).optional(),
});

/** POST /admin/reports/:id/resolve body. */
export const ResolveContentReportSchema = z.object({
    resolution: z.string().trim().min(1).max(500),
});

/**
 * m7 (S22 Phase 1 adversarial review) — POST /admin/score-reports/:reportId/ban
 * and POST /admin/bans bodies. Previously unvalidated: `{"durationDays":"abc"}`
 * coerced to `new Date(NaN)` inside ScoreReportService.ban, silently
 * producing a garbage `expires_at` and a 500 further down the line instead of
 * a clear 400 at the boundary.
 */
export const BanActionSchema = z.object({
    durationDays: z.number().int().min(1).max(3650).nullable().optional(),
    reason: z.string().trim().max(500).optional(),
    /** Ban → content cascade (ROADMAP "Player Self-Service + Moderation"
     *  §C). Omitted defaults to 'hide' in ScoreReportService.ban/banUser. */
    contentAction: z.enum(['hide', 'delete', 'leave']).optional(),
});

/** POST /admin/bans body — BanActionSchema plus the target identity. */
export const CreateBanSchema = BanActionSchema.extend({
    discordUserId: z.string().min(1, 'discordUserId is required'),
});

/**
 * S22 Phase 2 (v2.44.0) — POST /admin/rooms/:roomId/suspend body.
 * `reason` is optional context stored on `game_rooms.suspended_reason`.
 */
export const SuspendRoomSchema = z.object({
    reason: z.string().trim().max(500).optional(),
});

/**
 * S22 Phase 2 (v2.44.0) — PATCH /admin/users/:userId/display-name body.
 * `null` clears the override (render falls back to username/id); a non-null
 * value is re-validated through the same checks as self-service
 * (UserProfileService.setDisplayName) — this schema only enforces the shape.
 * Phase 2 ships clear-to-null only from the Reports UI, but the endpoint
 * itself accepts a non-null value too (kept generic, not clear-only, since
 * setDisplayName already supports it and a future free-text rename UI should
 * not need a new endpoint).
 */
export const AdminSetDisplayNameSchema = z.object({
    displayName: z.string().trim().min(1).max(32).nullable(),
});
/**
 * PATCH /:roomId/score-history/:historyId/score body — admin score correction.
 *
 * `Number.isSafeInteger` rather than a plain `.int()`: the value arrives from
 * JSON, and past 2^53 the parse is already lossy, so accepting it would store
 * a number nobody typed. That ceiling (~9.0 quadrillion) is far above any real
 * pinball score, and it is the same limit every other numeric score path
 * inherits from `JSON.parse`.
 */
export const CorrectScoreSchema = z.object({
    score: z.number().refine(n => Number.isSafeInteger(n) && n >= 0, {
        message: 'Score must be a whole number of 0 or more',
    }),
});
/** B1 (ADR 0054): POST /:roomId/score-history/:historyId/also-count body. */
export const AlsoCountSchema = z.object({
    tournamentIds: z.array(z.string().min(1).max(100)).min(1, 'Choose at least one tournament').max(20),
});
/**
 * PUT /admin/callouts body (v2.123.0). Deliberately loose here: this schema
 * only asserts the envelope shape, because the per-entry rules live in
 * `validateCalloutEntries` (src/utils/callouts.ts), which is shared with the
 * boot seed and produces INDEX-NAMED errors ("entry 3: ...") that a Zod issue
 * path can't express as readably. `CalloutService.replaceAll` runs it and
 * throws `CalloutValidationError`, which the route maps to a 400.
 */
export const CalloutsReplaceSchema = z.object({
    entries: z.array(z.unknown()),
});

/**
 * PATCH /admin/callouts/:id body — any subset; re-validated in the service.
 * `action: null` clears a live-data responder back to a plain static entry.
 */
export const CalloutPatchSchema = z.object({
    enabled: z.boolean().optional(),
    triggers: z.array(z.string()).optional(),
    responses: z.array(z.string()).optional(),
    // Built from CALLOUT_ACTIONS / CALLOUT_CATEGORIES rather than re-typed, so
    // adding a live answer or a category cannot leave this schema behind
    // rejecting the very value the rest of the stack now accepts.
    action: z.enum([...CALLOUT_ACTIONS] as [CalloutAction, ...CalloutAction[]]).nullable().optional(),
    category: z.enum([...CALLOUT_CATEGORIES] as [CalloutCategory, ...CalloutCategory[]]).optional(),
}).refine(
    body => body.enabled !== undefined || body.triggers !== undefined
        || body.responses !== undefined || body.action !== undefined
        || body.category !== undefined,
    { message: 'Provide at least one of enabled, triggers, responses, action, category' },
);

// ---------------------------------------------------------------------------
// Season poll queue (docs/season-format-plan.md §5, §7)
// ---------------------------------------------------------------------------

const seasonPollCandidateSchema = z.object({
    game_name: z.string().min(1).max(200),
    global_game_id: z.string().max(100).nullish(),
});

const seasonTieRuleSchema = z.enum(['admin', 'random', 'first_nominated']);

/**
 * Create a draft. Candidates are in "first nominated" order (position 1..10).
 * `opens_at`/`closes_at` are an absolute override and come as a pair; omit
 * both to have the scheduler derive them from the season defaults.
 */
export const SeasonPollCreateSchema = z.object({
    candidates: z.array(seasonPollCandidateSchema).max(10, 'At most 10 candidates (Discord cap)').default([]),
    question: z.string().max(300).nullish(),
    opens_at: isoDateTime.nullish(),
    closes_at: isoDateTime.nullish(),
    discord_channel_id: discordIdSchema.nullish().or(z.literal('')),
    tie_rule: seasonTieRuleSchema.nullish(),
});

/** Edit a poll. On an OPEN poll only `closes_at` (earlier) is accepted. */
export const SeasonPollUpdateSchema = z.object({
    candidates: z.array(seasonPollCandidateSchema).max(10, 'At most 10 candidates (Discord cap)').optional(),
    question: z.string().max(300).nullish(),
    opens_at: isoDateTime.nullish(),
    closes_at: isoDateTime.nullish(),
    discord_channel_id: discordIdSchema.nullish().or(z.literal('')),
    tie_rule: seasonTieRuleSchema.nullish(),
});

export const SeasonPollReorderSchema = z.object({ slot_no: z.number().int().min(1).max(100000) });

export const SeasonPollPositionSchema = z.object({ position: z.number().int().min(1).max(10) });

export const SeasonCandidatesQuerySchema = z.object({
    q: z.string().max(100).optional(),
    unplayed: z.enum(['0', '1', 'true', 'false']).optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
});

// B32.3 - POST /api/me/standings/appeals/:scoreId and the operator's decision.
export const StandingsAppealSchema = z.object({
    log_request_id: z.string().regex(/^[0-9a-f]{32}$/),
    note: z.string().trim().max(APPEAL_NOTE_MAX).nullish(),
});
export const StandingsAppealDecisionSchema = z.object({
    decision: z.enum(['uphold', 'deny']),
    reason: z.string().trim().min(1, 'Say why: the player reads it').max(APPEAL_REASON_MAX),
});

// B32.5 - PATCH /api/me/standings-profile: only the fields sent change. Strict, so
// a `birth_year` is refused, not ignored. Which values are real is the service's
// question; the route answers a bad body with fixed words, never with these issues.
export const StandingsProfileSchema = z.strictObject({
    country: z.string().max(2).nullable().optional(),
    state: z.string().max(6).nullable().optional(),
    birth_decade: z.number().int().nullable().optional(),
    show_country: z.boolean().optional(),
    show_state: z.boolean().optional(),
    show_decade: z.boolean().optional(),
});

// W72 (v2.205.0) - POST /api/admin/signing-keys. The key is base64 of the raw
// 32-byte Ed25519 public key; SigningKeyService does the real key check.
export const CreateSigningKeySchema = z.object({
    source: z.string().trim().min(1).max(64).regex(/^[a-z0-9][a-z0-9._-]*$/, 'source must be lowercase letters, digits, dot, dash or underscore').default('lu-scoreserver'),
    public_key: z.string().trim().min(40).max(64),
    valid_from: z.string().trim().max(40).optional().nullable(),
    note: z.string().trim().max(500).optional().nullable(),
});

// B2.2 - POST /api/rooms/:roomId/admin/room-message. Plain text; blank lines go,
// and the line cap keeps a tall message off the kiosk's board.
export const ROOM_MESSAGE_MAX = 200;
const ROOM_MESSAGE_LINES = 4;
export const RoomMessageSchema = z.object({
    message: z.string()
        .transform(s => s.trim().replace(/\s*[\r\n]\s*/g, '\n'))
        .pipe(z.string().min(1, 'Write a message first').max(ROOM_MESSAGE_MAX, `Keep it to ${ROOM_MESSAGE_MAX} characters`)
            .refine(s => s.split('\n').length <= ROOM_MESSAGE_LINES, `Keep it to ${ROOM_MESSAGE_LINES} lines`)),
});
