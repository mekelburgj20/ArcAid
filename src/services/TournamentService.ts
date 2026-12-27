import { getDatabase } from '../database/database.js';
import { normalizeWitnessFlagMode } from '../utils/witnessFlagMode.js';
import { normalizePracticeGames } from '../utils/practiceGames.js';
import { normalizeIntegrityMode, normalizeSanctionedRules } from '../utils/sanctionedRules.js';
import { logError } from '../utils/logger.js';
import { serializeTournamentAnnounceRoutes } from '../utils/discordAnnounceRoutes.js';
import { PickAwardGate } from './PickAwardGate.js';
import { parseTournamentRules, normalizeTournamentRulesInput } from '../utils/platformRules.js';

/**
 * Season + Pick-by-poll input (docs/season-format-plan.md §3.1, §13; ADR 0025 +
 * 0026). Flat snake_case like every other tournament field.
 *
 * The two blocks are INDEPENDENT as of v2.162.0: a Season is the bound (N
 * tables, a standings group, pause, season end); Pick by poll is a rotation
 * method (the community poll picks each next table). Either may be on alone.
 *
 * On UPDATE, `undefined` means "leave as stored" for both switches (so a client
 * that does not know these fields cannot switch them off by omission):
 *   - `season_table_count`: `null` switches the season off, a number sets it.
 *   - `poll_picks`: `false` switches the poll off, `true` switches it on.
 */
export interface SeasonInput {
    season_table_count?: number | null;
    poll_picks?: boolean;
    poll_opens_before_h?: number;
    poll_closes_before_h?: number;
    poll_tie_rule?: 'admin' | 'random' | 'first_nominated';
}

/** A season / poll configuration the service refuses. Routes map it to a 400. */
export class SeasonConfigError extends Error {
    constructor(public code: string, message: string) {
        super(message);
        this.name = 'SeasonConfigError';
    }
}

/**
 * W33 (owner ruling 2026-10-25): a tournament's format is fixed once it is
 * created. Turning an event into a rotation wrote a cron onto a row that
 * nothing then flipped back from `format = 'event'`, and maintenance rotated
 * the live round out (TWR Tournament #1, 2026-10-24). Routes map it to a 409.
 */
export class TournamentFormatLockedError extends Error {
    readonly code = 'FORMAT_LOCKED';
    constructor(public stored: string, public requested: string) {
        super(`This tournament is ${stored === 'event' ? 'an event' : 'a rotation'}; its format can't be changed after it is created. Create a new ${requested === 'event' ? 'event' : 'rotation'} tournament instead.`);
        this.name = 'TournamentFormatLockedError';
    }
}

/** A cadence with its `cron` removed (an event's cadence is `{timezone}` only). */
function withoutCron(cadence: any): any {
    if (!cadence || typeof cadence !== 'object' || !('cron' in cadence)) return cadence;
    const { cron: _cron, ...rest } = cadence;
    return rest;
}

interface ResolvedSeason {
    table_count: number;
}

interface ResolvedPoll {
    opens_before_h: number;
    closes_before_h: number;
    tie_rule: string;
}

/** Countdown points for 1st on a season's auto-created ranking group. Only a
 *  seed: the group's `points_top` is edited on the Rankings page afterwards. */
const SEASON_POINTS_TOP_SEED = 50;

const POLL_TIE_RULES = ['admin', 'random', 'first_nominated'];

const isInt = (n: unknown) => typeof n === 'number' && Number.isInteger(n);

/** Rotation-only + a cron — shared by the season and the poll (both ride the rotation clock). */
function requireRotationWithCron(label: string, codePrefix: string, stored: any | null, format: string | undefined, cadence: any): void {
    if ((format ?? stored?.format ?? 'rotation') !== 'rotation') {
        throw new SeasonConfigError(`${codePrefix}_FORMAT`, `${label} must be a rotation tournament.`);
    }
    let cron: string | undefined;
    try { cron = (typeof cadence === 'string' ? JSON.parse(cadence) : cadence)?.cron; } catch { cron = undefined; }
    if (!cron) {
        throw new SeasonConfigError(`${codePrefix}_CADENCE`, `${label} needs a rotation schedule (cron).`);
    }
}

