import { getDatabase } from '../database/database.js';
import { TournamentEngine } from '../engine/TournamentEngine.js';
import { catalogueTypeMatchesTournamentMode } from '../utils/tournamentMode.js';
import {
    parsePlatformsList, parseTournamentRules, firstQualifyingVariant, type QualificationVariant,
} from '../utils/platformRules.js';
import { RoomGameTagsService } from './RoomGameTagsService.js';
import { PickAwardGate } from './PickAwardGate.js';
import { QUEUE_ORDER_SQL, queueOrderSql } from '../utils/queueOrder.js';
import { roomLobbyUrl } from '../utils/publicLinks.js';
import type { PickException } from './CooldownOverrideService.js';

/**
 * The ONE eligibility pipeline behind every "put this game in a player's
 * queue" path (v2.121.0).
 *
 * Extracted verbatim from `POST /:roomId/pick-game`'s pre-branch checks so
 * the admin queue-on-behalf endpoint + the `/nominate-picker queue` slash
 * subcommand cannot drift from what a player picking for themselves gets.
 * Step order, wording and HTTP statuses are preserved exactly — the web
 * route now calls this and keeps its own membership/placeholder/activation
 * branch below it.
 *
 * NOT folded in here on purpose:
 *   - `RoomMembershipService.addMember` — a side effect of a PLAYER acting,
 *     not of a game becoming queued. It stays in the player route, in its
 *     original position.
 *   - the already-ACTIVE twin guard — `findActiveTwin` below is exported
 *     separately because the player route runs it AFTER that membership
 *     write, and folding it in would reorder the side effect.
 */

/**
 * Max games one player may hold in one tournament's queue.
 *
 * Raised 5 → 30 in v2.126.0 (owner ask): with the hold model a queued pick is
 * never dropped for cooldown, so a deep queue is now a "set it and forget it"
 * plan rather than a list that quietly erodes. Every enforcement AND display
 * site imports this — no path may hardcode the number again.
 */
export const PICK_QUEUE_MAX = 30;

/**
 * Pick by poll (ADR 0026): a tournament with `poll_picks = 1` takes its tables
 * from the weekly community poll, which is the ONLY queue writer. Both player
 * pick paths (web POST /:roomId/pick-game and Discord /pick-game) call this
 * BEFORE any write. Returns the refusal sentence, or null when the tournament
 * may be picked into. Admin on-behalf queue paths deliberately do not call it.
 */
export async function pollPickedRefusal(tournamentId: string): Promise<string | null> {
    const db = await getDatabase();
    const row = await db.get(
        `SELECT t.name, t.poll_picks, gr.slug
           FROM tournaments t LEFT JOIN game_rooms gr ON gr.id = t.game_room_id
          WHERE t.id = ?`,
        tournamentId,
    ) as { name: string; poll_picks: number | null; slug: string | null } | undefined;
    if (!row || !row.poll_picks) return null;
    const where = row.slug ? ` Vote in the Lobby: ${roomLobbyUrl(row.slug)}` : '';
    return `**${row.name}** picks its tables by community poll.${where}`;
}

/**
 * What a poll-picked tournament says about its queue, in plain words (A30).
 * ONE source for the facts and the wording: Discord `/view-queue` and the
 * Picks page banner both show this line, so they cannot disagree. Null when
 * the tournament is not poll-picked.
 *
 * "Next up" is the first QUEUED row by the shared queue order, whoever queued
 * it (a poll's winner has no picker; an admin may also queue on behalf). The
 * week is the slot of the poll that queued it (`result_queued_game_id`).
 */
export async function pollPickedStatusLine(tournamentId: string): Promise<string | null> {
    const db = await getDatabase();
    const t = await db.get(
        'SELECT name, poll_picks FROM tournaments WHERE id = ?', tournamentId,
    ) as { name: string; poll_picks: number | null } | undefined;
    if (!t || !t.poll_picks) return null;
    const head = `${t.name} is picked by poll.`;

    const next = await db.get(
        `SELECT g.id, g.name FROM games g
          WHERE g.tournament_id = ? AND g.status = 'QUEUED' AND g.name != '[Pending Pick]'
          ORDER BY ${queueOrderSql('g')} LIMIT 1`,
        tournamentId,
    ) as { id: string; name: string } | undefined;
    if (next) {
        const poll = await db.get(
            'SELECT slot_no FROM season_polls WHERE tournament_id = ? AND result_queued_game_id = ?',
            tournamentId, next.id,
        ) as { slot_no: number } | undefined;
        return `${head} Next up: ${next.name}${poll ? `, from the week ${poll.slot_no} poll` : ''}.`;
    }

    const open = await db.get(
        "SELECT slot_no FROM season_polls WHERE tournament_id = ? AND status = 'open' ORDER BY slot_no LIMIT 1",
        tournamentId,
    ) as { slot_no: number } | undefined;
    if (open) return `${head} Nothing is queued yet; the week ${open.slot_no} poll is open now, so vote in the Lobby.`;
    return `${head} Nothing is queued yet; the next poll has not opened.`;
}

/** Re-exported so queue call sites have one import for "the queue rules". */
export { QUEUE_ORDER_SQL, queueOrderSql } from '../utils/queueOrder.js';

export type PickQueueRejectionReason =
    | 'TOURNAMENT_NOT_FOUND'
    | 'PICK_AWARD_DISABLED'
    | 'GAME_NOT_FOUND'
    | 'MODE_MISMATCH'
    | 'PLATFORM_RESTRICTED'
    | 'COOLDOWN'
    | 'QUEUE_FULL'
    | 'DUPLICATE_IN_QUEUE'
    | 'ALREADY_ACTIVE'
    | 'TABLE_MISMATCH';

export interface PickEligibilityFailure {
    ok: false;
    reason: PickQueueRejectionReason;
    /** Ready-to-render copy — the exact strings the web route already replied with. */
    message: string;
    /** HTTP status the web routes answer with (unchanged by the extraction). */
    status: number;
    /** COOLDOWN: days until the game can play here again (A6). */
    daysLeft?: number;
    /** COOLDOWN: the player's own queued copy an admin already allowed once (A6). */
    grantedGameId?: string;
    /** DUPLICATE_IN_QUEUE: the copy they already have. */
    existingGameId?: string;
}

export interface PickEligibilitySuccess {
    ok: true;
    /** Tournament row: id, name, type, mode, max_active_games, platform_rules, game_room_id, eligibility_days. */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    tournament: any;
    /** Catalogue-canonical spelling of the requested game. */
    gameName: string;
    styleId: string | undefined;
    /** The exact catalogue row the pick named (A51.2); null on a name-only pick. */
    globalGameId: string | null;
    /** The VPS table the pick named (A51.2); null = any of its tables. */
    vpsTableId: string | null;
    /** Set when the game is in cooldown and the caller asked with `allowCooldown` (A6). */
    cooldownDaysLeft: number | null;
}

export type PickEligibilityResult = PickEligibilitySuccess | PickEligibilityFailure;

export interface PickEligibilityInput {
    roomId: string;
    tournamentId: string;
    gameName: string;
    /** Whose queue this lands in — the invoker for self-picks, the target for on-behalf. */
    forUserId: string;
    /**
     * Reject when `forUserId` already holds this game in this tournament's
     * queue. OFF for the player route: pre-v2.121.0 `POST /pick-game` had no
     * such guard and "behaviour unchanged" is the extraction's contract. ON
     * for the admin on-behalf paths, where silently double-queueing someone
     * else's pick is the failure mode an admin would actually hit.
     */
    rejectDuplicateInQueue?: boolean;
    /**
     * A6: a game in cooldown passes (with `cooldownDaysLeft` set) instead of
     * being refused, because the caller is about to queue it on hold.
     */
    allowCooldown?: boolean;
    /**
     * A51.2 (v2.307.0): the exact catalogue game. Authoritative over
     * `gameName` when given (the stored name is that row's name); it must be
     * an approved row the tournament allows. Absent = the name path.
     */
    globalGameId?: string | null;
    /**
     * A51.2: one of that game's VPS tables (`global_game_tables`), a
     * suggestion stored on the room game, never a rule. Without
     * `globalGameId` the table names its game, which must carry `gameName`.
     */
    vpsTableId?: string | null;
}

/**
 * Days until `gameName` clears its cooldown in `tournamentId`, given the date
 * it was last played.
 *
 * Pure so the batched availability endpoint (which resolves last-played dates
 * for the whole pick list in ONE query) can share the arithmetic without
 * degenerating into a query per game.
 *
 * `minDays` is the floor: the availability list wants 0 ("available now"),
 * the rejection/held copy wants 1 ("one more day"), and that one-character
 * difference is the whole reason the two copies drifted.
 */
export function cooldownDaysFromLastPlayed(
    lastPlayedIso: string | null | undefined,
    eligibilityDays: number,
    opts: { minDays?: number; now?: number } = {},
): number {
    const minDays = opts.minDays ?? 0;
    const now = opts.now ?? Date.now();
    if (!lastPlayedIso) return minDays;
    const availableDate = new Date(lastPlayedIso);
    availableDate.setDate(availableDate.getDate() + eligibilityDays);
    return Math.max(minDays, Math.ceil((availableDate.getTime() - now) / (1000 * 60 * 60 * 24)));
}

/**
 * The per-game form: resolves the last non-QUEUED run of `gameName` in this
 * tournament, then applies `cooldownDaysFromLastPlayed`. Used for the single
 * game a caller is asking about (a rejected pick, a held queue row) — never in
 * a loop over the catalogue.
 */