/**
 * Merge the incoming season fields over what is stored, then validate.
 * Returns null when the tournament is (or becomes) not a season.
 * Same rules as the Zod refine in `schemas.ts` — duplicated on purpose so
 * non-HTTP callers are held to them too (plan §3.1: "Zod + service, both").
 * A Season alone forces nothing (ADR 0026) — the forcing belongs to the poll.
 */
function resolveSeason(
    input: SeasonInput,
    stored: any | null,
    format: string | undefined,
    cadence: any,
): ResolvedSeason | null {
    const tableCount = input.season_table_count === undefined
        ? (stored?.season_table_count ?? null)
        : input.season_table_count;
    if (tableCount === null || tableCount === undefined) return null;
    if (!isInt(tableCount) || tableCount < 1 || tableCount > 200) {
        throw new SeasonConfigError('SEASON_TABLE_COUNT', 'A season must have between 1 and 200 tables.');
    }
    requireRotationWithCron('A season', 'SEASON', stored, format, cadence);
    return { table_count: tableCount };
}

/**
 * Merge the incoming Pick-by-poll fields over what is stored, then validate.
 * Returns null when the tournament is (or becomes) not poll-picked. Defaults
 * 96 h / 3 h / 'admin' (the column defaults).
 */
function resolvePoll(
    input: SeasonInput,
    stored: any | null,
    format: string | undefined,
    cadence: any,
): ResolvedPoll | null {
    const on = input.poll_picks === undefined ? !!stored?.poll_picks : input.poll_picks;
    if (!on) return null;
    const poll: ResolvedPoll = {
        opens_before_h: input.poll_opens_before_h ?? stored?.poll_opens_before_h ?? 96,
        closes_before_h: input.poll_closes_before_h ?? stored?.poll_closes_before_h ?? 3,
        tie_rule: input.poll_tie_rule ?? stored?.poll_tie_rule ?? 'admin',
    };
    if (!isInt(poll.closes_before_h) || poll.closes_before_h < 1) {
        throw new SeasonConfigError('POLL_CLOSE', 'The poll must close at least 1 hour before the rotation (Discord polls last at least 1 hour).');
    }
    if (!isInt(poll.opens_before_h) || poll.opens_before_h <= poll.closes_before_h) {
        throw new SeasonConfigError('POLL_OPEN', 'The poll must open earlier than it closes (opens-before hours must exceed closes-before hours).');
    }
    if (!POLL_TIE_RULES.includes(poll.tie_rule)) {
        throw new SeasonConfigError('POLL_TIE_RULE', `Poll tie-breaker must be one of ${POLL_TIE_RULES.join(', ')}.`);
    }
    requireRotationWithCron('Pick by poll', 'POLL', stored, format, cadence);
    return poll;
}

/**
 * Pick by poll forces these (ADR 0026; was the season's job until v2.162.0) —
 * normalise, don't reject. The poll is the only queue writer; with both pick
 * flags off the engine's existing empty-queue behaviour is "wait for admin".
 * eligibility_days is 0 because a community vote overrides cooldown — the fill
 * loop's cooldown check would otherwise hold the poll winner and stall the week.
 */
/** ADR 0029 — a positive integer limit, or null (unlimited). Anything else reads as unlimited. */
function normalizeMaxAttempts(value: unknown): number | null {
    const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 999 ? n : null;
}

const POLL_FORCED = { winner_picks: false, auto_pick: false, max_active_games: 1, eligibility_days: 0 } as const;

export class TournamentService {
    /**
     * Returns all tournaments, optionally filtered by game room.
     *
     * `platform_rules` is re-serialised through `parseTournamentRules` so the
     * row always LEAVES here in ADR 0016 P2's two-axis shape, even when the
     * stored blob is still the pre-0016 flat one (~200 live rooms). The DB row
     * is untouched — this is the read-time shim, not a migration — but it means
     * the admin UI has exactly one shape to render and cannot re-save a legacy
     * blob it half-understood.
     */
    static async getAll(gameRoomId?: string): Promise<any[]> {
        const db = await getDatabase();
        const rows = gameRoomId
            ? await db.all('SELECT * FROM tournaments WHERE game_room_id = ?', gameRoomId)
            : await db.all('SELECT * FROM tournaments');
        // W39 — the invite code is a SECRET (it lets anyone onto an invite-only
        // roster) and this list is public; the host reads it from the admin
        // roster route instead.
        return rows.map(({ invite_code: _inviteCode, ...row }: any) => ({
            ...row,
            platform_rules: JSON.stringify(parseTournamentRules(row)),
        }));
    }