export async function cooldownDaysRemaining(
    tournamentId: string,
    gameName: string,
    opts: { eligibilityDays?: number; minDays?: number; globalGameId?: string | null } = {},
): Promise<number> {
    const db = await getDatabase();
    let eligibilityDays = opts.eligibilityDays;
    if (eligibilityDays === undefined) {
        const t = await db.get('SELECT eligibility_days FROM tournaments WHERE id = ?', tournamentId);
        eligibilityDays = t?.eligibility_days ?? 120;
    }
    // A51.2: with a catalogue id, a FINISHED run linked to ANOTHER game of
    // the same name is not this game's cooldown (`isGameEligible`'s rule; an
    // unlinked run and a live run still count).
    const lastPlayed = await db.get(
        `SELECT start_date FROM games
         WHERE tournament_id = ? AND name = ? COLLATE NOCASE AND status != 'QUEUED'
           AND NOT (? IS NOT NULL AND global_game_id IS NOT NULL AND global_game_id != ? AND status != 'ACTIVE')
         ORDER BY start_date DESC LIMIT 1`,
        tournamentId, gameName, opts.globalGameId ?? null, opts.globalGameId ?? null,
    );
    // No prior run at all → the full window is the honest answer for the
    // rejection copy, and the caller only asks when eligibility already failed.
    if (!lastPlayed?.start_date) return eligibilityDays as number;
    return cooldownDaysFromLastPlayed(lastPlayed.start_date, eligibilityDays as number, { minDays: opts.minDays });
}

/**
 * Renumber one player's queue in one tournament to a gapless 1..N.
 *
 * Called from every path that REMOVES or PROMOTES a queued row — the player
 * and admin deletes, and all three engine consumption sites. Pre-v2.126.0 only
 * the reorder endpoint renumbered, so deleting position 2 of [1,2,3] left
 * [1,3] and the next add landed at 4; positions displayed as an array index
 * hid it, but the stored numbers drifted further apart on every edit.
 *
 * Ordering is `queue_order ASC, rowid ASC` — the STORED positions, not the
 * hold-aware activation order. Compaction is bookkeeping: it must never
 * silently rewrite a player's intended sequence just because one row is
 * currently held.
 */
export async function compactQueue(tournamentId: string, pickerDiscordId: string | null | undefined): Promise<void> {
    if (!pickerDiscordId) return;
    const db = await getDatabase();
    const rows = await db.all(
        `SELECT id FROM games
         WHERE tournament_id = ? AND status = 'QUEUED' AND name != '[Pending Pick]'
           AND picker_discord_id = ?
         ORDER BY queue_order ASC, rowid ASC`,
        tournamentId, pickerDiscordId,
    ) as Array<{ id: string }>;
    let next = 1;
    for (const row of rows) {
        await db.run('UPDATE games SET queue_order = ? WHERE id = ?', next++, row.id);
    }
}

/**
 * Steps 1-6 of the player pick flow: tournament resolution, pick-award gate,
 * catalogue lookup, mode match, platform rules, cooldown, queue cap
 * (+ the optional duplicate guard).
 */
export async function checkPickQueueEligibility(input: PickEligibilityInput): Promise<PickEligibilityResult> {
    const { roomId, tournamentId, gameName, forUserId } = input;
    const db = await getDatabase();

    // 1. Verify tournament belongs to this room and is active
    const tournament = await db.get(
        'SELECT id, name, type, mode, max_active_games, platform_rules, game_room_id, eligibility_days FROM tournaments WHERE id = ? AND game_room_id = ? AND is_active = 1',
        tournamentId, roomId,
    );
    if (!tournament) {
        return { ok: false, reason: 'TOURNAMENT_NOT_FOUND', status: 404, message: 'Tournament not found or inactive' };
    }

    // 1a. Pick-award gate — mirrors the Discord-command gate so no path can
    //     re-enable a flow admins have opted out of.
    const pickEnabled = await PickAwardGate.isEnabled(tournament.game_room_id, tournament.id);
    if (!pickEnabled) {
        return { ok: false, reason: 'PICK_AWARD_DISABLED', status: 403, message: 'Winner picks is turned off for this tournament' };
    }

    // 2. Look up game in catalogue — EVERY approved row for this name (a name
    //    can hold several catalogue variants: genuinely different games that
    //    happen to share a title, e.g. an "Original" VPX fan table and a
    //    "Zen Studios" FX Classic release both named "The Walking Dead").
    //    Pre-v2.144.1 this took an arbitrary row via `LIMIT 1`, so whichever
    //    row SQLite happened to return decided mode-match and platform-rules
    //    for the WHOLE pick — a fully-qualifying sibling variant could be
    //    rejected because the arbitrary row it landed on didn't qualify.
    //
    //    A51.2: a pick that names its catalogue row (or a VPS table, which
    //    names its row) is judged on THAT row alone.
    const chosen = await resolveChosenCatalogueRow(input);
    if (chosen && !chosen.ok) return chosen;
    const chosenRow = chosen?.ok ? chosen.row : null;
    const gameLibRows: Array<{ name: string; mode: string | null; platforms: string | null; features: string | null }> = chosenRow
        ? [chosenRow]
        : await db.all(
            `SELECT name, type AS mode, platforms, features FROM global_games
             WHERE LOWER(name) = LOWER(?) AND status = 'approved'`,
            gameName,
        );
    if (gameLibRows.length === 0) {
        return { ok: false, reason: 'GAME_NOT_FOUND', status: 404, message: `Game "${gameName}" not found in the catalogue` };
    }
    const chosenId: string | null = chosenRow?.id ?? null;
    const chosenTable: string | null = chosen?.ok ? chosen.vpsTableId : null;

    // 3+4. Mode match, then platform rules. Game's effective platforms =
    //    catalogue ∪ room tags; features carry the device-axis availability
    //    the fold moved out of `platforms` (ADR 0016 catalogue phase §4).
    //    Room tags are a fact about the NAME (not one catalogue row) so they
    //    apply to every variant equally. Evaluated PER ROW so one variant's
    //    platforms are never paired with another's features (v2.144.1) — the
    //    pick is eligible iff SOME row passes both checks.
    const platformRules = parseTournamentRules(tournament);
    const roomTags = await RoomGameTagsService.getTagsForGameName(roomId, chosenRow?.name ?? gameName);
    const variants: Array<QualificationVariant & { name: string }> = gameLibRows.map(r => ({
        name: r.name,
        mode: r.mode,
        platforms: parsePlatformsList(r.platforms || '[]'),
        features: parsePlatformsList(r.features || '[]'),
    }));

    const qualifying = firstQualifyingVariant(variants, tournament.mode, platformRules, roomTags);
    if (!qualifying) {
        // No variant qualifies. Diagnose off the FIRST row — the same
        // arbitrary row the pre-fix `LIMIT 1` query would have returned — so
        // the rejection copy stays sensible: mode mismatch beats platform
        // restriction when both would apply to it.
        const first = variants[0]!;
        if (!catalogueTypeMatchesTournamentMode(first.mode, tournament.mode)) {
            return {
                ok: false, reason: 'MODE_MISMATCH', status: 400,
                message: `Game mode "${first.mode}" does not match tournament mode "${tournament.mode}"`,
            };
        }
        return {
            ok: false, reason: 'PLATFORM_RESTRICTED', status: 400,
            message: platformRules.restrictedText || 'This game is not available for this tournament type (platform restriction)',
        };
    }
    const gameLibEntry = { name: qualifying.name };

    // 5. Check cooldown (eligibility)
    const engine = TournamentEngine.getInstance();
    const isEligible = await engine.isGameEligible(tournamentId, gameLibEntry.name, undefined, { globalGameId: chosenId });
    let cooldownDaysLeft: number | null = null;
    if (!isEligible) {
        const daysRemaining = await cooldownDaysRemaining(tournamentId, gameLibEntry.name, {
            eligibilityDays: tournament.eligibility_days ?? undefined,
            minDays: 1,
            globalGameId: chosenId,
        });
        cooldownDaysLeft = daysRemaining;
        if (!input.allowCooldown) {
            const granted = await db.get(
                `SELECT id FROM games
                 WHERE tournament_id = ? AND status = 'QUEUED' AND name != '[Pending Pick]'
                   AND picker_discord_id = ? AND LOWER(name) = LOWER(?) AND cooldown_override_granted_at IS NOT NULL
                   AND (? IS NULL OR global_game_id IS NULL OR global_game_id = ?)
                 LIMIT 1`,
                tournamentId, forUserId, gameLibEntry.name, chosenId, chosenId,
            ) as { id: string } | undefined;
            return {
                ok: false, reason: 'COOLDOWN', status: 400, daysLeft: daysRemaining,
                ...(granted ? { grantedGameId: granted.id } : {}),
                message: `"${gameLibEntry.name}" is in cooldown for ${daysRemaining} more day${daysRemaining === 1 ? '' : 's'}`,
            };
        }
    }

    // 6. Check queue limit (PICK_QUEUE_MAX per user per tournament)
    const queueCount = await db.get(
        `SELECT COUNT(*) as count FROM games
         WHERE tournament_id = ? AND status = 'QUEUED'
           AND picker_discord_id = ? AND name != '[Pending Pick]'`,
        tournamentId, forUserId,
    );
    if ((queueCount?.count ?? 0) >= PICK_QUEUE_MAX) {
        return {
            ok: false, reason: 'QUEUE_FULL', status: 400,
            message: `Queue limit reached (max ${PICK_QUEUE_MAX} games per tournament)`,
        };
    }

    // 6b. Optional duplicate guard — see `rejectDuplicateInQueue`.
    if (input.rejectDuplicateInQueue) {
        const dup = await db.get(
            `SELECT id FROM games
             WHERE tournament_id = ? AND status = 'QUEUED' AND name != '[Pending Pick]'
               AND picker_discord_id = ? AND LOWER(name) = LOWER(?)
               AND (? IS NULL OR global_game_id IS NULL OR global_game_id = ?)`,
            tournamentId, forUserId, gameLibEntry.name, chosenId, chosenId,
        );
        if (dup) {
            return {
                ok: false, reason: 'DUPLICATE_IN_QUEUE', status: 409, existingGameId: dup.id,
                message: `"${gameLibEntry.name}" is already in that player's queue for ${tournament.name}`,
            };
        }
    }

    return {
        ok: true,
        tournament,
        gameName: gameLibEntry.name,
        // `global_games.style_id` was never selected by the catalogue query
        // above (pre-v2.144.1 either) — always `undefined`. Preserved as-is;
        // not in scope of the variant-qualification fix.
        styleId: undefined,
        globalGameId: chosenId,
        vpsTableId: chosenTable,
        cooldownDaysLeft,
    };
}