    /**
     * Creates a new tournament.
     */
    static async create(data: {
        id: string;
        name: string;
        type: string;
        mode?: string;
        cadence: any;
        platform_rules?: any;
        guild_id?: string;
        discord_channel_id?: string;
        /** v2.226.0 (E16) — raw per-kind overrides; omitted (update) = unchanged. */
        discord_announce_routes?: string | null;
        discord_role_id?: string;
        is_active?: boolean;
        display_order?: number;
        max_active_games?: number;
        cleanup_rule?: any;
        game_room_id?: string;
        winner_picks?: boolean;
        auto_pick?: boolean;
        eligibility_days?: number;
        winner_pick_window_min?: number;
        runnerup_pick_window_min?: number;
        /** Next-win disposition (v2.9x) — default ON = today's behavior (a
         *  winner may win the same slot back-to-back). OFF blocks their
         *  'use-my-queue' path only; nominate/forfeit still honored. */
        allow_dynasty?: boolean;
        format?: string;
        /** v2.165.0 (ADR 0027) — Open play (default) or Sanctioned play. */
        integrity_mode?: 'open' | 'sanctioned';
        /** v2.165.0 — a partial Sanctioned rule set; normalised on save. */
        sanctioned_rules?: Record<string, unknown> | null;
        /** v2.167.0 (ADR 0029) — attempts per player per table; null = unlimited, omitted (update) = unchanged. */
        max_attempts?: number | null;
        /** v2.169.0 (W20) — flagged event scores: 'prevent' (default) or 'flag'. */
        witness_flag_mode?: 'prevent' | 'flag';
        /** W123.2 (ADR 0050) — keep midnight games off the board, in either mode; default off. */
        refuse_midnight?: boolean;
        cooldown_overrides_enabled?: boolean;
        /** v2.178.0 (W38) — "Players press Start attempts first"; default off. */
        require_attempt_start?: boolean;
        /** W126 — practice games per player per table while paused; null (default) = no pausing, 0 = unlimited. */
        practice_games?: number | null;
        /** v2.179.0 (W39) — entry: every room member (default) or the roster only. */
        entry_mode?: 'members' | 'invited';
        /** v2.179.0 (W39) — the self-serve ways onto the roster. */
        entry_methods?: { link: boolean; request: boolean };
    } & SeasonInput): Promise<void> {
        const db = await getDatabase();
        const season = resolveSeason(data, null, data.format, data.cadence);
        const poll = resolvePoll(data, null, data.format, data.cadence);
        if (poll) data = { ...data, ...POLL_FORCED };
        await db.run(
            `INSERT INTO tournaments (id, name, type, mode, cadence, platform_rules, guild_id, discord_channel_id, discord_role_id, is_active, display_order, max_active_games, cleanup_rule, game_room_id, winner_picks, auto_pick, eligibility_days, winner_pick_window_min, runnerup_pick_window_min, allow_dynasty, integrity_mode, sanctioned_rules, max_attempts, witness_flag_mode)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            data.id, data.name, data.type, data.mode || 'pinball',
            JSON.stringify(data.cadence),
            // ADR 0016 P2 §2 — every writer emits the two-axis shape. Normalising
            // here (not only in the Zod schema) covers non-HTTP callers too.
            JSON.stringify(normalizeTournamentRulesInput(data.platform_rules)),
            data.guild_id, data.discord_channel_id, data.discord_role_id,
            data.is_active ? 1 : 0, data.display_order ?? 0, data.max_active_games ?? 1,
            JSON.stringify(data.cleanup_rule || { mode: 'retain', count: 0 }),
            data.game_room_id || null,
            (data.winner_picks ?? true) ? 1 : 0,
            (data.auto_pick ?? true) ? 1 : 0,
            data.eligibility_days ?? 120,
            data.winner_pick_window_min ?? 60,
            data.runnerup_pick_window_min ?? 30,
            (data.allow_dynasty ?? true) ? 1 : 0,
            normalizeIntegrityMode(data.integrity_mode),
            data.sanctioned_rules ? JSON.stringify(normalizeSanctionedRules(data.sanctioned_rules)) : null,
            normalizeMaxAttempts(data.max_attempts),
            normalizeWitnessFlagMode(data.witness_flag_mode),
        );
        if (data.refuse_midnight) {
            await db.run('UPDATE tournaments SET refuse_midnight = 1 WHERE id = ?', data.id);
        }
        if (data.cooldown_overrides_enabled) {
            await db.run('UPDATE tournaments SET cooldown_overrides_enabled = 1 WHERE id = ?', data.id);
        }
        if (data.require_attempt_start) {
            await db.run('UPDATE tournaments SET require_attempt_start = 1 WHERE id = ?', data.id);
        }
        // W126 — off (NULL) unless the host asked for it.
        const practiceGames = normalizePracticeGames(data.practice_games);
        if (practiceGames != null) {
            await db.run('UPDATE tournaments SET practice_games = ? WHERE id = ?', practiceGames, data.id);
        }
        // E16 (v2.226.0) — per-kind announcement overrides, canonicalised
        // through the column's serializer ('' -> NULL).
        if (data.discord_announce_routes) {
            await db.run(
                'UPDATE tournaments SET discord_announce_routes = ? WHERE id = ?',
                serializeTournamentAnnounceRoutes(data.discord_announce_routes) || null, data.id,
            );
        }
        if (data.entry_mode !== undefined || data.entry_methods !== undefined) {
            const { TournamentEntryService } = await import('./TournamentEntryService.js');
            await TournamentEntryService.setConfig(
                data.id, data.entry_mode ?? 'members', data.entry_methods ?? { link: false, request: false },
            );
        }
        if (poll) await this.applyPoll(data.id, poll);
        if (season) await this.applySeason(data.id, data.name, data.game_room_id ?? null, season, null);
        // v2.56.0: the room-scoped gate is now "any tournament in this room has
        // winner-picks on", so CREATE can flip it (a room's first winner-picks
        // tournament). Bust the room's cached entries the same way update() does.
        if (data.game_room_id) PickAwardGate.invalidate(data.game_room_id);
    }

    /**
     * Updates an existing tournament by ID.
     */
    static async update(id: string, data: {
        name: string;
        type: string;
        mode?: string;
        cadence: any;
        platform_rules?: any;
        guild_id?: string;
        discord_channel_id?: string;
        /** v2.226.0 (E16) — raw per-kind overrides; omitted (update) = unchanged. */
        discord_announce_routes?: string | null;
        discord_role_id?: string;
        is_active?: boolean;
        display_order?: number;
        max_active_games?: number;
        cleanup_rule?: any;
        game_room_id?: string;
        winner_picks?: boolean;
        auto_pick?: boolean;
        eligibility_days?: number;
        winner_pick_window_min?: number;
        runnerup_pick_window_min?: number;
        allow_dynasty?: boolean;
        format?: string;
        /** v2.165.0 (ADR 0027) — omitted = unchanged. */
        integrity_mode?: 'open' | 'sanctioned';
        /** v2.165.0 — omitted = unchanged, null = back to the defaults. */
        sanctioned_rules?: Record<string, unknown> | null;
        /** v2.167.0 (ADR 0029) — attempts per player per table; null = unlimited, omitted (update) = unchanged. */
        max_attempts?: number | null;
        /** v2.169.0 (W20) — omitted = unchanged. */
        witness_flag_mode?: 'prevent' | 'flag';
        /** W123.2 (ADR 0050) — omitted = unchanged. */
        refuse_midnight?: boolean;
        cooldown_overrides_enabled?: boolean;
        /** v2.178.0 (W38) — omitted = unchanged. */
        require_attempt_start?: boolean;
        /** W126 — omitted = unchanged, null = players cannot pause, 0 = unlimited practice. */
        practice_games?: number | null;
        /** v2.179.0 (W39) — omitted = unchanged. */
        entry_mode?: 'members' | 'invited';
        /** v2.179.0 (W39) — omitted = unchanged. */
        entry_methods?: { link: boolean; request: boolean };
    } & SeasonInput): Promise<void> {
        const db = await getDatabase();
        const stored = await db.get('SELECT * FROM tournaments WHERE id = ?', id);
        if (stored && data.format !== undefined) {
            const storedFormat = stored.format === 'event' ? 'event' : 'rotation';
            const requested = data.format === 'event' ? 'event' : 'rotation';
            if (storedFormat !== requested) throw new TournamentFormatLockedError(storedFormat, requested);
        }
        const season = resolveSeason(data, stored ?? null, data.format, data.cadence);
        const poll = resolvePoll(data, stored ?? null, data.format, data.cadence);
        if (poll) data = { ...data, ...POLL_FORCED };
        // Integrity mode: the form may not know about it yet, so an omitted
        // key keeps what is stored rather than resetting a Sanctioned
        // tournament to Open on an unrelated edit.
        const integrityMode = data.integrity_mode !== undefined
            ? normalizeIntegrityMode(data.integrity_mode)
            : normalizeIntegrityMode(stored?.integrity_mode);
        const sanctionedRules = data.sanctioned_rules === undefined
            ? (stored?.sanctioned_rules ?? null)
            : (data.sanctioned_rules === null ? null : JSON.stringify(normalizeSanctionedRules(data.sanctioned_rules)));
        // Limited attempts (ADR 0029): same omission rule — omitted keeps the
        // stored limit, null switches it off.
        const maxAttempts = data.max_attempts === undefined
            ? normalizeMaxAttempts(stored?.max_attempts)
            : normalizeMaxAttempts(data.max_attempts);
        const witnessFlagMode = data.witness_flag_mode === undefined
            ? normalizeWitnessFlagMode(stored?.witness_flag_mode)
            : normalizeWitnessFlagMode(data.witness_flag_mode);
        await db.run(
            `UPDATE tournaments SET name = ?, type = ?, mode = ?, cadence = ?, platform_rules = ?, guild_id = ?, discord_channel_id = ?, discord_role_id = ?, is_active = ?, display_order = ?, max_active_games = ?, cleanup_rule = ?, game_room_id = ?, winner_picks = ?, auto_pick = ?, eligibility_days = ?, winner_pick_window_min = ?, runnerup_pick_window_min = ?, allow_dynasty = ?, integrity_mode = ?, sanctioned_rules = ?, max_attempts = ?, witness_flag_mode = ?
             WHERE id = ?`,
            data.name, data.type, data.mode || 'pinball',
            // W33: an event's cadence never carries a cron (non-HTTP callers skip the Zod refine).
            JSON.stringify(stored?.format === 'event' ? withoutCron(data.cadence) : data.cadence),
            // ADR 0016 P2 §2 — every writer emits the two-axis shape. Normalising
            // here (not only in the Zod schema) covers non-HTTP callers too.
            JSON.stringify(normalizeTournamentRulesInput(data.platform_rules)),
            data.guild_id, data.discord_channel_id, data.discord_role_id,
            data.is_active ? 1 : 0, data.display_order ?? 0, data.max_active_games ?? 1,
            JSON.stringify(data.cleanup_rule || { mode: 'retain', count: 0 }),
            data.game_room_id || null,
            (data.winner_picks ?? true) ? 1 : 0,
            (data.auto_pick ?? true) ? 1 : 0,
            data.eligibility_days ?? 120,
            data.winner_pick_window_min ?? 60,
            data.runnerup_pick_window_min ?? 30,
            (data.allow_dynasty ?? true) ? 1 : 0,
            integrityMode,
            sanctionedRules,
            maxAttempts,
            witnessFlagMode,
            id
        );
        // W147 — no longer Sanctioned: the iScored scores refused so far may land
        // on the open cards, never on the ones that already finished.
        if (normalizeIntegrityMode(stored?.integrity_mode) === 'sanctioned' && integrityMode !== 'sanctioned') {
            await db.run(
                `UPDATE games SET iscored_scores_refused = 1 WHERE tournament_id = ? AND status IN ('COMPLETED', 'ARCHIVED')`, id,
            );
        }
        // E16 (v2.226.0) — omitted = unchanged; '' / null clears the overrides.
        if (data.discord_announce_routes !== undefined) {
            await db.run(
                'UPDATE tournaments SET discord_announce_routes = ? WHERE id = ?',
                serializeTournamentAnnounceRoutes(data.discord_announce_routes) || null, id,
            );
        }
        // W123.2 — same omission rule: a form that predates the box never unticks it.
        if (data.refuse_midnight !== undefined) {
            await db.run('UPDATE tournaments SET refuse_midnight = ? WHERE id = ?', data.refuse_midnight ? 1 : 0, id);
        }
        // A6 - same omission rule. Turned off, waiting requests close at once
        // (`CooldownOverrideService.settle`, below, after the poll fields).
        if (data.cooldown_overrides_enabled !== undefined) {
            await db.run('UPDATE tournaments SET cooldown_overrides_enabled = ? WHERE id = ?', data.cooldown_overrides_enabled ? 1 : 0, id);
        }
        // W38 — same omission rule as the other integrity fields.
        if (data.require_attempt_start !== undefined) {
            await db.run('UPDATE tournaments SET require_attempt_start = ? WHERE id = ?', data.require_attempt_start ? 1 : 0, id);
        }
        // W126 — same omission rule. Turning practice off leaves the practice
        // games already played as they are (they never count afterwards) and
        // any open pause simply stops producing practice (`insertAtomic`
        // reads the column).
        if (data.practice_games !== undefined) {
            await db.run('UPDATE tournaments SET practice_games = ? WHERE id = ?', normalizePracticeGames(data.practice_games), id);
        }
        // W39 — same omission rule: a form that predates the entry setting
        // must never turn an invite-only tournament back into an open one.
        if (data.entry_mode !== undefined || data.entry_methods !== undefined) {
            const { TournamentEntryService } = await import('./TournamentEntryService.js');
            const current = await TournamentEntryService.getConfig(id);
            await TournamentEntryService.setConfig(
                id,
                data.entry_mode ?? current?.mode ?? 'members',
                data.entry_methods ?? current?.methods ?? { link: false, request: false },
            );
        }
        if (poll) {
            await this.applyPoll(id, poll);
        } else if (data.poll_picks === false && stored?.poll_picks) {
            // Switched off. The poll queue rows are kept (a re-enable picks them up).
            await db.run('UPDATE tournaments SET poll_picks = 0 WHERE id = ?', id);
        }
        if (season) {
            await this.applySeason(id, data.name, data.game_room_id ?? stored?.game_room_id ?? null, season, stored ?? null);
        } else if (data.season_table_count === null && stored?.season_table_count != null) {
            // Switched off. The standings group is kept (and stays linked) so
            // switching the season back on picks the same group up again.
            await db.run('UPDATE tournaments SET season_table_count = NULL WHERE id = ?', id);
        }
        // Sprint 13: winner_picks may have flipped — bust cached PickAwardGate
        // entries for this tournament's room so the next consumer hits fresh state.
        if (data.game_room_id) PickAwardGate.invalidate(data.game_room_id);
        // Cooldown exceptions, picks or the cooldown itself may just have been
        // changed: requests that no longer make sense close now (A6).
        const { CooldownOverrideService } = await import('./CooldownOverrideService.js');
        await CooldownOverrideService.settle({ tournamentId: id });
    }

    /** Persist a validated Pick-by-poll block (ADR 0026). */
    private static async applyPoll(id: string, poll: ResolvedPoll): Promise<void> {
        const db = await getDatabase();
        await db.run(
            `UPDATE tournaments SET poll_picks = 1, poll_opens_before_h = ?, poll_closes_before_h = ?, poll_tie_rule = ?
              WHERE id = ?`,
            poll.opens_before_h, poll.closes_before_h, poll.tie_rule, id,
        );
    }

    /**
     * Persist a validated season block and keep its standings group in step
     * (plan §4). Creates the group when the tournament has none (or the stored
     * id no longer resolves); otherwise propagates best_n (= table count) and
     * invalidates the group's cache — a config change the data watermark does
     * not cover. The group's scoring (`rank_method`, `points_top`) is SEEDED
     * on create (Countdown, 50 for 1st) and thereafter owned by the Rankings
     * page — a season save never touches it (owner ruling 2026-10-17, v2.161.1).
     */
    private static async applySeason(
        id: string,
        name: string,
        gameRoomId: string | null,
        season: ResolvedSeason,
        stored: any | null,
    ): Promise<void> {
        const db = await getDatabase();
        await db.run('UPDATE tournaments SET season_table_count = ? WHERE id = ?', season.table_count, id);

        const { RankingService } = await import('./RankingService.js');
        const existingGroupId: string | null = stored?.season_ranking_group_id ?? null;
        const existingGroup = existingGroupId
            ? await db.get('SELECT id, best_n FROM ranking_groups WHERE id = ?', existingGroupId)
            : null;

        if (!existingGroup) {
            const { randomUUID } = await import('crypto');
            const groupId = randomUUID();
            await RankingService.create({
                id: groupId,
                name: `${name} — Season`,
                rank_method: 'best_game_linear',
                best_n: season.table_count,
                min_games: 1,
                tournament_ids: [id],
                game_room_id: gameRoomId ?? undefined,
                points_top: SEASON_POINTS_TOP_SEED,
                include_archived: true,
            });
            await db.run('UPDATE tournaments SET season_ranking_group_id = ? WHERE id = ?', groupId, id);
            return;
        }

        if (existingGroup.best_n !== season.table_count) {
            await db.run(
                'UPDATE ranking_groups SET best_n = ? WHERE id = ?',
                season.table_count, existingGroup.id,
            );
            await RankingService.invalidate(existingGroup.id);
        }
    }

    /**
     * S7 — focused pause/resume toggle. Flips `is_active` only, avoiding the
     * full-row `update()` (which requires every column and would clobber a
     * concurrent config edit). Callers MUST follow with `Scheduler.reload()`
     * — that is what actually registers/removes the maintenance cron task.
     */
    static async setActive(id: string, isActive: boolean): Promise<void> {
        const db = await getDatabase();
        const row = await db.get('SELECT game_room_id FROM tournaments WHERE id = ?', id);
        await db.run('UPDATE tournaments SET is_active = ? WHERE id = ?', isActive ? 1 : 0, id);
        // winner_picks is unchanged here, but be consistent with update() and
        // bust the room's PickAwardGate cache so no consumer reads stale state.
        if (row?.game_room_id) PickAwardGate.invalidate(row.game_room_id);
    }

    /**
     * Deletes a tournament by ID.
     */
    static async delete(id: string): Promise<void> {
        const db = await getDatabase();
        const row = await db.get('SELECT game_room_id, season_ranking_group_id FROM tournaments WHERE id = ?', id);
        // FK enforcement (S3): games.tournament_id is NO ACTION, so the bare
        // tournament delete throws while any games row still references it (e.g.
        // COMPLETED games — the route's 409 guard only blocks ACTIVE/QUEUED).
        // Unlink each game's retained score rows (ADR 0005 — preserve history),
        // drop the games + caches, then the tournament. ranking_group_tournaments
        // self-cleans via ON DELETE CASCADE. One transaction for atomicity.
        await db.exec('BEGIN');
        try {
            const games = await db.all('SELECT id FROM games WHERE tournament_id = ?', id);
            for (const g of games) {
                await db.run('UPDATE submissions SET game_id = NULL WHERE game_id = ?', g.id);
                await db.run('UPDATE score_history SET game_id = NULL WHERE game_id = ?', g.id);
                await db.run('UPDATE global_scores SET origin_game_id = NULL WHERE origin_game_id = ?', g.id);
                await db.run('DELETE FROM scores WHERE game_id = ?', g.id);
                await db.run('DELETE FROM leaderboard_cache WHERE game_id = ?', g.id);
            }
            await db.run('DELETE FROM games WHERE tournament_id = ?', id);
            await db.run('DELETE FROM tournaments WHERE id = ?', id);
            // Season standings group (plan §4): the junction row cascades with
            // the tournament, the group row itself is ours to delete.
            if (row?.season_ranking_group_id) {
                await db.run('DELETE FROM ranking_groups WHERE id = ?', row.season_ranking_group_id);
            }
            await db.exec('COMMIT');
        } catch (err) {
            await db.exec('ROLLBACK');
            throw err;
        }
        if (row?.game_room_id) PickAwardGate.invalidate(row.game_room_id);
    }
}