interface ChosenCatalogueRow {
    id: string;
    name: string;
    mode: string | null;
    platforms: string | null;
    features: string | null;
}

/**
 * A51.2: `resolveChosenCatalogueRow` plus "does the tournament allow it"
 * (mode, then platform rules over the row ∪ the room's tags), for a path that
 * does not run the whole `checkPickQueueEligibility` pipeline (Discord
 * `/pick-game`, which has its own cooldown/cap checks). Null when the pick
 * named no row.
 */
export async function checkChosenCatalogueGame(input: {
    tournament: { id: string; mode: string | null; platform_rules?: string | null; game_room_id?: string | null };
    gameName?: string | null;
    globalGameId?: string | null;
    vpsTableId?: string | null;
}): Promise<{ ok: true; globalGameId: string; name: string; vpsTableId: string | null } | PickEligibilityFailure | null> {
    const chosen = await resolveChosenCatalogueRow(input);
    if (!chosen || !chosen.ok) return chosen;
    const { row } = chosen;
    const rules = parseTournamentRules(input.tournament.platform_rules ?? null, input.tournament.id);
    const tags = input.tournament.game_room_id
        ? await RoomGameTagsService.getTagsForGameName(input.tournament.game_room_id, row.name)
        : [];
    const variant: QualificationVariant = {
        mode: row.mode,
        platforms: parsePlatformsList(row.platforms || '[]'),
        features: parsePlatformsList(row.features || '[]'),
    };
    if (!firstQualifyingVariant([variant], input.tournament.mode, rules, tags)) {
        if (!catalogueTypeMatchesTournamentMode(row.mode, input.tournament.mode)) {
            return { ok: false, reason: 'MODE_MISMATCH', status: 400, message: `Game mode "${row.mode}" does not match tournament mode "${input.tournament.mode}"` };
        }
        return {
            ok: false, reason: 'PLATFORM_RESTRICTED', status: 400,
            message: rules.restrictedText || 'This game is not available for this tournament type (platform restriction)',
        };
    }
    return { ok: true, globalGameId: row.id, name: row.name, vpsTableId: chosen.vpsTableId };
}

/**
 * A51.2: the catalogue row a pick NAMED, by id or through one of its VPS
 * tables. Null when the pick named neither (the name path decides). A failure
 * is ready-to-render copy, like the rest of the pipeline. Whether the row
 * fits the tournament (mode, platform rules) is the caller's next step.
 */
export async function resolveChosenCatalogueRow(input: {
    gameName?: string | null;
    globalGameId?: string | null;
    vpsTableId?: string | null;
}): Promise<{ ok: true; row: ChosenCatalogueRow; vpsTableId: string | null } | PickEligibilityFailure | null> {
    const globalGameId = input.globalGameId?.trim() || null;
    const vpsTableId = input.vpsTableId?.trim() || null;
    if (!globalGameId && !vpsTableId) return null;
    const db = await getDatabase();

    let table: { global_game_id: string } | undefined;
    if (vpsTableId) {
        table = await db.get<{ global_game_id: string }>(
            'SELECT global_game_id FROM global_game_tables WHERE vps_table_id = ?', vpsTableId,
        );
        if (!table) {
            return { ok: false, reason: 'TABLE_MISMATCH', status: 400, message: 'That table is not in the catalogue. Choose another table, or "Any of these is fine".' };
        }
        if (globalGameId && table.global_game_id !== globalGameId) {
            return { ok: false, reason: 'TABLE_MISMATCH', status: 400, message: 'That table belongs to a different game. Choose one of this game\'s tables, or "Any of these is fine".' };
        }
    }

    const id = globalGameId ?? table!.global_game_id;
    const row = await db.get<ChosenCatalogueRow>(
        `SELECT id, name, type AS mode, platforms, features FROM global_games
          WHERE id = ? AND status = 'approved'`,
        id,
    );
    if (!row) {
        return { ok: false, reason: 'GAME_NOT_FOUND', status: 404, message: 'That game is not in the catalogue any more (it may have been merged). Reload the list and pick again.' };
    }
    // A table alone names its game, so a name sent beside it must agree.
    if (!globalGameId && input.gameName && input.gameName.trim().toLowerCase() !== row.name.trim().toLowerCase()) {
        return { ok: false, reason: 'TABLE_MISMATCH', status: 400, message: `That table belongs to "${row.name}", not "${input.gameName}".` };
    }
    return { ok: true, row, vpsTableId };
}

/**
 * The v2.103.0 duplicate-activation guard: is this game already ACTIVE in the
 * tournament? Separate from `checkPickQueueEligibility` because the player
 * route runs it after its membership write (see the module note).
 */
export async function findActiveTwin(tournamentId: string, gameName: string): Promise<{ id: string } | undefined> {
    const db = await getDatabase();
    return db.get(
        `SELECT id FROM games WHERE tournament_id = ? AND status = 'ACTIVE' AND LOWER(name) = LOWER(?)`,
        tournamentId, gameName,
    );
}

export interface QueuedGameRow {
    id: string;
    name: string;
    queue_order: number | null;
    tournament_id: string;
    /** ISO instant the engine put this pick on hold (cooldown), else null. */
    queue_held_at: string | null;
    /** Convenience mirror of `queue_held_at != null` for the FE. */
    held: boolean;
    /** Days until a HELD pick clears its cooldown (0 = it is over); null for unheld rows. */
    daysUntilAvailable: number | null;
    /** A6: where a held pick stands with "allow it once"; null for unheld rows. */
    exception: PickException | null;
    /** The catalogue game this row is (A51.2), when linked. */
    global_game_id: string | null;
    /** The VPS table the pick named (A51.2); null = any of its tables. */
    picked_vps_table_id: string | null;
}

/**
 * A player's queue for one tournament, in the order the engine consumes it
 * (`QUEUE_ORDER_SQL` — held picks first, then stored position).
 *
 * `daysUntilAvailable` is resolved only for held rows: an unheld row is either
 * eligible or has simply not been reached yet, and a per-row cooldown query
 * for the whole queue would be N queries for a number nothing renders.
 */
export async function getPlayerQueue(tournamentId: string, forUserId: string): Promise<QueuedGameRow[]> {
    const db = await getDatabase();
    const rows = await db.all(
        `SELECT id, name, queue_order, tournament_id, queue_held_at, global_game_id, picked_vps_table_id FROM games
         WHERE tournament_id = ? AND status = 'QUEUED' AND name != '[Pending Pick]'
           AND picker_discord_id = ?
         ORDER BY ${QUEUE_ORDER_SQL}`,
        tournamentId, forUserId,
    ) as Array<Omit<QueuedGameRow, 'held' | 'daysUntilAvailable' | 'exception'>>;
    return withHoldFacts(rows, forUserId);
}

/**
 * The hold facts every queue view shows (the Picks page, the admin panel):
 * on hold, days left, and where the pick stands with "allow it once" (A6).
 */
export async function withHoldFacts<T extends {
    id: string; name?: string; game_name?: string; tournament_id: string; queue_held_at: string | null; global_game_id: string | null;
}>(rows: T[], forUserId: string): Promise<Array<T & Pick<QueuedGameRow, 'held' | 'daysUntilAvailable' | 'exception'>>> {
    const engine = TournamentEngine.getInstance();
    const held = rows.filter(r => r.queue_held_at);
    const { CooldownOverrideService } = await import('./CooldownOverrideService.js');
    const exceptions = await CooldownOverrideService.statesFor(held.map(r => r.id), forUserId);
    return Promise.all(rows.map(async row => {
        if (!row.queue_held_at) return { ...row, held: false, daysUntilAvailable: null, exception: null };
        const name = (row.name ?? row.game_name)!;
        const over = await engine.isGameEligible(row.tournament_id, name, undefined, { quiet: true, globalGameId: row.global_game_id });
        return {
            ...row,
            held: true,
            daysUntilAvailable: over ? 0
                : await cooldownDaysRemaining(row.tournament_id, name, { minDays: 1, globalGameId: row.global_game_id }),
            exception: exceptions.get(row.id) ?? null,
        };
    }));
}

/** A pick that can start now: not held, its cooldown over, or allowed once (A6). */
export async function hasReadyPick(tournamentId: string, playerId: string): Promise<boolean> {
    return (await countPicks(tournamentId, playerId)).ready > 0;
}

/** How many of a player's queued picks can start now, and how many wait on hold. */
export async function countPicks(tournamentId: string, playerId: string): Promise<{ ready: number; onHold: number }> {
    const db = await getDatabase();
    const rows = await db.all(
        `SELECT tournament_id, name, global_game_id, queue_held_at, cooldown_override_granted_at FROM games
         WHERE tournament_id = ? AND status = 'QUEUED' AND picker_discord_id = ? AND name != '[Pending Pick]'`,
        tournamentId, playerId,
    );
    const engine = TournamentEngine.getInstance();
    let ready = 0;
    for (const row of rows) {
        if (!row.queue_held_at || await engine.isQueuedRowEligible(row, { quiet: true })) ready++;
    }
    return { ready, onHold: rows.length - ready };
}

/**
 * A pick of a game in cooldown, from any door (the web's `pick-game`, Discord's
 * buttons): what happens next. `refusal` is the pipeline's own COOLDOWN answer.
 *
 *  - an admin already allowed this player's queued copy: it starts now when it
 *    is their turn, else they hear that it plays at their next one;
 *  - they chose to wait (`onCooldown`): it is queued on hold, and asked for;
 *  - neither: refused, with the facts the caller offers the choice from.
 */
export async function pickInCooldown(opts: {
    roomId: string;
    tournamentId: string;
    gameName: string;
    forUserId: string;
    globalGameId?: string | null;
    vpsTableId?: string | null;
    onCooldown?: 'wait' | 'ask';
    refusal: PickEligibilityFailure;
}): Promise<
    | { kind: 'refused'; status: number; code: string; message: string; daysLeft: number | null; canAsk: boolean }
    | { kind: 'activated'; gameName: string; tournamentName: string }
    | { kind: 'queued'; gameName: string; tournamentName: string; daysLeft: number | null; asked: boolean; askError: string | null }
> {
    const { refusal, onCooldown, ...pick } = opts;
    if (refusal.grantedGameId) {
        const db = await getDatabase();
        const row = await db.get(
            'SELECT g.name, t.name AS tournament_name FROM games g JOIN tournaments t ON t.id = g.tournament_id WHERE g.id = ?', refusal.grantedGameId);
        const outcome = await TournamentEngine.getInstance().startGrantedPick(refusal.grantedGameId, `player:${pick.forUserId}`, 'web_pick');
        if (outcome === 'started') return { kind: 'activated', gameName: row.name, tournamentName: row.tournament_name };
        return {
            kind: 'refused', status: 409, code: 'ALREADY_ALLOWED', daysLeft: refusal.daysLeft ?? null, canAsk: false,
            message: `"${row.name}" is already in your queue and an admin allowed it. It plays at your next turn.`,
        };
    }
    if (!onCooldown) {
        const { CooldownOverrideService } = await import('./CooldownOverrideService.js');
        return {
            kind: 'refused', status: refusal.status, code: refusal.reason, message: refusal.message,
            daysLeft: refusal.daysLeft ?? null, canAsk: await CooldownOverrideService.canAskIn(pick.tournamentId, pick.forUserId),
        };
    }
    const result = await queueAndWait({ ...pick, ask: onCooldown === 'ask' });
    if (!result.ok) {
        return { kind: 'refused', status: result.status, code: result.reason, message: result.message, daysLeft: result.daysLeft ?? null, canAsk: false };
    }
    return {
        kind: 'queued', gameName: result.game.name, tournamentName: result.tournament.name,
        daysLeft: result.daysLeft, asked: result.asked, askError: result.askError,
    };
}

export interface QueueAndWaitResult {
    ok: true;
    game: { id: string; name: string };
    tournament: { id: string; name: string };
    /** Days it waits; null when the cooldown ended in the meantime and it was queued normally. */
    daysLeft: number | null;
    /** True when the admins were asked to allow it once. */
    asked: boolean;
    /** Why they were not, when the player wanted to ask. The pick is queued either way. */
    askError: string | null;
}

/**
 * A6: queue a game that is in cooldown. The row enters on hold at the front of
 * the player's queue and starts nothing, whatever open pick or free slot there
 * is. `ask` also asks the room's admins to allow it once. The same pipeline as
 * every other pick, so the cap, the rules and the one-copy rule still apply.
 */
export async function queueAndWait(opts: {
    roomId: string;
    tournamentId: string;
    gameName: string;
    forUserId: string;
    globalGameId?: string | null;
    vpsTableId?: string | null;
    ask?: boolean;
}): Promise<QueueAndWaitResult | PickEligibilityFailure> {
    const { CooldownOverrideService, CooldownOverrideError } = await import('./CooldownOverrideService.js');
    const ask = async (gameId: string): Promise<{ asked: boolean; askError: string | null }> => {
        if (!opts.ask) return { asked: false, askError: null };
        try {
            await CooldownOverrideService.request({ gameId, userId: opts.forUserId, roomId: opts.roomId });
            return { asked: true, askError: null };
        } catch (err) {
            if (err instanceof CooldownOverrideError) return { asked: false, askError: err.message };
            throw err;
        }
    };

    const eligibility = await checkPickQueueEligibility({ ...opts, allowCooldown: true, rejectDuplicateInQueue: true });
    if (!eligibility.ok) {
        if (eligibility.reason !== 'DUPLICATE_IN_QUEUE') return eligibility;
        return { ...eligibility, message: `"${opts.gameName}" is already in your queue. Find it there to ask for an exception or to remove it.` };
    }

    const days = eligibility.cooldownDaysLeft;
    const game = await TournamentEngine.getInstance().queueGame(
        opts.tournamentId, eligibility.gameName, eligibility.styleId, undefined, opts.forUserId,
        { globalGameId: eligibility.globalGameId, vpsTableId: eligibility.vpsTableId },
        { waiting: days !== null },
    );
    return {
        ok: true,
        game: { id: game.id, name: game.name },
        tournament: { id: eligibility.tournament.id, name: eligibility.tournament.name },
        daysLeft: days,
        ...(days === null ? { asked: false, askError: null } : await ask(game.id)),
    };
}

export interface QueueOnBehalfSuccess {
    ok: true;
    game: { id: string; name: string };
    tournament: { id: string; name: string };
    /** It went in on hold: the game is in cooldown (A6). */
    waiting: boolean;
    queue: QueuedGameRow[];
}

export type QueueOnBehalfResult = QueueOnBehalfSuccess | PickEligibilityFailure;

/**
 * Admin "queue this game for that player". Runs the shared pipeline with the
 * duplicate guard on, then attributes the row to `forUserId` via
 * `TournamentEngine.queueGame` — it never activates and never touches
 * iScored: an on-behalf pick is always a QUEUE, and the rotation decides when
 * it runs. That is what makes it safe to do for an absent player.
 */
export async function queueGameOnBehalf(opts: {
    roomId: string;
    tournamentId: string;
    gameName: string;
    forUserId: string;
    globalGameId?: string | null;
    vpsTableId?: string | null;
    /** A6: queue a game that is in cooldown on hold instead of refusing it. */
    waitForCooldown?: boolean;
}): Promise<QueueOnBehalfResult> {
    const eligibility = await checkPickQueueEligibility({
        ...opts, allowCooldown: opts.waitForCooldown, rejectDuplicateInQueue: true,
    });
    if (!eligibility.ok) return eligibility;
    const waiting = eligibility.cooldownDaysLeft !== null;

    const twin = waiting ? undefined : await findActiveTwin(opts.tournamentId, eligibility.gameName);
    if (twin) {
        return {
            ok: false, reason: 'ALREADY_ACTIVE', status: 409,
            message: `"${eligibility.gameName}" is already running in ${eligibility.tournament.name} — choose a different game.`,
        };
    }

    const engine = TournamentEngine.getInstance();
    const game = await engine.queueGame(
        opts.tournamentId, eligibility.gameName, eligibility.styleId, undefined, opts.forUserId,
        { globalGameId: eligibility.globalGameId, vpsTableId: eligibility.vpsTableId }, { waiting },
    );

    return {
        ok: true,
        game: { id: game.id, name: game.name },
        tournament: { id: eligibility.tournament.id, name: eligibility.tournament.name },
        waiting,
        queue: await getPlayerQueue(opts.tournamentId, opts.forUserId),
    };
}

/**
 * Fire-and-forget "an admin queued a game for you" DM.
 *
 * Deliberately `sendDirectMessage` rather than `NotificationService.notify`:
 * the five notify types are player-opt-in preferences with an hourly rate
 * limit, and none of them describes an admin acting ON the player. This is a
 * courtesy heads-up about a change to their own queue, so it always goes out
 * — but it is also never allowed to fail the request that triggered it, hence
 * the blanket catch. Non-Discord identities (`google:*`) have no DM channel
 * and are skipped silently.
 */
export async function notifyQueuedOnBehalf(opts: {
    forUserId: string;
    roomId: string;
    tournamentName: string;
    gameName: string;
}): Promise<void> {
    try {
        const { isDiscordUserId } = await import('../utils/identityProvider.js');
        if (!isDiscordUserId(opts.forUserId)) return;

        const db = await getDatabase();
        const room = await db.get('SELECT slug, name FROM game_rooms WHERE id = ?', opts.roomId);
        if (!room) return;

        const { isDiscordEnabledForRoom, sendDirectMessage } = await import('../utils/discord.js');
        if (!(await isDiscordEnabledForRoom(opts.roomId))) return;

        const { roomPicksUrl } = await import('../utils/publicLinks.js');
        const link = roomPicksUrl(room.slug, opts.tournamentName);
        await sendDirectMessage(
            opts.forUserId,
            `An admin in **${room.name}** queued **${opts.gameName}** for you in **${opts.tournamentName}**. ` +
            `If you win the next round it will be your pick. Manage your queue: ${link}`,
        );
    } catch {
        // Never surfaces — the queue write already succeeded.
    }
}
