import fs from 'fs';
import path from 'path';
import { EmbedBuilder } from 'discord.js';
import { v4 as uuidv4 } from 'uuid';
import { getDatabase } from '../database/database.js';
import { Tournament, Game, TournamentMode, CadenceConfig, CleanupRule } from '../types/index.js';
import { logInfo, logError, logWarn } from '../utils/logger.js';
import { getTerminology } from '../utils/terminology.js';
import { sendChannelMessage, sendChannelEmbed, getTournamentColor, resolveUserMention, resolveAnnouncementChannelId } from '../utils/discord.js';
import { IScoredClient } from './IScoredClient.js';
import { IScoredSessionRegistry } from './IScoredSessionRegistry.js';
import { createIScoredGame } from './iscoredGameCreate.js';
import { IScoredCreds, iscoredDeletesAllowed, iscoredEntryInUse, iscoredLocksOnComplete } from '../utils/iscoredCreds.js';
import { GameRoomSettingsService } from '../services/GameRoomSettingsService.js';
import { PickAwardGate } from '../services/PickAwardGate.js';
import { emitGameRotated, emitPickerAssigned } from '../api/websocket.js';
import { computePickDeadline, pickWindowFallback, pickPromptPushBody, pickFallbackPhrase, DEFAULT_WINNER_PICK_WINDOW_MIN, DEFAULT_RUNNERUP_PICK_WINDOW_MIN, windowMinForPicker } from '../utils/pickWindow.js';
import { RoomEventService } from '../services/RoomEventService.js';
import { ActivityLogService } from '../services/ActivityLogService.js';
import { parsePlatformsList, parseTournamentRules, passesplatformRules, hasGameLevelPlatformRules } from '../utils/platformRules.js';
import { UNKNOWN } from '../utils/scoreProvenance.js';
import { MaintenanceRunService } from '../services/MaintenanceRunService.js';
import { AchievementService } from '../services/AchievementService.js';
import { isProviderUserId, isDeletedUserId } from '../utils/identityProvider.js';
import { escapeMd } from '../utils/runRecapText.js';
import { presentableName, NEUTRAL_PLAYER_LABEL, DELETED_PLAYER_LABEL } from '../services/PlayerProfileResolver.js';
import { catalogueTypeMatchesTournamentMode } from '../utils/tournamentMode.js';
import { trackBackground } from '../utils/backgroundTasks.js';
import { PickDispositionService } from '../services/PickDispositionService.js';
import { resolveSubmissionPlayerId, resolveLeaderboardPlaces, resolveStrippedLeaders } from '../utils/submissionAttribution.js';
import { accountSettingsUrl, tournamentRunUrl } from '../utils/publicLinks.js';
import { resolvePick, MAX_PLACES } from './pickResolution.js';
import { tournamentUrlSlug } from '../utils/tournamentSlug.js';
import { QUEUE_LEAVE_SET_SQL, QUEUE_ORDER_SQL } from '../utils/queueOrder.js';
import { gameRunWindowSql } from '../utils/gameRunWindow.js';
import { resolveTournamentTimezone, serverTimezone } from '../utils/roomTimezone.js';
import { applyLibraryDefaults } from '../utils/gameLibraryDefaults.js';
import { rememberCatalogueEntry, type PickedCatalogueGame } from '../services/CatalogueEntryResolver.js';
import { RotationAuditService, type RotationSource } from '../services/RotationAuditService.js';
import { rankAutoPick } from '../utils/autoPickRanking.js';
import { AutoPickSignalService } from '../services/AutoPickSignalService.js';
import { DiscordScorePostService } from '../services/DiscordScorePostService.js';
import { PlayTableService } from '../services/PlayTableService.js';
import { checkSanctionedTypedSubmission } from '../services/EventSubmissionGate.js';

/**
 * Who/what asked for an activation, threaded from every `activateGame` caller
 * so the rotation log can answer "which branch put this on the board, and
 * whose queue did it consume". A caller that omits it records `'unknown'` —
 * that value in prod is a missing hook, not a legitimate state.
 */
export interface ActivationAudit {
    /** `system:cron` | `system:timeout` | `admin:<id>` | `player:<id>`. */
    actor: string;
    source: RotationSource;
    /** Whose queue the activated game came out of, when it came out of one. */
    queueOwner?: string | null;
}

/**
 * v2.103.0 — thrown by `activateGame` when the tournament already has an
 * ACTIVE game of the same name (case-insensitive). Callers surface it as a
 * friendly "already running" message; anything else propagating it is a bug.
 */
export class DuplicateActiveGameError extends Error {
    constructor(gameName: string) {
        super(`"${gameName}" is already active in this tournament.`);
        this.name = 'DuplicateActiveGameError';
    }
}

/**
 * Outcome of a single maintenance run, surfaced to the S10 maintenance-run
 * trail. 'error' is recorded by runMaintenance when the work throws.
 */
type MaintenanceRunOutcome = { outcome: 'success' | 'skipped'; summary: string };

/**
 * The rotation's account of the leaders the pick cascade could not reach.
 *
 * INCIDENT (rtx_pinball Daily Grind, 2026-08-20 22:00 CDT). The top two
 * finishers were unlinked iScored names, so `resolveLeaderboardPlaces` dropped
 * both and the pick fell to the first LINKED player - correct behaviour, but
 * the channel was told nothing about it. The board showed one name and the
 * rotation activated a game that name's owner had never queued.
 *
 * UNIFIES the pre-existing v2.2.1 copy: that block said 'Is this you?' about
 * the WINNER only, and said nothing about the pick moving on. One line per
 * stripped leader replaces it, winner first, capped at the three places the
 * cascade actually consults. The claim link is emitted ONCE at the end rather
 * than per line - three copies of the same URL reads as a form letter.
 */
export function strippedLeaderNarrative(
    stripped: Array<{ iscoredUsername: string }>,
): string | null {
    if (stripped.length === 0) return null;
    const parts = stripped.slice(0, MAX_PLACES).map((leader, index) => (
        index === 0
            ? `**${escapeMd(leader.iscoredUsername)}** topped the board but isn't linked to an Arcaid account, so the pick passes to the next linked player.`
            : `**${escapeMd(leader.iscoredUsername)}** was next and isn't linked either.`
    ));
    parts.push(`Claim your name: ${accountSettingsUrl()}`);
    return parts.join(' ');
}

/**
 * Finishing place the pick cascade resolved on → the rotation log's `source`.
 * `resolvePick` caps the walk at MAX_PLACES, and every place past the runner-up
 * is queue-only (contract §4.2), so 2+ collapses to `third_place_queue`.
 */
export function queueSourceForPlace(placeIndex: number): RotationSource {
    if (placeIndex <= 0) return 'winner_queue';
    if (placeIndex === 1) return 'runner_up_queue';
    return 'third_place_queue';
}

/** The rotation log's mark on a pick that started on a one-time cooldown exception (A6). */
export function usedExceptionDetail(row: { cooldown_override_granted_at?: string | null }): { cooldownException?: true } {
    return row.cooldown_override_granted_at ? { cooldownException: true } : {};
}

/** v2.167.0 — game ids whose skipped final sync was already logged (once per game per process). */
const finalSyncAttemptLimitLogged = new Set<string>();
/** W147: the same, for a Sanctioned tournament. */
const finalSyncSanctionedLogged = new Set<string>();

export class TournamentEngine {
    private static instance: TournamentEngine;

    /** Per-tournament mutex to prevent concurrent maintenance on the same tournament */
    private maintenanceLocks: Map<string, Promise<MaintenanceRunOutcome>> = new Map();

    private constructor() {}

    /** Check if iScored integration is enabled for a room. Defaults to true. */
    private async isIScoredEnabled(gameRoomId: string | null): Promise<boolean> {
        if (!gameRoomId) return true;
        const setting = await GameRoomSettingsService.get(gameRoomId, 'ISCORED_ENABLED');
        return setting !== 'false';
    }

    public static getInstance(): TournamentEngine {
        if (!TournamentEngine.instance) {
            TournamentEngine.instance = new TournamentEngine();
        }
        return TournamentEngine.instance;
    }

    /**
     * Creates a new tournament in the database.
     */
    public async createTournament(name: string, type: string, mode: TournamentMode, cadence: CadenceConfig, guildId: string, channelId?: string, roleId?: string): Promise<Tournament> {
        const db = await getDatabase();
        const tournament: Tournament = {
            id: uuidv4(),
            name,
            type,
            mode,
            cadence,
            guildId,
            discordChannelId: channelId,
            discordRoleId: roleId,
            isActive: true,
            winnerPicks: true,
            autoPick: true,
            eligibilityDays: 120,
            winnerPickWindowMin: 60,
            runnerupPickWindowMin: 30,
        };

        logInfo(`Creating new ${getTerminology(mode).tournament}: ${name} (${type})`);

        await db.run(
            'INSERT INTO tournaments (id, name, type, cadence, guild_id, discord_channel_id, discord_role_id, is_active) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            tournament.id, tournament.name, tournament.type, JSON.stringify(tournament.cadence), tournament.guildId, tournament.discordChannelId, tournament.discordRoleId, tournament.isActive ? 1 : 0
        );

        return tournament;
    }

    /**
     * Activates a new game for a specific tournament immediately.
     * If completeExisting is true (default for /pick-game), marks existing ACTIVE games as COMPLETED.
     * If false (admin activate), allows multiple active games.
     *
     * `audit` is the rotation-log provenance (v2.146.0). Every production
     * caller threads it — web pick, admin activate, Discord `/pick-game` and
     * `/activate-game`. The `game_activated` row is written here, on success
     * only, so it can never claim an activation the duplicate guard refused.
     *
     * Announces NOTHING. Interactive callers post the channel embed through
     * `announceGameActivated()` AFTER their transaction commits (v2.155.7) —
     * a new interactive caller that forgets it is the silent-web-pick bug
     * (rtx_pinball Daily Grind, 2026-09-07) reborn.
     *
     * `opts.promoteQueued` (v2.284.0, A47): when the tournament already has a
     * QUEUED row of this name, that row goes live (same id) instead of a new
     * row being inserted beside it. The admin Activate paths pass it: without
     * it, activating a table that was waiting in the queue left the queued
     * copy behind to run again at the next rotation (Mox's Game Room,
     * 2026-11-27 — a poll winner, so the poll's `result_queued_game_id` also
     * kept the next poll from opening). Player picks do not pass it: a
     * player's pick must not consume somebody else's queue row.
     */
    public async activateGame(tournamentId: string, gameName: string, styleId?: string, iscoredId?: string, completeExisting: boolean = true, audit?: ActivationAudit, opts?: { promoteQueued?: boolean; chosen?: PickedCatalogueGame }): Promise<Game> {
        const db = await getDatabase();
        const game: Game = {
            id: uuidv4(),
            tournamentId,
            name: gameName,
            iscoredId,
            styleId,
            status: 'ACTIVE',
            startDate: new Date()
        };

        logInfo(`Activating new game for tournament ${tournamentId}: ${gameName}`);

        if (completeExisting) {
            // Deactivate current active game for this tournament
            await db.run(
                'UPDATE games SET status = ?, end_date = ? WHERE tournament_id = ? AND status = ?',
                'COMPLETED', new Date().toISOString(), tournamentId, 'ACTIVE'
            );
        }

        // v2.103.0 — duplicate-activation guard (UAT field incident 2026-08-12:
        // two players with rotation-granted pick rights picked "Tales from the
        // Crypt" 5 minutes apart and BOTH activations landed, each creating
        // its own iScored board; cooldown only inspects FINISHED games, so a
        // live twin sailed through). This is the one chokepoint every
        // interactive activation routes through (web pick, admin activate,
        // Discord /pick-game + /activate-game) — the queued-promotion path in
        // runMaintenanceWork has its own skip-and-stay-queued twin of this
        // check. Placed AFTER the completeExisting block so single-slot
        // rotation (which completes the incumbent first) is unaffected.
        const activeTwin = await db.get(
            `SELECT id FROM games WHERE tournament_id = ? AND status = 'ACTIVE' AND LOWER(name) = LOWER(?)`,
            tournamentId, gameName,
        );
        if (activeTwin) {
            throw new DuplicateActiveGameError(gameName);
        }

        // Look up the owning room up-front so the games row carries game_room_id
        // directly (denormalized, see migration 102) and not only via tournament_id.
        const tournament = await db.get('SELECT game_room_id, name FROM tournaments WHERE id = ?', tournamentId);

        if (opts?.promoteQueued) {
            const promoted = await this.promoteQueuedTwin(db, tournamentId, tournament, game, completeExisting, audit, opts.chosen);
            if (promoted) return promoted;
        }

        // `queueOwner` is the player who picked it, kept like a promoted queue row
        // keeps its own: the room's "Most selected" list counts it (B7).
        await db.run(
            'INSERT INTO games (id, tournament_id, name, iscored_id, style_id, status, start_date, game_room_id, picked_vps_table_id, picker_discord_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            game.id, game.tournamentId, game.name, game.iscoredId, game.styleId, game.status, game.startDate?.toISOString(), tournament?.game_room_id ?? null,
            opts?.chosen?.vpsTableId ?? null, audit?.queueOwner ?? null
        );

        // A51.2: the link first, so the library defaults below read the
        // picked game's display name, not a guess from its name.
        await rememberCatalogueEntry(game.id, opts?.chosen);
        // Auto-apply default catalogue style and display_name from room's game
        // library (if set). v2.135.0: extracted to a shared helper so the Live
        // Event scheduler's round activation applies the identical overlay.
        await applyLibraryDefaults(db, tournament?.game_room_id, game.id, gameName);

        await RotationAuditService.log({
            gameRoomId: tournament?.game_room_id ?? null,
            tournamentId,
            tournamentName: tournament?.name ?? null,
            eventType: 'game_activated',
            actor: audit?.actor ?? 'system:cron',
            source: audit?.source ?? 'unknown',
            queueOwner: audit?.queueOwner ?? null,
            gameId: game.id,
            gameName,
            details: { completedExisting: completeExisting, iscoredId: iscoredId ?? null },
        });

        return game;
    }

    /**
     * `activateGame`'s `promoteQueued` branch (A47): flip the tournament's
     * queued row of this name to ACTIVE in place — the same promotion the
     * rotation does (positions and hold cleared, owner's queue compacted) —
     * and return it. Null when there is no such row or it moved meanwhile
     * (the UPDATE is guarded on `status = 'QUEUED'`), so the caller inserts.
     */
    private async promoteQueuedTwin(
        db: any,
        tournamentId: string,
        tournament: { game_room_id?: string | null; name?: string | null } | undefined,
        game: Game,
        completeExisting: boolean,
        audit: ActivationAudit | undefined,
        chosen?: PickedCatalogueGame,
    ): Promise<Game | null> {
        // A51.2: activating a named catalogue game promotes a queued copy of
        // THAT game (or an unlinked one), never another game of its name.
        const chosenId = chosen?.globalGameId ?? null;
        const queued = await db.get(
            `SELECT * FROM games
              WHERE tournament_id = ? AND status = 'QUEUED' AND name != '[Pending Pick]' AND LOWER(name) = LOWER(?)
                AND (? IS NULL OR global_game_id IS NULL OR global_game_id = ?)
              ORDER BY ${QUEUE_ORDER_SQL} LIMIT 1`,
            tournamentId, game.name, chosenId, chosenId,
        );
        if (!queued) return null;
        const res = await db.run(
            `UPDATE games SET status = 'ACTIVE', start_date = ?, end_date = NULL,
                    iscored_id = COALESCE(?, iscored_id), style_id = COALESCE(?, style_id),
                    ${QUEUE_LEAVE_SET_SQL},
                    picked_vps_table_id = COALESCE(?, picked_vps_table_id)
              WHERE id = ? AND status = 'QUEUED'`,
            game.startDate!.toISOString(), game.iscoredId ?? null, game.styleId ?? null, chosen?.vpsTableId ?? null, queued.id,
        );
        if (res?.changes !== 1) return null;
        logInfo(`   -> Promoted the queued "${queued.name}" (${queued.id}) instead of adding a second copy.`);

        await rememberCatalogueEntry(queued.id, chosen);
        await applyLibraryDefaults(db, tournament?.game_room_id, queued.id, queued.name);
        await this.afterQueueConsumed(tournamentId, queued.picker_discord_id);

        await RotationAuditService.log({
            gameRoomId: tournament?.game_room_id ?? null,
            tournamentId,
            tournamentName: tournament?.name ?? null,
            eventType: 'game_activated',
            actor: audit?.actor ?? 'system:cron',
            source: audit?.source ?? 'unknown',
            queueOwner: audit?.queueOwner ?? queued.picker_discord_id ?? null,
            gameId: queued.id,
            gameName: queued.name,
            details: {
                completedExisting: completeExisting, iscoredId: game.iscoredId ?? queued.iscored_id ?? null, promotedQueued: true,
                ...usedExceptionDetail(queued),
            },
        });

        return {
            ...game,
            id: queued.id,
            name: queued.name,
            iscoredId: game.iscoredId ?? queued.iscored_id ?? undefined,
            styleId: game.styleId ?? queued.style_id ?? undefined,
        };
    }

    /**
     * Posts the "Now Active" embed for an INTERACTIVE activation — web pick,
     * Discord `/pick-game`, the admin page, `/activate-game` — to the
     * tournament's announcement channel (v2.155.7).
     *
     * `activateGame()` deliberately does NOT do this itself: three of its four
     * callers run it inside a transaction, and a Discord round-trip belongs
     * after COMMIT, not inside it. So every interactive caller calls this once
     * its write has landed, fire-and-forget. The cron / queue / auto-pick paths
     * have their own richer copy (winner + whose queue) and never route through
     * here. Born from the rtx_pinball Daily Grind rotation of 2026-09-07: the
     * winner fulfilled his pick from the web eleven minutes into his window and
     * the channel never heard — the web route was the one activation path with
     * no announcement at all, and the other three each carried a hand-rolled
     * copy.
     *
     * The picker is NAMED, never pinged: this embed is about their action, not
     * addressed to them, and a bold name renders on every client (the Rotation
     * embed's `Winner:` line follows the same rule).
     *
     * `skipChannelId` is for slash commands that already posted a public reply
     * into the invoking channel — when that channel IS the announcement channel,
     * one message is enough.
     */
    public async announceGameActivated(opts: {
        tournamentId: string;
        gameName: string;
        /** The player who chose it, when a player did. Absent for admin activations. */
        pickerId?: string | null;
        /** Last-resort label when the picker has no profile name (e.g. the login username). */
        pickerLabel?: string | null;
        /** The game whose win earned the pick, when it was a win pick. */
        wonGameId?: string | null;
        /** Don't post if the resolved announcement channel is this one. */
        skipChannelId?: string | null;
        /**
         * A51.5: the activated games row, for its chosen table's "Play:" line.
         * Absent: the tournament's ACTIVE row of that name (one per name, `findActiveTwin`).
         */
        gameId?: string | null;
    }): Promise<void> {
        const db = await getDatabase();
        const tournament = await db.get(
            'SELECT name, type, game_room_id, discord_channel_id, discord_announce_routes FROM tournaments WHERE id = ?',
            opts.tournamentId,
        );
        if (!tournament) return;

        const channelId = await resolveAnnouncementChannelId(tournament.game_room_id, tournament.discord_channel_id, 'tournament', tournament.discord_announce_routes);
        if (!channelId || (opts.skipChannelId && channelId === opts.skipChannelId)) return;

        let pickedBy: string | null = null;
        if (opts.pickerId) {
            const label = await this.labelForPlayer(opts.pickerId);
            // labelForPlayer bottoms out at "A player"; the caller's login
            // username is the better last resort.
            pickedBy = label === NEUTRAL_PLAYER_LABEL && opts.pickerLabel ? opts.pickerLabel : label;
        }

        const wonGame = opts.wonGameId
            ? await db.get('SELECT name FROM games WHERE id = ?', opts.wonGameId).catch(() => null)
            : null;

        let desc = `**${opts.gameName}** is now active for **${tournament.name}**`;
        if (pickedBy) {
            desc += ` — picked by **${escapeMd(pickedBy)}**`;
            if (wonGame?.name) desc += ` after winning **${wonGame.name}**`;
        }
        desc += '. Get your scores in!';
        const gameId = opts.gameId ?? (await db.get<{ id: string }>(
            `SELECT id FROM games WHERE tournament_id = ? AND LOWER(name) = LOWER(?) AND status = 'ACTIVE' ORDER BY start_date DESC LIMIT 1`,
            opts.tournamentId, opts.gameName,
        ).catch(() => undefined))?.id;
        desc = await PlayTableService.withPlayLine(desc, gameId);

        const embed = new EmbedBuilder()
            .setTitle(`Now Active: ${opts.gameName}`)
            .setDescription(desc)
            .setColor(getTournamentColor(tournament.type))
            .setFooter({ text: tournament.name })
            .setTimestamp();
        const sent = await sendChannelEmbed(channelId, embed);
        // E13 (v2.225.0): a forum post becomes the game's thread for later score posts.
        await DiscordScorePostService.rememberActivationThread(sent, opts.tournamentId, opts.gameName);
        logInfo(`   -> Announced activation of ${opts.gameName} for ${tournament.name}${pickedBy ? ` (picked by ${pickedBy})` : ''}`);
    }

    /**
     * Queues a game for a tournament (status = QUEUED, no start date).
     *
     * Newest-first (owner ruling 2026-08-27, player ask: "when I'm adding a
     * table it's because I'd rather play it sooner"): the new pick is inserted
     * at position 1 for THIS PLAYER in this tournament, and every existing
     * unheld queued row of theirs shifts down one. This applies to every
     * queue path — the web queue branch, Discord `/pick-game`'s queue branch,
     * and the admin queue-on-behalf endpoint — since they all route through
     * this one method.
     *
     * Queues are per-player (owner spec 2026-08-17): a queue is "my pick if
     * I win", not a room-level play-next list, so two players legitimately
     * both hold position 1. The shift is scoped the same way the old MAX
     * allocator was — `picker_discord_id IS ?` — so it never touches another
     * player's queue.
     *
     * '[Pending Pick]' placeholders are excluded: they carry queue_order NULL
     * so they sort ahead of everything via `queueOrderSql`, and shifting them
     * would just waste a write. HELD rows (`queue_held_at` set) are shifted
     * along with everything else — their numeric `queue_order` doesn't matter,
     * since `queueOrderSql` sorts held rows first regardless of its value —
     * but excluding NULL-order rows from the shift keeps the WHERE clause
     * identical to the old allocator's scope.
     *
     * No explicit transaction: the two statements aren't atomic, but a crash
     * between them just leaves a benign gap at position 1 (nothing landed
     * there), which `compactQueue` self-heals the next time this player's
     * queue is touched (delete, or the next queue insert's own shift+insert).
     *
     * `opts.waiting` (A6): the game is in cooldown and the player chose to let
     * it wait, so the row enters already on hold instead of being stamped when
     * a rotation first reaches it.
     */
    public async queueGame(tournamentId: string, gameName: string, styleId?: string, iscoredId?: string, pickerDiscordId?: string, chosen?: PickedCatalogueGame, opts?: { waiting?: boolean }): Promise<Game> {
        const db = await getDatabase();

        await db.run(
            `UPDATE games SET queue_order = queue_order + 1
             WHERE tournament_id = ? AND status = ? AND name != '[Pending Pick]'
               AND picker_discord_id IS ? AND queue_order IS NOT NULL`,
            tournamentId, 'QUEUED', pickerDiscordId ?? null
        );
        const queueOrder = 1;

        const game: Game = {
            id: uuidv4(),
            tournamentId,
            name: gameName,
            iscoredId,
            styleId,
            status: 'QUEUED',
            queueOrder,
        };

        logInfo(`Queuing game for tournament ${tournamentId}: ${gameName} (queue_order: ${queueOrder})`);

        const qTournament = await db.get('SELECT game_room_id FROM tournaments WHERE id = ?', tournamentId);
        await db.run(
            `INSERT INTO games (id, tournament_id, name, iscored_id, style_id, status, picker_discord_id, queue_order, game_room_id, picked_vps_table_id, queue_held_at, queue_wait_chosen)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            game.id, game.tournamentId, game.name, game.iscoredId, game.styleId, game.status, pickerDiscordId || null, queueOrder, qTournament?.game_room_id ?? null,
            chosen?.vpsTableId ?? null, opts?.waiting ? new Date().toISOString() : null, opts?.waiting ? 1 : 0
        );
        await rememberCatalogueEntry(game.id, chosen);
        // G14 (ADR 0037) - a pick entering the queue is a lifecycle row.
        void ActivityLogService.record({
            roomId: qTournament?.game_room_id ?? null, category: 'lifecycle', eventType: 'pick_queued',
            userId: pickerDiscordId ?? null, tournamentId, gameId: game.id, gameName,
            summary: opts?.waiting ? `${gameName} queued as a pick, waiting for its cooldown` : `${gameName} queued as a pick`,
        });

        return game;
    }

    /**
     * Removes one QUEUED row (Season tie override, docs/season-format-plan.md
     * §5.4: "TournamentEngine removes the queued row, queueGame the new one").
     * Guarded on `status = 'QUEUED'` so a row the rotation has already
     * activated can never be deleted from under the board; returns false then.
     * The owner's queue is compacted so positions stay a gapless 1..N.
     */
    public async removeQueuedGame(gameId: string): Promise<boolean> {
        const db = await getDatabase();
        const row = await db.get('SELECT tournament_id, picker_discord_id FROM games WHERE id = ? AND status = ?', gameId, 'QUEUED');
        if (!row) return false;
        const res = await db.run(`DELETE FROM games WHERE id = ? AND status = 'QUEUED'`, gameId);
        if (res.changes !== 1) return false;
        const { compactQueue } = await import('../services/PickQueueService.js');
        await compactQueue(row.tournament_id, row.picker_discord_id);
        return true;
    }

    /**
     * v2.238.0 (B24) — the close post's "Final standings" link: the run on the
     * tournament page. Null when the room has no slug (no page to link to);
     * never throws, the post goes out without the link instead.
     */
    private async runStandingsLink(
        db: Awaited<ReturnType<typeof getDatabase>>,
        gameRoomId: string | null,
        tournamentId: string,
        gameId: string,
    ): Promise<string | null> {
        if (!gameRoomId) return null;
        try {
            const room = await db.get<{ slug: string | null }>('SELECT slug FROM game_rooms WHERE id = ?', gameRoomId);
            return room?.slug ? tournamentRunUrl(room.slug, tournamentId, gameId) : null;
        } catch {
            return null;
        }
    }

    /**
     * Season end (docs/season-format-plan.md §6). The count is DERIVED from
     * the game rows — COMPLETED or ARCHIVED rotation games, never event rounds —
     * so a `deleteGameCompletely` ("wrong table") correctly un-counts a week.
     */
    private async seasonBoundReached(tournamentRow: any): Promise<boolean> {
        if (tournamentRow.season_table_count == null) return false;
        const { SeasonPollService } = await import('../services/SeasonPollService.js');
        return (await SeasonPollService.countTablesDone(tournamentRow.id)) >= tournamentRow.season_table_count;
    }

    /**
     * Stamp `season_finished_at` once (guarded UPDATE, act on `changes === 1`)
     * and announce the final top 3 from the season's standings group, pinging
     * the players. The tournament stays `is_active = 1` so the retained cards
     * and the ticker keep rendering; later maintenance runs skip.
     */
    private async finishSeason(tournamentRow: any, channelId: string | null): Promise<void> {
        const db = await getDatabase();
        const res = await db.run(
            'UPDATE tournaments SET season_finished_at = ? WHERE id = ? AND season_finished_at IS NULL',
            new Date().toISOString(), tournamentRow.id,
        );
        if (res.changes !== 1) return;
        logInfo(`Season finished: ${tournamentRow.name} (${tournamentRow.season_table_count} tables).`);
        if (!channelId) return;

        let top: Array<{ rank: number; discord_user_id: string; iscored_username: string; display_name?: string | null; total_points: number }> = [];
        if (tournamentRow.season_ranking_group_id) {
            try {
                const { RankingService } = await import('../services/RankingService.js');
                // B30 — the podium is every player PLACED 1st-3rd, so a tie for
                // 3rd names both and a tie for 1st gives two golds, never a
                // silver for whoever sorted second.
                top = (await RankingService.getRankings(tournamentRow.season_ranking_group_id)).filter(r => r.rank <= 3);
            } catch (err) {
                logError(`Season '${tournamentRow.name}': could not load final standings`, err);
            }
        }
        const medals = ['🥇', '🥈', '🥉'];
        const pingUserIds: string[] = [];
        const lines: string[] = [];
        for (const entry of top) {
            const label = entry.display_name || entry.iscored_username || 'Unknown';
            const mention = await resolveUserMention(entry.discord_user_id, label, tournamentRow.game_room_id);
            pingUserIds.push(...mention.pingIds);
            lines.push(`${medals[entry.rank - 1]} ${mention.text} — **${entry.total_points.toLocaleString()}** pts`);
        }
        const desc = `**${tournamentRow.name}** is complete after ${tournamentRow.season_table_count} table${tournamentRow.season_table_count === 1 ? '' : 's'}.`
            + (lines.length ? `\n\n${lines.join('\n')}` : '\n\nNo scores were recorded this season.')
            + '\n\nThanks for playing!';
        const embed = new EmbedBuilder()
            .setTitle(`Season Final Standings — ${tournamentRow.name}`)
            .setDescription(desc)
            .setColor(getTournamentColor(tournamentRow.type))
            .setFooter({ text: tournamentRow.name })
            .setTimestamp();
        await sendChannelEmbed(channelId, embed, { pingUserIds });
    }

    /**
     * Deactivates an active game — locks on iScored (preserving the historical
     * record) and marks COMPLETED in DB. Pairs with `deleteGameCompletely()`,
     * which is the destructive variant for "wrong game in wrong tournament"
     * scenarios.
     *
     * Flow:
     *   1. `finalSyncScoresForGame()` pulls iScored scores into submissions +
     *      score_history so anything submitted between the last poll cycle
     *      and this deactivation is captured.
     *   2. `setGameStatus({ locked: true })` on iScored — the game stays
     *      visible there for historical browsing but accepts no new scores.
     *      Skipped (`'shared'`) when another ACTIVE games row shares the
     *      iscored_id, since locking would block the other tournament, and
     *      (`'open'`) when the room leaves finished games open.
     *   3. Mark COMPLETED. **`iscored_id` is intentionally KEPT non-NULL** so
     *      `runCleanup` (cleanup_rule retain/scheduled/immediate) can find
     *      this row later. The duplicate-DM bug that motivated the v2.7.x
     *      cleanup contract is now killed by the SyncPoller's `ORDER BY` —
     *      see `ScoreSyncPoller.pollOneAccount` (Fix B for the WHO dunnit /
     *      rtx_pinball incident, 2026-04-27).
     */
    public async deactivateGame(gameId: string, dbOnly: boolean = false): Promise<{
        gameName: string;
        tournamentName: string;
        iscoredStatus: 'locked' | 'open' | 'failed' | 'shared' | 'skipped';
        iscoredError?: string;
        finalSyncedScores?: number;
    }> {
        const db = await getDatabase();

        const row = await db.get(
            // ADR 0016 P2 §3b: `iscored_default_engine`/`_device` are NOT
            // selected — synced scores are always unknown/unknown, no inference.
            `SELECT g.*, t.name as tournament_name, t.type as tournament_type, t.game_room_id,
                    t.iscored_default_platform
             FROM games g JOIN tournaments t ON g.tournament_id = t.id
             WHERE g.id = ?`,
            gameId
        );
        if (!row) throw new Error('Game not found');
        if (row.status !== 'ACTIVE') throw new Error(`Game is not active (status: ${row.status})`);

        let iscoredStatus: 'locked' | 'open' | 'failed' | 'shared' | 'skipped' = 'skipped';
        let iscoredError: string | undefined;
        let finalSyncedScores: number | undefined;

        if (!dbOnly && row.iscored_id) {
            const otherActive = await db.get(
                `SELECT id FROM games WHERE iscored_id = ? AND status = 'ACTIVE' AND id != ?`,
                row.iscored_id, gameId
            );

            if (otherActive) {
                // Another ACTIVE row owns this iScored entity — locking would
                // block its tournament too. Leave iScored alone.
                logInfo(`Skipping iScored lock — another active game shares iscored_id ${row.iscored_id}`);
                iscoredStatus = 'shared';
            } else {
                // Capture pending scores so anything that landed on iScored
                // since the last poll cycle is mirrored locally before lock.
                try {
                    finalSyncedScores = await this.finalSyncScoresForGame(row);
                    if (finalSyncedScores > 0) {
                        logInfo(`Final-synced ${finalSyncedScores} score(s) for ${row.name} before iScored lock`);
                    }
                } catch (err) {
                    logError(`Final sync failed for ${row.name} (continuing with lock):`, err);
                }

                const { getIScoredCredsForRoom } = await import('../utils/iscoredCreds.js');
                const creds = await getIScoredCredsForRoom(row.game_room_id);
                if (creds && !(await iscoredLocksOnComplete(row.game_room_id))) {
                    logInfo(`Left open on iScored (room setting): ${row.name} (${row.iscored_id})`);
                    iscoredStatus = 'open';
                } else if (creds) {
                    try {
                        await IScoredSessionRegistry.getInstance().withSession(creds, async (client) => {
                            await client.setGameStatus(row.iscored_id, { locked: true });
                        });
                        logInfo(`Locked on iScored: ${row.name} (${row.iscored_id})`);
                        iscoredStatus = 'locked';
                    } catch (err) {
                        logError('Failed to lock game on iScored (continuing with DB update):', err);
                        iscoredStatus = 'failed';
                        iscoredError = err instanceof Error ? err.message : String(err);
                    }
                }
            }
        }

        await db.run(
            'UPDATE games SET status = ?, end_date = ? WHERE id = ?',
            'COMPLETED', new Date().toISOString(), gameId
        );
        const syncSuffix = finalSyncedScores ? `, captured ${finalSyncedScores}` : '';
        logInfo(`Deactivated game: ${row.name} (tournament: ${row.tournament_name})${dbOnly ? ' [DB only]' : ''} (iScored: ${iscoredStatus}${syncSuffix})`);

        return {
            gameName: row.name,
            tournamentName: row.tournament_name,
            iscoredStatus,
            iscoredError,
            finalSyncedScores,
        };
    }

    /**
     * Destructive removal: pairs with `deactivateGame()` for the case where a
     * game was activated for the wrong tournament (or otherwise should never
     * have existed). Final-syncs scores, deletes from iScored, orphans the
     * local scores (sets game_id = NULL on submissions/score_history and
     * origin_game_id = NULL on global_scores), then DELETEs the games row.
     *
     * Score *records* are preserved (orphaned, not deleted) so the player who
     * submitted to the wrong-tournament game still keeps their entry in their
     * personal history — matches the unpin/cascade pattern in ADR 0005.
     *
     * Status guard: caller-controlled. Default behavior allows ACTIVE,
     * COMPLETED, and QUEUED — anything except already-ARCHIVED. Use
     * `requireActive: true` to restrict to ACTIVE rows.
     */
    public async deleteGameCompletely(
        gameId: string,
        opts: { requireActive?: boolean } = {},
    ): Promise<{
        gameName: string;
        tournamentName: string | null;
        iscoredStatus: 'deleted' | 'failed' | 'shared' | 'skipped';
        iscoredError?: string;
        finalSyncedScores?: number;
        scoresOrphaned: { submissions: number; scoreHistory: number; globalScores: number };
    }> {
        const db = await getDatabase();

        const row = await db.get(
            // ADR 0016 P2 §3b: engine/device defaults are not read (see above).
            `SELECT g.*, t.name as tournament_name, t.game_room_id,
                    t.iscored_default_platform
             FROM games g LEFT JOIN tournaments t ON g.tournament_id = t.id
             WHERE g.id = ?`,
            gameId,
        );
        if (!row) throw new Error('Game not found');
        if (opts.requireActive && row.status !== 'ACTIVE') {
            throw new Error(`Game is not active (status: ${row.status})`);
        }

        let iscoredStatus: 'deleted' | 'failed' | 'shared' | 'skipped' = 'skipped';
        let iscoredError: string | undefined;
        let finalSyncedScores: number | undefined;

        if (row.iscored_id) {
            if (await iscoredEntryInUse(row.iscored_id, gameId)) {
                logInfo(`Skipping iScored delete — another live or queued game shares iscored_id ${row.iscored_id}`);
                iscoredStatus = 'shared';
            } else {
                // Capture pending scores even on a "wrong game" delete — the
                // submitter probably still wants their entry preserved in
                // personal history. Not when the room leaves finished games
                // open: what came in after the finish is not this round's.
                try {
                    finalSyncedScores = row.status === 'ACTIVE' || await iscoredLocksOnComplete(row.game_room_id)
                        ? await this.finalSyncScoresForGame(row) : undefined;
                    if (finalSyncedScores) {
                        logInfo(`Final-synced ${finalSyncedScores} score(s) for ${row.name} before iScored delete`);
                    }
                } catch (err) {
                    logError(`Final sync failed for ${row.name} (continuing with delete):`, err);
                }

                const { getIScoredCredsForRoom } = await import('../utils/iscoredCreds.js');
                // Per-room delete kill-switch. Checked BEFORE creds resolution /
                // session acquisition — refusing after a Playwright login would
                // log in to iScored only to do nothing.
                const deletesAllowed = await iscoredDeletesAllowed(row.game_room_id);
                const creds = row.game_room_id ? await getIScoredCredsForRoom(row.game_room_id) : null;
                if (!deletesAllowed) {
                    logWarn(`iScored deletes disabled for room ${row.game_room_id} — keeping "${row.name}" (${row.iscored_id}) on iScored; removing the local row only.`);
                    iscoredStatus = 'skipped';
                    iscoredError = 'iScored deletes are disabled for this room — the game was left on iScored.';
                } else if (creds) {
                    try {
                        const deleted = await IScoredSessionRegistry.getInstance().withSession(creds, async (client) => {
                            const { IScoredSnapshotService } = await import('../services/IScoredSnapshotService.js');
                            await IScoredSnapshotService.captureBeforeMutation(
                                client, creds, 'delete-game',
                                row.game_room_id ? [row.game_room_id] : [],
                            );
                            return await client.deleteGame(row.iscored_id, row.name);
                        });
                        if (deleted) {
                            logInfo(`Deleted on iScored: ${row.name} (${row.iscored_id})`);
                            iscoredStatus = 'deleted';
                        } else {
                            // Game wasn't in iScored's dropdown — local row still
                            // gets deleted, but iScored side stayed (orphan).
                            logWarn(`iScored delete skipped for ${row.name} (${row.iscored_id}): not in dropdown.`);
                            iscoredStatus = 'failed';
                            iscoredError = 'Game not found in iScored dropdown — iScored entity may need manual cleanup.';
                        }
                    } catch (err) {
                        logError('Failed to delete game on iScored (continuing with DB delete):', err);
                        iscoredStatus = 'failed';
                        iscoredError = err instanceof Error ? err.message : String(err);
                    }
                }
            }
        }

        // Orphan local scores (cascade pattern from ADR 0005 — preserve player
        // history, just sever the FK).
        const subRes = await db.run('UPDATE submissions SET game_id = NULL WHERE game_id = ?', gameId);
        const histRes = await db.run('UPDATE score_history SET game_id = NULL WHERE game_id = ?', gameId);
        const globalRes = await db.run('UPDATE global_scores SET origin_game_id = NULL WHERE origin_game_id = ?', gameId);
        await db.run('DELETE FROM leaderboard_cache WHERE game_id = ?', gameId);
        await db.run('DELETE FROM games WHERE id = ?', gameId);

        const scoresOrphaned = {
            submissions: subRes.changes ?? 0,
            scoreHistory: histRes.changes ?? 0,
            globalScores: globalRes.changes ?? 0,
        };
        const orphanSuffix = (scoresOrphaned.submissions || scoresOrphaned.scoreHistory || scoresOrphaned.globalScores)
            ? `, orphaned ${scoresOrphaned.submissions}/${scoresOrphaned.scoreHistory}/${scoresOrphaned.globalScores} (sub/hist/global)`
            : '';
        logInfo(`Deleted game completely: ${row.name} (tournament: ${row.tournament_name ?? 'pinned'}) (iScored: ${iscoredStatus}${orphanSuffix})`);

        return {
            gameName: row.name,
            tournamentName: row.tournament_name ?? null,
            iscoredStatus,
            iscoredError,
            finalSyncedScores,
            scoresOrphaned,
        };
    }

    /**
     * Pulls scores for a single iScored game and writes any missing/higher
     * entries into submissions + score_history. Used by deactivation paths so
     * the iScored game can be deleted without losing scores that arrived after
     * the last SyncPoller cycle.
     *
     * Does NOT fire LobbyFeedGenerator.onScoreSubmitted, fan out to global, or
     * emit WebSocket events — this is best-effort capture, not a live event
     * path. Score-history dedup (game_room_id + game_name + iscored_username +
     * score) keeps duplicates out when this races with the live SyncPoller.
     *
     * Returns the count of submissions rows actually inserted/updated.
     */
    private async finalSyncScoresForGame(row: {
        id: string;
        name: string;
        iscored_id: string;
        tournament_id: string;
        game_room_id: string | null;
        iscored_default_platform?: string | null;
    }): Promise<number> {
        if (!row.iscored_id || !row.game_room_id) return 0;
        const db = await getDatabase();

        // v2.167.0 (ADR 0029) — a tournament that limits attempts takes
        // witnessed scores only; iScored cannot know about game starts, so the
        // final sync must not pull its scores in at rotation either (the
        // ScoreSyncPoller skips these games for the same reason).
        if (row.tournament_id) {
            const limited = await db.get<{ max_attempts: number | null }>(
                'SELECT max_attempts FROM tournaments WHERE id = ?', row.tournament_id,
            );
            if (limited?.max_attempts != null && limited.max_attempts >= 1) {
                if (!finalSyncAttemptLimitLogged.has(row.id)) {
                    finalSyncAttemptLimitLogged.add(row.id);
                    logInfo(`finalSyncScoresForGame(${row.name}): skipping iScored final sync: limited-attempts tournament`);
                }
                return 0;
            }
            // W147 (owner 2026-12-26) — nor a Sanctioned one: a score on the
            // iScored board was typed. Same rule as ScoreSyncPoller, no tombstone.
            if (!(await checkSanctionedTypedSubmission(row.tournament_id)).ok) {
                if (!finalSyncSanctionedLogged.has(row.id)) {
                    finalSyncSanctionedLogged.add(row.id);
                    logInfo(`finalSyncScoresForGame(${row.name}): skipping iScored final sync: Sanctioned tournament`);
                }
                return 0;
            }
        }

        const { getIScoredCredsForRoom } = await import('../utils/iscoredCreds.js');
        const creds = await getIScoredCredsForRoom(row.game_room_id);
        if (!creds) return 0;

        const { IScoredApiClient } = await import('./IScoredApiClient.js');
        const apiClient = new IScoredApiClient({ gameroomName: creds.gameroomName });

        let raw: { scores?: Array<{ name: string; score: string }> } | null = null;
        try {
            raw = await apiClient.getGameScores(row.iscored_id, 0); // 0 = all scores
        } catch (err) {
            logWarn(`finalSyncScoresForGame(${row.name}): getGameScores failed — ${err instanceof Error ? err.message : String(err)}`);
            return 0;
        }
        const incoming = raw?.scores ?? [];
        if (incoming.length === 0) return 0;

        const mappingRows = await db.all('SELECT iscored_username, discord_user_id FROM user_mappings');
        const mappingMap = new Map<string, string>();
        for (const m of mappingRows) mappingMap.set((m.iscored_username as string).toLowerCase(), m.discord_user_id as string);
        const aliasRows = await db.all('SELECT old_username, new_username FROM player_aliases');
        const aliasMap = new Map<string, string>();
        for (const a of aliasRows) aliasMap.set((a.old_username as string).toLowerCase(), a.new_username as string);

        const existingRows = await db.all(
            'SELECT id, score FROM submissions WHERE game_id = ?',
            row.id,
        );
        const existingMap = new Map<string, number>();
        for (const r of existingRows) existingMap.set(r.id as string, r.score as number);

        // Deletion tombstones — the SAME check `ScoreSyncPoller.pollOneAccount`
        // applies (see its comment). Omitting it here was a live prod defect,
        // 2026-08-17 on rtx_pinball's Blackbelt 2018:
        //
        //   00:23:38  ChalataLove submits 3,588,843,950 in Arcaid; Arcaid syncs
        //             it out to iScored.
        //   00:24:42  He deletes it in Arcaid (typo, extra digit). Tombstone
        //             written. Nothing deletes it from iScored, so it lingers
        //             there as the high score.
        //   00:25:54  He submits the correct 358,884,390.
        //   ~5s loop  The poller honours the tombstone and correctly refuses to
        //             re-import the deleted score, for two and a half hours.
        //   03:00:03  Deactivation calls THIS method, which had no tombstone
        //             check — it re-imported 3,588,843,950 and handed him a win
        //             on a score he had already deleted.
        //
        // Deleting the score on iScored too is the deeper fix (ADR 0011's
        // "no per-score delete API" premise is wrong — see ROADMAP); until then
        // this check has to exist on BOTH read paths, not one.
        const suppressionRows = await db.all(
            'SELECT iscored_username_lower, suppressed_score FROM deleted_score_suppressions WHERE game_id = ?',
            row.id,
        );
        const suppressionMap = new Map<string, number>();
        for (const r of suppressionRows) {
            suppressionMap.set(r.iscored_username_lower as string, r.suppressed_score as number);
        }

        const platform = row.iscored_default_platform ?? null;
        // ADR 0016 P2 §3b — NO INFERENCE, EVER. Same rule as ScoreSyncPoller:
        // iScored carries no per-score provenance and none may be inferred
        // (product decision 2026-07-31 — iScored is a migration stopgap).
        // `tournaments.iscored_default_engine`/`_device` are vestigial and
        // deliberately unread. Synced scores are always unknown/unknown.
        //
        // This path also deliberately has NO global fan-out (§3c) — do not add
        // one; it never had one, and synced scores are excluded from global.
        const engine = UNKNOWN;
        const device = UNKNOWN;
        const { ScoreHistoryService } = await import('../services/ScoreHistoryService.js');
        const { normalizeSubmitterUserId } = await import('../services/SubmissionContextService.js');

        let captured = 0;
        for (const entry of incoming) {
            const scoreValue = parseInt(String(entry.score).replace(/[^0-9-]/g, ''), 10);
            if (isNaN(scoreValue)) continue;

            const resolvedName = aliasMap.get(entry.name.toLowerCase()) || entry.name;
            const submissionId = `${row.id}-${resolvedName.toLowerCase()}`;

            // Matched on both the raw iScored name and the post-alias resolved
            // name, so a suppression survives a later /map-user mapping —
            // same rule as the poller.
            const suppressed = suppressionMap.get(resolvedName.toLowerCase())
                ?? suppressionMap.get(entry.name.toLowerCase());
            if (suppressed !== undefined && scoreValue <= suppressed) {
                logInfo(`   -> Final sync: skipping ${resolvedName} ${scoreValue.toLocaleString()} — deleted locally (tombstone ${suppressed.toLocaleString()}).`);
                continue;
            }

            const existingScore = existingMap.get(submissionId);
            if (existingScore !== undefined && scoreValue <= existingScore) continue;

            const discordUserId = mappingMap.get(resolvedName.toLowerCase())
                || mappingMap.get(entry.name.toLowerCase())
                || `iscored:${resolvedName}`;
            const submittedByUserId = normalizeSubmitterUserId(
                discordUserId.startsWith('iscored:') ? null : discordUserId,
            );
            const submittedByAnonymousName = submittedByUserId ? null : resolvedName;

            // F13 — never lowers a score, same rule as ScoreSyncPoller. The
            // rotation close picks its winner from `submissions` right after
            // this, so no later sync would put the score back.
            const written = await db.run(`
                INSERT INTO submissions (
                    id, game_id, iscored_username, score, timestamp, discord_user_id,
                    submitted_from_room_id, submitted_during_tournament_id, submitted_by_user_id,
                    submitted_by_anonymous_name, merged_from_anonymous_identity_id, platform,
                    engine, device
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    score = excluded.score,
                    discord_user_id = excluded.discord_user_id,
                    iscored_username = excluded.iscored_username,
                    platform = COALESCE(excluded.platform, submissions.platform),
                    -- v2.53.0: COALESCE-preserve, same rule as ScoreSyncPoller.
                    -- NULLIF drops the 'unknown' placeholder so a final sync can
                    -- never blank provenance the player supplied; the trailing
                    -- literal keeps the column non-NULL.
                    engine = COALESCE(NULLIF(excluded.engine, 'unknown'), submissions.engine, 'unknown'),
                    device = COALESCE(NULLIF(excluded.device, 'unknown'), submissions.device, 'unknown')
                WHERE excluded.score > submissions.score
            `, submissionId, row.id, resolvedName, scoreValue, new Date().toISOString(), discordUserId,
                row.game_room_id, row.tournament_id, submittedByUserId,
                submittedByAnonymousName, platform, engine, device,
            );
            if (!written.changes) continue;

            try {
                await ScoreHistoryService.log({
                    gameName: row.name,
                    gameRoomId: row.game_room_id,
                    gameId: row.id,
                    username: resolvedName,
                    discordUserId,
                    score: scoreValue,
                    source: 'sync',
                    tournamentId: row.tournament_id,
                    anonymousName: submittedByAnonymousName,
                    platform,
                    engine,
                    device,
                });
            } catch (err) {
                logWarn(`finalSyncScoresForGame(${row.name}): score_history log failed — ${err instanceof Error ? err.message : String(err)}`);
            }

            captured++;
        }

        if (captured > 0) {
            try {
                const { LeaderboardService } = await import('../services/LeaderboardService.js');
                await LeaderboardService.invalidate(row.id);
            } catch {}
        }

        return captured;
    }

    /**
     * Retrieves the currently active game for a tournament (first one found).
     */
    public async getActiveGame(tournamentId: string): Promise<Game | null> {
        const games = await this.getActiveGames(tournamentId);
        return games[0] ?? null;
    }

    /**
     * Retrieves all currently active games for a tournament.
     */
    public async getActiveGames(tournamentId: string): Promise<Game[]> {
        const db = await getDatabase();
        const rows = await db.all('SELECT * FROM games WHERE tournament_id = ? AND status = ? ORDER BY start_date ASC', tournamentId, 'ACTIVE');

        return rows.map((row: any) => ({
            id: row.id,
            tournamentId: row.tournament_id,
            name: row.name,
            iscoredId: row.iscored_id,
            styleId: row.style_id,
            status: row.status as any,
            startDate: row.start_date ? new Date(row.start_date) : undefined,
            endDate: row.end_date ? new Date(row.end_date) : undefined,
        }));
    }

    /**
     * Checks if a game is eligible to be played based on a rolling lookback period.
     * Lookback days defaults to the GAME_ELIGIBILITY_DAYS setting (default 120).
     *
     * This is the shared cooldown check the activation path runs (both the
     * rotation loop and the extra-slot fill loop call it before activating a
     * queued row). PickAlertService reuses it verbatim so the Picks nav badge
     * can never disagree with what maintenance will actually do — pass
     * `{ quiet: true }` for such read-only probes so a per-navigation check
     * doesn't emit a log line per queued game.
     */
    public async isGameEligible(tournamentId: string, gameName: string, lookbackDaysParam?: number, opts?: { quiet?: boolean; globalGameId?: string | null }): Promise<boolean> {
        const db = await getDatabase();

        // Read from tournament column, fallback to parameter, then hardcoded default
        let lookbackDays: number;
        if (lookbackDaysParam !== undefined) {
            lookbackDays = lookbackDaysParam;
        } else {
            const tournament = await db.get('SELECT eligibility_days FROM tournaments WHERE id = ?', tournamentId);
            lookbackDays = tournament?.eligibility_days ?? 120;
        }

        const lookbackDate = new Date();
        lookbackDate.setDate(lookbackDate.getDate() - lookbackDays);
        const lookbackString = lookbackDate.toISOString();

        // A51.2 (v2.307.0): with the catalogue game known, a FINISHED run of
        // the SAME name linked to a DIFFERENT game is not its cooldown (two
        // VPS games named "Big Trouble in Little China" are two games).
        // Everything else still counts: an unlinked run (nothing says which
        // game it was), a variant-name run ("Twilight Zone (VPW)"), and a LIVE
        // run of any game of the name, which the name-keyed active-twin guard
        // blocks anyway.
        const globalGameId = opts?.globalGameId ?? null;
        const row = await db.get<{ count: number }>(
            `SELECT COUNT(*) as count FROM games
             WHERE tournament_id = ?
             AND (name = ? OR name LIKE ? || ' %')
             AND start_date >= ?
             AND status != 'QUEUED'
             AND NOT (? IS NOT NULL AND global_game_id IS NOT NULL AND global_game_id != ?
                      AND status != 'ACTIVE' AND LOWER(TRIM(name)) = LOWER(TRIM(?)))`,
            tournamentId, gameName, gameName, lookbackString, globalGameId, globalGameId, gameName
        );

        const count = row?.count ?? 0;

        if (count > 0) {
            if (!opts?.quiet) logInfo(`Game '${gameName}' is NOT eligible (played within last ${lookbackDays} days).`);
            return false;
        }

        if (!opts?.quiet) logInfo(`Game '${gameName}' is eligible.`);
        return true;
    }

    /**
     * Executes the full maintenance routine for a specific tournament.
     * Supports multi-slot tournaments (max_active_games > 1):
     * each active game is processed independently with its own winner and queued replacement.
     * Uses per-tournament mutex to prevent concurrent maintenance collisions.
     */
    public async runMaintenance(tournamentId: string): Promise<void> {
        // Per-tournament mutex: wait for any in-flight maintenance to complete
        const existing = this.maintenanceLocks.get(tournamentId);
        if (existing) {
            logWarn(`Maintenance already running for tournament ${tournamentId}, waiting...`);
            await existing;
        }

        // Resolve the room upfront so the S10 maintenance-run trail can attribute
        // BOTH success and error rows to the room (the health surface joins by
        // game_room_id, so an unattributed error row would be invisible to the
        // admin — exactly the failure we want surfaced). Best-effort.
        let gameRoomId: string | null = null;
        try {
            const db = await getDatabase();
            const row = await db.get('SELECT game_room_id FROM tournaments WHERE id = ?', tournamentId);
            gameRoomId = row?.game_room_id ?? null;
        } catch { /* non-fatal — trail row carries null */ }

        const maintenancePromise = this.runMaintenanceInternal(tournamentId);
        this.maintenanceLocks.set(tournamentId, maintenancePromise);

        const startedAtMs = Date.now();
        const startedAtIso = new Date(startedAtMs).toISOString();
        try {
            const result = await maintenancePromise;
            // AWAITED (was fire-and-forget `void`): callers — the S10 Force
            // Maintenance endpoint and the s10 tests — read the trail row
            // right after runMaintenance resolves; on a slow runner the read
            // could beat the un-awaited INSERT (flaked CI 2026-07-19).
            // record() never throws (internal try/catch), so awaiting cannot
            // break the run.
            await MaintenanceRunService.record({
                gameRoomId,
                tournamentId,
                outcome: result.outcome,
                summary: result.summary,
                startedAt: startedAtIso,
                finishedAt: new Date().toISOString(),
                durationMs: Date.now() - startedAtMs,
            });
        } catch (err) {
            await MaintenanceRunService.record({
                gameRoomId,
                tournamentId,
                outcome: 'error',
                summary: err instanceof Error ? err.message : String(err),
                startedAt: startedAtIso,
                finishedAt: new Date().toISOString(),
                durationMs: Date.now() - startedAtMs,
            });
            throw err;
        } finally {
            this.maintenanceLocks.delete(tournamentId);
        }
    }

    private async runMaintenanceInternal(tournamentId: string): Promise<MaintenanceRunOutcome> {
        // Season pause / finish (docs/season-format-plan.md §6). The cron keeps
        // firing and keeps skipping; the current table stays ACTIVE and open
        // while paused (an admin who wants it closed uses the lock affordance).
        // Recorded in maintenance_runs like any other skip by runMaintenance.
        {
            const db = await getDatabase();
            const season = await db.get(
                'SELECT format, season_table_count, season_paused_at, season_finished_at FROM tournaments WHERE id = ?',
                tournamentId,
            );
            // W33: rotation maintenance never touches an EVENT — it would
            // complete a live round and auto-pick a non-round game in its place.
            // The Scheduler no longer registers a cron for one; this covers
            // Force Maintenance and anything else that calls in directly.
            if (season?.format === 'event') {
                logInfo(`Tournament ${tournamentId} is an event — skipping rotation maintenance.`);
                return { outcome: 'skipped', summary: 'event (rounds run on their own clock)' };
            }
            if (season?.season_table_count != null) {
                if (season.season_finished_at) {
                    logInfo(`Season ${tournamentId} has finished — skipping maintenance.`);
                    return { outcome: 'skipped', summary: 'season finished' };
                }
                if (season.season_paused_at) {
                    logInfo(`Season ${tournamentId} is paused — skipping maintenance.`);
                    return { outcome: 'skipped', summary: 'season paused' };
                }
            }
        }

        // Pause score poller during maintenance to avoid conflicts
        const { ScoreSyncPoller } = await import('./ScoreSyncPoller.js');
        const poller = ScoreSyncPoller.getInstance();
        poller.pause();

        try {
            // Resolve creds upfront so we can route the entire run through
            // IScoredSessionRegistry. The registry serializes per-account
            // operations end-to-end: parallel cron fires on the same iScored
            // account share a single Playwright session, eliminating the
            // dropdown-state-flipping contention that caused silent
            // "not found in dropdown" delete failures (see ROADMAP entry,
            // 2026-04-29 incident).
            const db = await getDatabase();
            const tournamentRow = await db.get(
                'SELECT game_room_id FROM tournaments WHERE id = ?',
                tournamentId,
            );
            const { getIScoredCredsForRoom } = await import('../utils/iscoredCreds.js');
            const creds = await getIScoredCredsForRoom(tournamentRow?.game_room_id);

            if (creds) {
                return await IScoredSessionRegistry.getInstance().withSession(creds, async (client) => {
                    // Rollback safety net (v2.117.0): capture the iScored room
                    // BEFORE any rotation work deactivates/deletes anything.
                    // Debounced per account, so the Wed 22:00 multi-tournament
                    // fire on one account writes exactly one snapshot. Never
                    // throws — a missing snapshot must not stop maintenance.
                    const { IScoredSnapshotService } = await import('../services/IScoredSnapshotService.js');
                    await IScoredSnapshotService.captureBeforeMutation(
                        client, creds, 'maintenance',
                        tournamentRow?.game_room_id ? [tournamentRow.game_room_id] : [],
                    );
                    return await this.runMaintenanceWork(tournamentId, client, creds);
                });
            } else {
                return await this.runMaintenanceWork(tournamentId, null, null);
            }
        } finally {
            poller.resume();
        }
    }

    private async runMaintenanceWork(
        tournamentId: string,
        client: IScoredClient | null,
        creds: IScoredCreds | null,
    ): Promise<MaintenanceRunOutcome> {
        const db = await getDatabase();
        const tournamentRow = await db.get('SELECT * FROM tournaments WHERE id = ?', tournamentId);
        if (!tournamentRow) throw new Error(`Tournament ${tournamentId} not found.`);

        // S7 — pause/resume defensive guard. Pausing a tournament flips
        // `is_active=0` and `Scheduler.reload()` removes its maintenance cron,
        // so the normal API path never reaches here for a paused tournament.
        // But a manual `runMaintenance()` call (or a task that wasn't reloaded)
        // could — short-circuit so a paused tournament never rotates/activates.
        if (!tournamentRow.is_active) {
            logInfo(`Tournament "${tournamentRow.name}" is paused (is_active=0) — skipping maintenance.`);
            return { outcome: 'skipped', summary: 'Skipped — tournament paused' };
        }

        const term = getTerminology(tournamentRow.mode);
        const { resolveAnnouncementChannelId } = await import('../utils/discord.js');
        // v2.221.0 (E8): two kinds post from this path. `channelId` carries
        // tournament posts (Now Active, Rotation, Congrats, season standings);
        // `picksChannelId` carries pick prompts and warnings.
        const channelId: string | null = await resolveAnnouncementChannelId(
            tournamentRow.game_room_id,
            tournamentRow.discord_channel_id,
            'tournament',
            tournamentRow.discord_announce_routes,
        );
        const picksChannelId: string | null = await resolveAnnouncementChannelId(
            tournamentRow.game_room_id,
            tournamentRow.discord_channel_id,
            'picks',
            tournamentRow.discord_announce_routes,
        );

        logInfo(`Starting maintenance for ${term.tournament}: ${tournamentRow.name}`);

        // --- Gather all active games and queued games ---
        const activeGames = await this.getActiveGames(tournamentId);
        const queuedRows = await db.all(
            `SELECT * FROM games WHERE tournament_id = ? AND status = ? ORDER BY ${QUEUE_ORDER_SQL}`,
            tournamentId, 'QUEUED'
        );

        if (activeGames.length === 0 && queuedRows.length === 0) {
            logWarn(`No active or queued ${term.game} for ${term.tournament} "${tournamentRow.name}". Nothing to do.`);
            return { outcome: 'skipped', summary: 'Skipped — no active or queued games' };
        }

        // Process each active game slot independently.
        // Each active game pairs with the next available queued game (FIFO).
        const queuedQueue = [...queuedRows]; // mutable copy to consume from
        let seasonFinished = false;

        try {
            for (const activeGame of activeGames) {
                await this.processSlotMaintenance(
                    db, tournamentRow, activeGame, queuedQueue, client,
                    creds?.publicUrl ?? null, creds?.gameroomName ?? null,
                    term, channelId, tournamentId, picksChannelId,
                );
            }

            // If there are more queued games than active games (e.g. tournament was just
            // expanded to more slots), activate remaining queued games up to max_active_games.
            const maxSlots = tournamentRow.max_active_games ?? 1;
            const currentActive = await this.getActiveGames(tournamentId);
            // 2026-08-27 incident: pending pick slots RESERVE their slot. The
            // per-slot cascade above may have just granted a pick window; this
            // loop used to see that slot as free and hand it to whoever else
            // had something queued — activating another player's pick because
            // someone won, exactly what the pick-delegation contract forbids.
            const pendingPickSlots = await this.countPendingPickSlots(tournamentId);
            let slotsAvailable = maxSlots - currentActive.length - pendingPickSlots;

            // Season end (plan §6): once the bound is reached nothing more is
            // activated. processSlotMaintenance normally stamps + announces
            // first; this call is the idempotent backstop for a run that
            // completed no slot.
            if (await this.seasonBoundReached(tournamentRow)) {
                await this.finishSeason(tournamentRow, channelId);
                seasonFinished = true;
                slotsAvailable = 0;
            }

            // Consume a FRESH queue here, never the run-start `queuedQueue`
            // snapshot.
            //
            // INCIDENT (prod 2026-08-20 03:00 UTC, WG-VPXS): since the pick-
            // delegation arc (2026-08-17) the per-slot cascade consumes queued
            // rows through fresh DB reads (`nextEligibleQueuedFor`) and flips
            // the chosen row to ACTIVE. The run-start snapshot still held that
            // row, so this loop re-encountered the just-activated game ("Bad
            // Cats"), `isGameEligible` returned false (the game's own fresh
            // activation counts as "played within the lookback"), and the
            // cooldown branch below issued a DELETE against a live ACTIVE game
            // with an open iScored board. Only the `leaderboard_cache.game_id`
            // NO-ACTION FK blocked it, and the resulting SQLITE_CONSTRAINT
            // aborted the rest of the maintenance run (second slot unfilled).
            const freshQueue = await db.all(
                `SELECT * FROM games WHERE tournament_id = ? AND status = ? ORDER BY ${QUEUE_ORDER_SQL}`,
                tournamentId, 'QUEUED'
            );

            while (slotsAvailable > 0 && freshQueue.length > 0) {
                const queuedRow = freshQueue.shift()!;
                // Skip placeholder picker slots
                if (queuedRow.name === '[Pending Pick]') continue;

                // v2.103.0 duplicate-activation guard, queued-promotion twin of
                // activateGame's check: a same-name game already ACTIVE means
                // this row stays QUEUED (not deleted — it activates naturally
                // once the twin completes and cooldown allows).
                //
                // ORDER MATTERS — this runs BEFORE the cooldown revalidation.
                // A queued twin of an ACTIVE game trivially fails the cooldown
                // check (its own ACTIVE twin is a recent non-QUEUED row), so
                // while cooldown went first this guard was unreachable dead
                // code on exactly the rows it was written to protect: they were
                // deleted instead of left queued.
                const activeTwin = await db.get(
                    `SELECT id FROM games WHERE tournament_id = ? AND status = 'ACTIVE' AND LOWER(name) = LOWER(?)`,
                    tournamentId, queuedRow.name,
                );
                if (activeTwin) {
                    logWarn(`   -> Skipping queued game "${queuedRow.name}" — a same-name game is already ACTIVE in this tournament. Leaving it queued.`);
                    continue;
                }

                // Cooldown revalidation — a game that became ineligible while
                // queued goes ON HOLD (v2.126.0), not away. `queue_held_at`
                // keeps the row QUEUED and, via QUEUE_ORDER_SQL, ahead of its
                // owner's unheld picks, so it is the first thing considered
                // once the cooldown clears. Pre-v2.126.0 this branch DELETEd —
                // which is also what made the 2026-08-20 stale-snapshot bug
                // destructive rather than merely wrong.
                // A one-time exception (A6) counts as eligible here too.
                if (!(await this.isQueuedRowEligible(queuedRow))) {
                    if (!queuedRow.queue_held_at) await this.holdQueuedRow(queuedRow);
                    else logInfo(`   -> Queued game "${queuedRow.name}" is still on hold (cooldown).`);
                    continue;
                }

                let newIscoredId: string | null = null;
                if (client && !queuedRow.iscored_id) {
                    try {
                        const styleId = queuedRow.style_id || undefined;
                        newIscoredId = await createIScoredGame(client, {
                            roomId: tournamentRow.game_room_id, name: queuedRow.name, styleId,
                            tag: tournamentRow.type, gameId: queuedRow.id,
                        });
                        await client.setGameTags(newIscoredId, tournamentRow.type);
                        await client.setGameStatus(newIscoredId, { locked: false, hidden: false });
                    } catch (err) {
                        logError(`Failed to create extra queued game on iScored: ${queuedRow.name}`, err);
                    }
                } else if (client && queuedRow.iscored_id) {
                    try { await client.setGameStatus(queuedRow.iscored_id, { locked: false, hidden: false }); } catch {}
                }

                const finalId = newIscoredId ?? queuedRow.iscored_id ?? null;
                // The queue columns are cleared on promotion
                // (`QUEUE_LEAVE_SET_SQL`): an ACTIVE row is no longer in
                // anybody's queue, and leftover positions/holds are what let a
                // stale snapshot mistake it for a queued row.
                await db.run(
                    `UPDATE games SET status = ?, start_date = ?, iscored_id = COALESCE(?, iscored_id), ${QUEUE_LEAVE_SET_SQL} WHERE id = ?`,
                    'ACTIVE', new Date().toISOString(), finalId, queuedRow.id
                );
                await rememberCatalogueEntry(queuedRow.id);
                logInfo(`   -> Activated extra slot: ${queuedRow.name}`);
                RotationAuditService.log({
                    gameRoomId: tournamentRow.game_room_id,
                    tournamentId,
                    tournamentName: tournamentRow.name,
                    eventType: 'game_activated',
                    actor: 'system:cron',
                    source: 'fill_loop',
                    queueOwner: queuedRow.picker_discord_id ?? null,
                    gameId: queuedRow.id,
                    gameName: queuedRow.name,
                    details: { slotsAvailableBefore: slotsAvailable, maxSlots, iscoredId: finalId, ...usedExceptionDetail(queuedRow) },
                }).catch(() => {});
                await this.afterQueueConsumed(tournamentId, queuedRow.picker_discord_id);

                if (channelId) {
                    const color = getTournamentColor(tournamentRow.type);
                    const embed = new EmbedBuilder()
                        .setTitle(`Now Active: ${queuedRow.name}`)
                        .setDescription(await PlayTableService.withPlayLine(`New ${term.game} slot opened for **${tournamentRow.name}**!`, queuedRow.id))
                        .setColor(color)
                        .setFooter({ text: tournamentRow.name })
                        .setTimestamp();
                    const sent = await sendChannelEmbed(channelId, embed);
                    await DiscordScorePostService.rememberActivationThread(sent, tournamentId, queuedRow.name);
                }

                slotsAvailable--;
            }
        } finally {
            // Session lifecycle is owned by IScoredSessionRegistry; we never
            // disconnect the client here. The registry holds it for an idle
            // TTL so consecutive batch members reuse the same Playwright page.
        }

        logInfo(`Maintenance complete for ${tournamentRow.name}`);

        // Reorder iScored lineup based on tournament display_order. Scope to
        // this room only — pre-fix this scanned every room's lineup on every
        // maintenance fire, which was wasteful (running 5 weeklies on the same
        // room re-ordered the same lineup 5 times). Pass the shared client so
        // the reorder reuses the registry-managed session.
        try {
            await this.reorderIScoredLineup(tournamentRow.game_room_id ?? undefined, client);
        } catch (err) {
            logWarn('Failed to reorder iScored lineup after maintenance:', err);
        }

        // Run cleanup for 'immediate' and 'retain' modes inline. For 'scheduled'
        // mode, run cleanup inline IFF the cleanup cron's minute/hour/dom/dow
        // fields would all match right now in the cleanup's timezone — i.e. the
        // separate scheduled cleanup cron would also be firing this minute. This
        // eliminates the race on overlapping crons (e.g. maintenance `0 22 * * *`
        // + cleanup `0 22 * * 3` — Wed 22:00 fired both, cleanup's SELECT ran
        // before maintenance had completed today's active game, leaving the just-
        // completed game stuck in COMPLETED until next Wed). The separate
        // scheduled cleanup cron still fires; it'll just find zero COMPLETED rows
        // because we already hid them — idempotent, no harm. Pass the shared
        // client so cleanup reuses the maintenance session.
        let cleanupRule: CleanupRule = { mode: 'retain', count: 0 };
        try { cleanupRule = JSON.parse(tournamentRow.cleanup_rule || '{}'); } catch {}
        if (cleanupRule.mode === 'immediate' || cleanupRule.mode === 'retain' || cleanupRule.mode === 'never') {
            try {
                await this.runCleanup(tournamentId, cleanupRule, client, creds);
            } catch (err) {
                logWarn(`Failed to run cleanup for ${tournamentRow.name}:`, err);
            }
        } else if (
            cleanupRule.mode === 'scheduled'
            // Same zone the scheduled cleanup cron registers with (rule zone ->
            // room ROOM_TIMEZONE -> BOT_TIMEZONE), or the inline match and the
            // cron would disagree about "right now".
            && this.cleanupCronMatchesNow(cleanupRule.cron, await resolveTournamentTimezone(cleanupRule.timezone, tournamentRow.game_room_id))
        ) {
            try {
                logInfo(`Running scheduled cleanup inline (cron overlaps with this maintenance run)`);
                await this.runCleanup(tournamentId, { mode: 'immediate' }, client, creds);
            } catch (err) {
                logWarn(`Failed to run inline scheduled cleanup for ${tournamentRow.name}:`, err);
            }
        }

        return {
            outcome: 'success',
            summary: `Completed — ${activeGames.length} active slot(s) processed${seasonFinished ? ' — season finished' : ''}`,
        };
    }

    /**
     * Returns true if the given 5-field cron expression's minute/hour/day-of-
     * month/month/day-of-week fields all match the current moment in `tz`.
     * Used to detect "the scheduled cleanup cron would fire right now," so
     * maintenance can run cleanup inline and avoid the race with the parallel
     * cleanup cron task.
     *
     * Supports `*`, single integers, comma-separated lists (`1,3,5`), and
     * inclusive ranges (`1-5`). That's the full set used by maintenance and
     * cleanup crons in this codebase — no step values, no `L`, no named
     * weekdays. If the expression is malformed, returns false (better to skip
     * inline cleanup than to fire it incorrectly; the separate cron is still
     * registered).
     */
    private cleanupCronMatchesNow(cron: string, tz?: string, nowOverride?: Date): boolean {
        const timezone = tz || serverTimezone();
        const parts = cron.trim().split(/\s+/);
        if (parts.length !== 5) return false;
        const minF = parts[0]!;
        const hourF = parts[1]!;
        const domF = parts[2]!;
        const monF = parts[3]!;
        const dowF = parts[4]!;

        // Build a "now in tz" Date. Same idiom used elsewhere in Scheduler.ts.
        // nowOverride is supplied by tests to make the match deterministic.
        const now = new Date((nowOverride ?? new Date()).toLocaleString('en-US', { timeZone: timezone }));
        const matchField = (field: string, value: number): boolean => {
            if (field === '*') return true;
            for (const part of field.split(',')) {
                if (part.includes('-')) {
                    const range = part.split('-').map(s => parseInt(s, 10));
                    const lo = range[0];
                    const hi = range[1];
                    if (lo !== undefined && hi !== undefined && Number.isFinite(lo) && Number.isFinite(hi) && value >= lo && value <= hi) return true;
                } else {
                    const n = parseInt(part, 10);
                    if (Number.isFinite(n) && value === n) return true;
                }
            }
            return false;
        };

        return matchField(minF, now.getMinutes())
            && matchField(hourF, now.getHours())
            && matchField(domF, now.getDate())
            && matchField(monF, now.getMonth() + 1)
            && matchField(dowF, now.getDay());
    }

    /**
     * Processes maintenance for a single active game slot:
     * lock on iScored, scrape winner, complete, activate next queued, assign picker.
     */
    private async processSlotMaintenance(
        db: any,
        tournamentRow: any,
        activeGame: Game,
        queuedQueue: any[],
        client: IScoredClient | null,
        publicUrl: string | null,
        gameroomName: string | null,
        term: ReturnType<typeof getTerminology>,
        channelId: string | null,
        tournamentId: string,
        /** The `picks`-kind channel (E8); defaults to `channelId`. */
        picksChannelId: string | null = channelId,
    ): Promise<void> {
        const hasPublicUrl = !!publicUrl;
        logInfo(`   Processing slot: ${activeGame.name}`);

        let winnerIscoredName: string | null = null;
        let winnerScore: number | null = null;

        // --- iScored housekeeping for this slot ---
        // v2.7.x: matches the deactivateGame contract — capture pending iScored
        // scores into submissions, then LOCK the iScored game so it stays
        // visible historically but accepts no new scores. Actual deletion is
        // delegated to runCleanup (cleanup_rule retain/scheduled/immediate),
        // which respects per-tournament retention policy.
        if (activeGame.iscoredId) {
            try {
                const captured = await this.finalSyncScoresForGame({
                    id: activeGame.id,
                    name: activeGame.name,
                    iscored_id: activeGame.iscoredId,
                    tournament_id: activeGame.tournamentId,
                    game_room_id: tournamentRow.game_room_id ?? null,
                    // ADR 0016 P2 §3b: no engine/device defaults are passed —
                    // finalSyncScoresForGame stamps unknown/unknown itself.
                    iscored_default_platform: tournamentRow.iscored_default_platform ?? null,
                });
                if (captured > 0) {
                    logInfo(`   -> Final-synced ${captured} score(s) from iScored before lock`);
                }
            } catch (err) {
                logError('   -> Final sync from iScored failed (continuing):', err);
            }

            if (client) {
                const otherActive = await db.get(
                    `SELECT id FROM games WHERE iscored_id = ? AND status = 'ACTIVE' AND id != ?`,
                    activeGame.iscoredId, activeGame.id,
                );
                if (otherActive) {
                    logInfo(`   -> Skipping iScored lock — another active game shares iscored_id ${activeGame.iscoredId}`);
                } else if (!(await iscoredLocksOnComplete(tournamentRow.game_room_id))) {
                    logInfo(`   -> Left open on iScored (room setting): ${activeGame.name}`);
                } else {
                    try {
                        await client.setGameStatus(activeGame.iscoredId, { locked: true });
                        logInfo(`   -> Locked on iScored: ${activeGame.name}`);
                    } catch (err) {
                        logError('   -> Failed to lock game on iScored (continuing):', err);
                    }
                }
            }
        }

        // --- Winner resolution: local DB is canonical (v2.2.1) ---
        // Previously iScored was the primary source and local DB was the fallback.
        // That broke rooms with anonymous submissions (pre-v2.79.0, before login
        // became mandatory for all score submissions): those scores live in
        // `submissions` but may never reach iScored (iScored can reject them —
        // seen "Access Denied" on a 99.9B submission), so the bot would announce
        // whoever was on top in iScored, not whoever was on top in the room.
        // `submissions` is the union of (Discord-submitted) + (guest-submitted) +
        // (iScored-synced via ScoreSyncPoller), so it's the right source.
        const topSubmission = await db.get(
            `SELECT iscored_username, score, discord_user_id, submitted_by_user_id FROM submissions
             WHERE game_id = ? ORDER BY score DESC LIMIT 1`,
            activeGame.id
        );
        if (topSubmission) {
            winnerIscoredName = topSubmission.iscored_username;
            winnerScore = topSubmission.score;
            logInfo(`   -> Top scorer (local DB): ${winnerIscoredName} (${winnerScore?.toLocaleString() ?? 'N/A'})`);
        }

        // Fallback to iScored only when local DB is empty (pure iScored-driven
        // legacy room that never saw a web/Discord submission). Never in a
        // Sanctioned tournament: its iScored scores are refused (W147), so an
        // empty board has no winner.
        if (!winnerIscoredName && client && activeGame.iscoredId
            && (await checkSanctionedTypedSubmission(tournamentId)).ok) {
            const useApi = process.env.ISCORED_API_ENABLED !== 'false';
            if (useApi) {
                try {
                    const { IScoredApiClient } = await import('./IScoredApiClient.js');
                    const apiClient = new IScoredApiClient(
                        gameroomName ? { gameroomName } : undefined,
                    );
                    const gameScores = await apiClient.getGameScores(activeGame.iscoredId, 1);
                    const topScore = gameScores.scores?.[0];
                    if (topScore) {
                        winnerIscoredName = topScore.name;
                        const rawScore = String(topScore.score).replace(/[^0-9]/g, '');
                        winnerScore = parseInt(rawScore, 10) || null;
                        logInfo(`   -> Top scorer (iScored API fallback): ${winnerIscoredName} (${winnerScore?.toLocaleString() ?? 'N/A'})`);
                    }
                } catch (err) {
                    logError('   -> iScored API fallback failed:', err);
                    if (publicUrl) {
                        try {
                            const scores = await client.scrapePublicScores(publicUrl, activeGame.iscoredId);
                            if (scores.length > 0) {
                                winnerIscoredName = scores[0].name;
                                const rawScore = String(scores[0].score).replace(/[^0-9]/g, '');
                                winnerScore = parseInt(rawScore, 10) || null;
                                logInfo(`   -> Top scorer (Playwright fallback): ${winnerIscoredName} (${winnerScore?.toLocaleString() ?? 'N/A'})`);
                            }
                        } catch (err2) {
                            logError('   -> Playwright fallback also failed:', err2);
                        }
                    }
                }
            } else if (publicUrl) {
                try {
                    const scores = await client.scrapePublicScores(publicUrl, activeGame.iscoredId);
                    if (scores.length > 0) {
                        winnerIscoredName = scores[0].name;
                        const rawScore = String(scores[0].score).replace(/[^0-9]/g, '');
                        winnerScore = parseInt(rawScore, 10) || null;
                        logInfo(`   -> Top scorer (Playwright): ${winnerIscoredName} (${winnerScore?.toLocaleString() ?? 'N/A'})`);
                    }
                } catch (err) {
                    logError('   -> Failed to scrape public scores (continuing):', err);
                }
            }
        }

        if (!winnerIscoredName) {
            logWarn('   -> No scores found in local DB or iScored.');
        }

        // --- Mark active game COMPLETED ---
        // iscored_id is intentionally KEPT non-NULL so runCleanup
        // (cleanup_rule retain/scheduled/immediate) can find this row later.
        // The duplicate-DM bug is now killed by the SyncPoller's ORDER BY
        // status pref + recency (see ScoreSyncPoller Fix B comment).
        await db.run(
            'UPDATE games SET status = ?, end_date = ? WHERE id = ?',
            'COMPLETED', new Date().toISOString(), activeGame.id
        );
        logInfo(`   -> Marked COMPLETED in DB: ${activeGame.name}`);

        // Log tournament completion event
        if (tournamentRow.game_room_id) {
            RoomEventService.log(tournamentRow.game_room_id, 'tournament_completion', {
                tournamentName: tournamentRow.name,
            }).catch(() => {});
        }

        RotationAuditService.log({
            gameRoomId: tournamentRow.game_room_id,
            tournamentId,
            tournamentName: tournamentRow.name,
            eventType: 'game_deactivated',
            actor: 'system:cron',
            gameId: activeGame.id,
            gameName: activeGame.name,
            details: { trigger: 'end_of_round' },
        }).catch(() => {});

        // Resolve winner
        // v2.35.0 — prefer the top submission's OWN attribution
        // (submitted_by_user_id for web submits, discord_user_id for legacy
        // Discord-bot submits/iScored sync) over the user_mappings
        // iscored-username lookup. This makes Google-identified web players
        // first-class winners (they never get a user_mappings row — that
        // table is Discord-alias-only) and is also just more precise for
        // Discord users: a direct attribution beats a name-based guess.
        // Fall back to the user_mappings lookup only when the submission row
        // has no attribution at all (pure iScored-synced/anonymous rows).
        //
        // `discord_user_id` on `submissions` is legacy NOT NULL — anonymous/
        // community submits write a sentinel ('COMMUNITY', 'ANON', 'SYSTEM')
        // rather than leaving it null, so it must be shape-checked via
        // isProviderUserId before being trusted as a real attribution
        // (submitted_by_user_id has no such legacy sentinel problem — it's
        // NULL or a real id, never a placeholder string).
        const directDiscordUserId = topSubmission?.discord_user_id && isProviderUserId(topSubmission.discord_user_id)
            ? topSubmission.discord_user_id
            : null;
        let winnerId: string | null = topSubmission?.submitted_by_user_id || directDiscordUserId || null;
        if (winnerId) {
            logInfo(`   -> Winner ID resolved from submission attribution: ${winnerId}`);
        } else if (winnerIscoredName) {
            const mapping = await db.get(
                'SELECT discord_user_id FROM user_mappings WHERE LOWER(iscored_username) = LOWER(?)',
                winnerIscoredName
            );
            if (mapping?.discord_user_id) {
                winnerId = mapping.discord_user_id;
                logInfo(`   -> Winner Discord ID resolved: <@${winnerId}>`);
            } else {
                logWarn(`   -> Winner '${winnerIscoredName}' has no Discord mapping. Use /map-user to link them.`);
            }
        }

        // Rotation log — WHO the slot resolved as its winner and off which
        // score. Written even when nobody was found: "no scores were on the
        // board" is the answer to half the questions this trail exists for.
        RotationAuditService.log({
            gameRoomId: tournamentRow.game_room_id,
            tournamentId,
            tournamentName: tournamentRow.name,
            eventType: 'winner_resolved',
            actor: 'system:cron',
            gameId: activeGame.id,
            gameName: activeGame.name,
            details: {
                winnerName: winnerIscoredName,
                winnerId,
                score: winnerScore,
                fromGame: activeGame.name,
                resolved: !!winnerIscoredName,
            },
        }).catch(() => {});

        // S13 — trophy case: record the tournament win. award() never throws
        // (fully try/catch-wrapped), so awaiting it here is safe.
        if (winnerIscoredName) {
            await AchievementService.award({
                gameRoomId: tournamentRow.game_room_id ?? null,
                discordUserId: winnerId,
                iscoredUsername: winnerIscoredName,
                type: 'tournament_win',
                gameName: activeGame.name,
                gameId: activeGame.id,
                tournamentId,
                metadata: { score: winnerScore },
            });
        }

        // Lobby feed: tournament results
        if (tournamentRow.game_room_id) {
            trackBackground(import('../services/LobbyFeedService.js').then(({ LobbyFeedService }) => {
                return LobbyFeedService.emit({
                    gameRoomId: tournamentRow.game_room_id,
                    type: 'tournament_results',
                    icon: undefined,
                    title: `${tournamentRow.name} complete — ${winnerIscoredName || 'Unknown'} takes 1st!`,
                    subtitle: activeGame.name,
                    tournamentId: tournamentRow.id,
                    playerId: winnerId || undefined,
                    gameName: activeGame.name,
                    // v2.238.0 (B24): the run, so the Lobby item opens its
                    // final standings (`/:slug/tournaments/:id?run=`).
                    metadata: { score: winnerScore, gameId: activeGame.id },
                }).catch(() => {});
            }).catch(() => {}));

            // Notify winner via DM
            if (winnerId) {
                trackBackground(import('../services/NotificationService.js').then(({ NotificationService }) => {
                    const room = db.get('SELECT slug FROM game_rooms WHERE id = ?', tournamentRow.game_room_id);
                    return (room as Promise<any>).then((r: any) => {
                        const link = r?.slug ? NotificationService.buildLink(r.slug) : '';
                        return NotificationService.notify({
                            userId: winnerId!,
                            type: 'tournamentWin',
                            message: `Congrats! You won **${activeGame.name}** in **${tournamentRow.name}**!${winnerScore ? ` Score: **${winnerScore.toLocaleString()}**` : ''}${link ? `\n${link}` : ''}`,
                            roomId: tournamentRow.game_room_id,
                            tournamentId,
                            pushUrl: link || undefined,
                        }).catch(() => {});
                    }).catch(() => {});
                }).catch(() => {}));
            }
        }

        // Who the cascade is about to drop. Computed here (not inside the
        // cascade block) because BOTH the completion embed and the activation
        // copy below need it, and because the max-slots / duplicate-placeholder
        // guards can `return` before the cascade ever runs - the completion
        // embed is the one announcement that always fires.
        const strippedLeaders = await resolveStrippedLeaders(db, activeGame.id, MAX_PLACES);
        const strippedNarrative = strippedLeaderNarrative(strippedLeaders);

        // Announce completion
        if (channelId) {
            const color = getTournamentColor(tournamentRow.type);
            const embed = new EmbedBuilder()
                .setTitle(`${tournamentRow.name} — Rotation`)
                .setColor(color)
                .setTimestamp();

            // Resolve user-chosen display name when set (falls back to iScored alias).
            const winnerDisplayName = winnerId
                ? await (await import('../services/UserProfileService.js')).UserProfileService.getDisplayName(winnerId).catch(() => null)
                : null;
            const winnerLabel = winnerDisplayName || winnerIscoredName || 'Unknown';
            // v2.155.7 — the winner line is a RECORD, not an address: a plain
            // bold name renders identically on every client, where a `<@id>`
            // inside an embed shows as the raw snowflake until the viewer's
            // client has that user cached (owner's phone, 2026-09-07). The
            // ping lives on the embed that actually asks something of the
            // winner (Pick Needed / Now Active below), so one rotation buzzes
            // them once.
            const displayName = winnerId ? `**${escapeMd(winnerLabel)}**` : (winnerIscoredName ? `\`${winnerIscoredName}\`` : null);
            let desc = `**Closed:** ${activeGame.name}`;
            if (displayName) {
                desc += `\n**Winner:** ${displayName}`;
                if (winnerScore) desc += ` — **${winnerScore.toLocaleString()}**`;
            }
            // v2.2.1 -> 2026-08-20: this used to be a winner-only 'Is this you?'
            // paragraph. It now covers EVERY leader the cascade will skip, and
            // says out loud that the pick moves on - see
            // `strippedLeaderNarrative`. Do not re-add a second claim message
            // elsewhere; one line per stripped leader, in one place.
            if (strippedNarrative) desc += `\n\n${strippedNarrative}`;
            // v2.238.0 (B24): link the run's final standings on the site.
            const standingsLink = await this.runStandingsLink(db, tournamentRow.game_room_id, tournamentId, activeGame.id);
            if (standingsLink) desc += `\n[Final standings](${standingsLink})`;
            embed.setDescription(desc);
            await sendChannelEmbed(channelId, embed);
        }

        // Season end (docs/season-format-plan.md §6): the table just completed
        // counts. At the bound, activate nothing — stamp once and announce the
        // final standings instead of a pick prompt / "nothing queued" notice.
        if (await this.seasonBoundReached(tournamentRow)) {
            await this.finishSeason(tournamentRow, channelId);
            return;
        }

        // --- Decide who gets the pick for this slot ---
        //
        // Pre-2026-08-17 this took the head of a tournament-GLOBAL FIFO queue,
        // and only consulted dispositions when that queue happened to be empty.
        // Two consequences, both seen in prod on 2026-08-17: winning activated
        // whoever queued first (ChalataLove won Blackbelt 2018 and soggybacon's
        // `Magic Castle` activated while the winner's own `Xena` was skipped),
        // and nominate/forfeit were unreachable whenever anything was queued.
        //
        // Queues are now PER PLAYER — "my pick if I win", never a room-level
        // play-next list — and `pickResolution.resolvePick` is the single
        // decision point. See docs/contracts/pick-delegation-contract.md.

        // Sweep genuinely ORPHANED picker placeholders (their won game is gone).
        // A placeholder belonging to a different LIVE slot is deliberately left
        // alone: deleting it would cancel that slot's running pick window.
        for (const candidate of queuedQueue) {
            if (candidate.name !== '[Pending Pick]') continue;
            const wonGame = candidate.won_game_id
                ? await db.get('SELECT id FROM games WHERE id = ?', candidate.won_game_id)
                : null;
            if (!wonGame) {
                await db.run('DELETE FROM games WHERE id = ?', candidate.id);
                logInfo('   -> Cleaned up an orphaned picker placeholder.');
                RotationAuditService.log({
                    gameRoomId: tournamentRow.game_room_id,
                    tournamentId,
                    tournamentName: tournamentRow.name,
                    eventType: 'placeholder_deleted',
                    actor: 'system:cron',
                    gameId: candidate.id,
                    gameName: '[Pending Pick]',
                    details: {
                        reason: 'orphan_sweep',
                        picker: candidate.picker_discord_id ?? null,
                        wonGameId: candidate.won_game_id ?? null,
                    },
                }).catch(() => {});
            }
        }

        // Pick-award gate (v2.56.0): per-tournament only — this resolves to
        // `tournaments.winner_picks` for THIS tournament.
        const pickAwardEnabled = await PickAwardGate.isEnabled(tournamentRow.game_room_id, tournamentId);
        const winnerPicks = pickAwardEnabled && tournamentRow.winner_picks !== 0;
        const autoPick = tournamentRow.auto_pick !== 0;

        // Guard: if the tournament already has max active games, skip slot fill
        // entirely. Prevents duplicate picker slots / auto-picks when
        // maintenance re-runs after a winner has already picked.
        const maxSlots = tournamentRow.max_active_games ?? 1;
        const currentActiveGames = await this.getActiveGames(tournamentId);
        const pendingPickSlotsGuard = await this.countPendingPickSlots(tournamentId);
        if (currentActiveGames.length + pendingPickSlotsGuard >= maxSlots) {
            logInfo(`   -> Tournament already at max active games (${currentActiveGames.length} active + ${pendingPickSlotsGuard} pending pick(s) / ${maxSlots}). Skipping slot fill.`);
            return;
        }

        // Guard: this slot already produced a picker placeholder.
        //
        // Keyed on won_game_id ALONE (not the picker) because the picker for a
        // given slot can be someone other than the winner — a nominee, or a
        // runner-up via forfeit. This MUST stay ahead of the cascade: resolving
        // fires the winner's one-shot `nominate`, so a re-run past this point
        // would burn a second one.
        const existingPickerSlot = await db.get(
            `SELECT id FROM games WHERE tournament_id = ? AND status = 'QUEUED' AND name = '[Pending Pick]' AND won_game_id = ?`,
            tournamentId, activeGame.id
        );
        if (existingPickerSlot) {
            logInfo(`   -> Game ${activeGame.name} already has a pending pick slot. Skipping duplicate.`);
            return;
        }

        // Resolve the winner's user-chosen display name once for all copy below.
        const winnerDisplayNameForCopy = winnerId
            ? await (await import('../services/UserProfileService.js')).UserProfileService.getDisplayName(winnerId).catch(() => null)
            : null;
        const winnerLabel = winnerDisplayNameForCopy || winnerIscoredName || 'Unknown';

        // Pick-award gate off — emit plain "Congrats" (no pick flow, no DM).
        // Next-game selection still honors auto_pick and manual admin paths.
        // "great game!" is the idiom (well played), not the noun the terminology
        // helper swaps - "great Table!" read as nonsense in pinball rooms (2026-10-18).
        if (!pickAwardEnabled && winnerId && channelId) {
            const color = getTournamentColor(tournamentRow.type);
            const winnerMention = await resolveUserMention(winnerId, winnerLabel, tournamentRow.game_room_id);
            const embed = new EmbedBuilder()
                .setTitle('Congrats!')
                .setDescription(`${winnerMention.text} — great game! Thanks for playing.`)
                .setColor(color)
                .setFooter({ text: tournamentRow.name })
                .setTimestamp();
            await sendChannelEmbed(channelId, embed, { pingUserIds: winnerMention.pingIds });
        }

        // --- Run the cascade ---
        let queuedRow: any = null;
        // Whose queue the cascade actually drew from. Needed for the
        // announcement copy: it is NOT always the winner (2026-08-20).
        let queueOwnerId: string | null = null;
        let pickerResolution: {
            pickerId: string;
            pickerType: 'WINNER' | 'RUNNER_UP';
            pickerLabel: string;
            announceExtra: string | null;
            onboardingNominee: string | null;
        } | null = null;
        let cascadeWantsAutoPick = false;
        let announceExtraForQueue: string | null = null;
        // Which cascade branch the activation below came from, for the
        // rotation log. Set alongside `queueOwnerId` so the two can never
        // disagree about whose queue fired.
        let queueSource: RotationSource = 'unknown';

        if (winnerPicks) {
            const places = await resolveLeaderboardPlaces(db, activeGame.id, MAX_PLACES);
            const dynastyBlockedWinner = await this.isDynastyBlocked(db, tournamentRow, activeGame, places[0]?.playerId ?? null);
            const { outcome, narrative, dispositionsApplied } = await resolvePick({
                tournamentId,
                places,
                nextQueuedFor: (playerId) => this.nextEligibleQueuedFor(tournamentId, playerId),
                labelFor: (playerId) => this.labelForPlayer(playerId),
                isRoomMember: async (playerId) => {
                    if (!tournamentRow.game_room_id) return true;
                    const row = await db.get(
                        'SELECT 1 AS ok FROM room_members WHERE room_id = ? AND user_id = ?',
                        tournamentRow.game_room_id, playerId,
                    );
                    return !!row;
                },
                dynastyBlockedWinner,
            });
            const reason = narrative.length ? narrative.join(' ') : null;

            // One row per disposition that actually fired — the "forfeit /
            // nominate / auto → who it moved to" half of the incident question.
            for (const applied of dispositionsApplied) {
                RotationAuditService.log({
                    gameRoomId: tournamentRow.game_room_id,
                    tournamentId,
                    tournamentName: tournamentRow.name,
                    eventType: 'disposition_applied',
                    actor: `player:${applied.playerId}`,
                    gameId: activeGame.id,
                    gameName: activeGame.name,
                    details: {
                        disposition: applied.disposition,
                        movedTo: applied.nomineeId ?? null,
                        placeIndex: applied.placeIndex,
                    },
                }).catch(() => {});
            }

            if (outcome.kind === 'activate') {
                queuedRow = outcome.game;
                queueOwnerId = outcome.playerId;
                queueSource = queueSourceForPlace(outcome.placeIndex);
                announceExtraForQueue = reason;
                logInfo(`   -> Cascade: activating ${outcome.playerId}'s queued game "${outcome.game.name}".`);
            } else if (outcome.kind === 'window') {
                pickerResolution = {
                    pickerId: outcome.playerId,
                    pickerType: outcome.pickerType,
                    pickerLabel: await this.labelForPlayer(outcome.playerId),
                    announceExtra: reason,
                    onboardingNominee: outcome.onboardingNominee,
                };
                logInfo(`   -> Cascade: pick window for ${outcome.playerId} (${outcome.pickerType}).`);
            } else {
                cascadeWantsAutoPick = true;
                announceExtraForQueue = reason;
                logInfo('   -> Cascade: exhausted or rolled the dice — auto-pick.');
            }
        }

        if (queuedRow) {
            let newIscoredId: string | null = null;

            // Handle iScored for the queued game
            if (client) {
                if (!queuedRow.iscored_id) {
                    try {
                        const styleId = queuedRow.style_id || undefined;
                        newIscoredId = await createIScoredGame(client, {
                            roomId: tournamentRow.game_room_id, name: queuedRow.name, styleId,
                            tag: tournamentRow.type, gameId: queuedRow.id,
                        });
                        await client.setGameTags(newIscoredId, tournamentRow.type);
                        await client.setGameStatus(newIscoredId, { locked: false, hidden: false });
                        logInfo(`   -> Created on iScored: ${queuedRow.name} (ID: ${newIscoredId})`);
                    } catch (err) {
                        logError('   -> Failed to create queued game on iScored (continuing):', err);
                    }
                } else {
                    try {
                        await client.setGameStatus(queuedRow.iscored_id, { locked: false, hidden: false });
                        logInfo(`   -> Unlocked on iScored: ${queuedRow.name}`);
                    } catch (err) {
                        logError('   -> Failed to unlock queued game on iScored (continuing):', err);
                    }
                }
            }

            const finalIscoredId = newIscoredId ?? queuedRow.iscored_id ?? null;
            // The queue columns are cleared on promotion
            // (`QUEUE_LEAVE_SET_SQL`). A row that keeps its position
            // after going ACTIVE reads as still-queued to anything ordering by
            // `queue_order` (prod carried exactly such a row out of the
            // 2026-08-20 incident).
            await db.run(
                `UPDATE games SET status = ?, start_date = ?, iscored_id = COALESCE(?, iscored_id), ${QUEUE_LEAVE_SET_SQL} WHERE id = ?`,
                'ACTIVE', new Date().toISOString(), finalIscoredId, queuedRow.id
            );
            await rememberCatalogueEntry(queuedRow.id);
            logInfo(`   -> Activated in DB: ${queuedRow.name}`);
            RotationAuditService.log({
                gameRoomId: tournamentRow.game_room_id,
                tournamentId,
                tournamentName: tournamentRow.name,
                eventType: 'game_activated',
                actor: 'system:cron',
                source: queueSource,
                queueOwner: queuedRow.picker_discord_id ?? queueOwnerId,
                gameId: queuedRow.id,
                gameName: queuedRow.name,
                details: {
                    replacedGame: activeGame.name,
                    winnerId,
                    iscoredId: finalIscoredId,
                    reason: announceExtraForQueue,
                    ...usedExceptionDetail(queuedRow),
                },
            }).catch(() => {});
            await this.afterQueueConsumed(tournamentId, queuedRow.picker_discord_id ?? queueOwnerId);

            // Log game rotation event
            if (tournamentRow.game_room_id) {
                RoomEventService.log(tournamentRow.game_room_id, 'game_rotation', {
                    tournamentName: tournamentRow.name,
                    oldGame: activeGame.name,
                    newGame: queuedRow.name,
                }).catch(() => {});

                // Lobby feed: new active game
                trackBackground(import('../services/LobbyFeedService.js').then(({ LobbyFeedService }) => {
                    return LobbyFeedService.emit({
                        gameRoomId: tournamentRow.game_room_id,
                        type: 'tournament_active',
                        icon: undefined,
                        title: `Now active in ${tournamentRow.name}: ${queuedRow.name}`,
                        gameName: queuedRow.name,
                        tournamentId: tournamentRow.id,
                    }).catch(() => {});
                }).catch(() => {}));
            }

            // Queued game was activated — no picker slot needed (queue already had a game).
            // The winner can still use /pick-game to add more games to queue at any time.

            // Announce new active game
            if (channelId) {
                const color = getTournamentColor(tournamentRow.type);
                const embed = new EmbedBuilder()
                    .setTitle(`Now Active: ${queuedRow.name}`)
                    .setColor(color)
                    .setTimestamp();

                // The winner is congratulated even when the pick went elsewhere
                // (owner spec: a forfeit still earns the congratulations). The
                // cascade's narrative explains the hand-off, so the copy never
                // implies the activated game was the winner's own pick when it
                // wasn't.
                // Whose queue actually fired. When the cascade walked past the
                // top scorer - unlinked, forfeited, dynasty-blocked - "from the
                // queue" reads as the WINNER's queue and is simply false. The
                // 2026-08-20 rotation announced StopNudgingMe's win over a game
                // BrickShotBobes had queued. Name the owner whenever it differs.
                const queueOwnerLabel = queueOwnerId && queueOwnerId !== winnerId
                    ? await this.labelForPlayer(queueOwnerId)
                    : null;
                const activatedClause = queueOwnerLabel
                    ? `**${queuedRow.name}** is now active from ${escapeMd(queueOwnerLabel)}'s queue.`
                    : `**${queuedRow.name}** is now active from the queue.`;

                let pingUserIds: string[] = [];
                if (winnerId) {
                    const winnerMention = await resolveUserMention(winnerId, winnerLabel, tournamentRow.game_room_id);
                    pingUserIds = winnerMention.pingIds;
                    embed.setDescription(announceExtraForQueue
                        ? `${winnerMention.text} — congrats on the win! ${announceExtraForQueue} ${activatedClause}`
                        : `${winnerMention.text} — congrats on the win! ${activatedClause}`);
                } else if (winnerIscoredName) {
                    embed.setDescription(announceExtraForQueue
                        ? `**${escapeMd(winnerIscoredName)}** wins! ${announceExtraForQueue} ${activatedClause}`
                        : `**${escapeMd(winnerIscoredName)}** wins! ${activatedClause}`);
                } else {
                    embed.setDescription(activatedClause);
                }
                // A51.5: the table the queued pick chose.
                const playLine = await PlayTableService.discordLineForGame(queuedRow.id);
                if (playLine) embed.setDescription(`${embed.data.description ?? ''}\n\n${playLine}`);
                embed.setFooter({ text: tournamentRow.name });
                const sent = await sendChannelEmbed(channelId, embed, { pingUserIds });
                await DiscordScorePostService.rememberActivationThread(sent, tournamentRow.id, queuedRow.name);
            }

            emitGameRotated({
                tournamentName: tournamentRow.name,
                oldGame: activeGame.name,
                newGame: queuedRow.name,
            });
        } else {
            // Nothing was activated from a queue. The cascade either resolved to
            // a pick window, resolved to auto-pick (roll-the-dice, or every
            // place declined), or the pick-award flow is off entirely.
            //
            // The gate flags, the max-slots / duplicate-placeholder guards, the
            // winner label and the plain "Congrats" embed all now live ABOVE the
            // cascade — they must run before a one-shot disposition can fire —
            // so this branch only dispatches on the already-resolved outcome.
            if (cascadeWantsAutoPick && autoPick) {
                // Contract §4.4: roll-the-dice is an explicit instruction, but a
                // tournament with auto_pick=0 cannot honor it; that case falls
                // through to the admin-wait branch below instead.
                logInfo(`   -> Cascade resolved to auto-pick. Selecting a ${term.game}.`);
                await this.autoPickAndActivate(db, tournamentRow, tournamentId, activeGame, client, term, channelId, picksChannelId);
            } else if (!winnerPicks && autoPick) {
                // Skip pick windows — immediately auto-select and activate
                logInfo(`   -> No ${term.game} queued. winner_picks=off, auto_pick=on — auto-selecting immediately.`);
                await this.autoPickAndActivate(db, tournamentRow, tournamentId, activeGame, client, term, channelId, picksChannelId);
            } else if (winnerPicks && pickerResolution) {
                const { pickerId, pickerType, pickerLabel, announceExtra, onboardingNominee } = pickerResolution;
                // Current behavior: give the resolved picker a pick window —
                // either the winner (today's default), a nominee (full WINNER
                // window/reminders/timeout chain), or the runner-up
                // (forfeit / dynasty-block, immediate — no wait for a WINNER
                // window that was never granted).
                logInfo(`   -> No ${term.game} queued for this slot. Creating picker slot (${pickerType}) for timeout tracking.`);
                const winnerPickWindowMin = tournamentRow.winner_pick_window_min ?? DEFAULT_WINNER_PICK_WINDOW_MIN;
                const runnerUpPickWindowMin = tournamentRow.runnerup_pick_window_min ?? DEFAULT_RUNNERUP_PICK_WINDOW_MIN;
                const pickWindowMin = windowMinForPicker(pickerType, { winnerWindowMin: winnerPickWindowMin, runnerUpWindowMin: runnerUpPickWindowMin });
                const slotId = uuidv4();
                // Captured once and reused for the row, the ticker payload, the
                // lobby-feed countdown and (v2.70.0) the web-push body so all
                // four describe the same instant as the one TimeoutManager
                // enforces against.
                const pickerDesignatedAt = new Date().toISOString();
                const pickDeadline = computePickDeadline(pickerDesignatedAt, pickWindowMin);
                // A WINNER window expiring pivots to the runner-up; it does NOT
                // auto-pick. Resolved once here so the feed and the push tell
                // the player the same true thing. A RUNNER_UP row (forfeit /
                // dynasty) has no further pivot — its own expiry auto-picks.
                const pickFallback = pickWindowFallback(pickerType, activeGame.id);
                await db.run(
                    `INSERT INTO games (id, tournament_id, name, status, picker_discord_id, picker_type, picker_designated_at, reminder_count, won_game_id, game_room_id)
                     VALUES (?, ?, ?, 'QUEUED', ?, ?, ?, 0, ?, ?)`,
                    slotId, tournamentId, '[Pending Pick]', pickerId, pickerType, pickerDesignatedAt, activeGame.id, tournamentRow.game_room_id ?? null
                );
                logInfo(`   -> Created picker slot for ${pickerType === 'WINNER' ? 'winner/nominee' : 'runner-up'} (pick window active).`);

                // Two rows, not one: the placeholder is a slot RESERVATION
                // (the thing the 2026-08-27 over-activation blew past) and the
                // pick window is an obligation with a deadline. They are
                // deleted/expire independently, so the trail records them
                // independently.
                RotationAuditService.log({
                    gameRoomId: tournamentRow.game_room_id,
                    tournamentId,
                    tournamentName: tournamentRow.name,
                    eventType: 'placeholder_created',
                    actor: 'system:cron',
                    gameId: slotId,
                    gameName: '[Pending Pick]',
                    details: { picker: pickerId, pickerType, wonGameId: activeGame.id, wonGameName: activeGame.name },
                }).catch(() => {});
                RotationAuditService.log({
                    gameRoomId: tournamentRow.game_room_id,
                    tournamentId,
                    tournamentName: tournamentRow.name,
                    eventType: 'pick_window_granted',
                    actor: 'system:cron',
                    gameId: slotId,
                    gameName: activeGame.name,
                    details: {
                        picker: pickerId,
                        pickerLabel,
                        pickerType,
                        windowMin: pickWindowMin,
                        deadline: pickDeadline.toISOString(),
                        fallback: pickFallback,
                        reason: announceExtra,
                    },
                }).catch(() => {});

                // Onboarding hook (nominate only, nominee not yet a room
                // member) — fire-and-forget, never blocks slot creation.
                // trackBackground per the v2.24.1 doctrine: UNTRACKED
                // fire-and-forget chains are the known nested-transaction
                // test-flake family (they outlive the test's DB reset).
                if (onboardingNominee) {
                    trackBackground(
                        this.announceNomineeOnboarding(onboardingNominee, tournamentRow, picksChannelId, term)
                    ).catch(() => {});
                }

                // Public pick prompt on the lobby feed. This branch is
                // specifically the one where the picker must pick BY HAND —
                // when the queue already held an eligible game the rotation
                // path activates it and never reaches here, so no prompt is
                // emitted for an auto-filled slot.
                //
                // The row carries the deadline in metadata rather than baking
                // "N minutes" into the title: the feed is append-only, so a
                // static number would still be shouting the original countdown
                // days later. The FE counts down against the deadline and
                // renders a closed state past it.
                if (tournamentRow.game_room_id) {
                    trackBackground(import('../services/LobbyFeedService.js').then(({ LobbyFeedService }) => {
                        return LobbyFeedService.emit({
                            gameRoomId: tournamentRow.game_room_id,
                            type: 'pick_prompt',
                            title: `${pickerLabel}, pick the next ${term.game} for ${tournamentRow.name}`,
                            playerId: pickerId,
                            tournamentId,
                            metadata: {
                                deadline: pickDeadline.toISOString(),
                                windowMin: pickWindowMin,
                                pickerType,
                                fallback: pickFallback,
                                pickerName: pickerLabel,
                                tournamentName: tournamentRow.name,
                                reasonNote: announceExtra,
                            },
                        }).catch(() => {});
                    }).catch(() => {}));
                }

                if (picksChannelId) {
                    const color = getTournamentColor(tournamentRow.type);
                    const pickerMention = await resolveUserMention(pickerId, pickerLabel, tournamentRow.game_room_id);
                    // The tournament is named in the title and the body, not
                    // only the footer: several tournaments can announce into
                    // one channel, and "for this slot" told the picker nothing
                    // about WHICH one (2026-09-30).
                    const desc = announceExtra
                        ? `${announceExtra} ${pickerMention.text} has **${pickWindowMin} minutes** to use \`/pick-game\` to select the next ${term.game} for **${tournamentRow.name}**.`
                        : `${pickerMention.text} — you won **${activeGame.name}** in **${tournamentRow.name}**! Use \`/pick-game\` within **${pickWindowMin} minutes** to select the next ${term.game} for **${tournamentRow.name}**.`;
                    const embed = new EmbedBuilder()
                        .setTitle(`Pick Needed — ${tournamentRow.name}`)
                        .setDescription(desc)
                        .setColor(color)
                        .setFooter({ text: tournamentRow.name })
                        .setTimestamp();
                    await sendChannelEmbed(picksChannelId, embed, { pingUserIds: pickerMention.pingIds });
                }

                emitPickerAssigned({
                    tournamentName: tournamentRow.name,
                    pickerName: pickerLabel,
                    deadline: pickDeadline.toISOString(),
                });

                // Notify the picker it's their turn to pick. Per-slot DM — when a
                // user wins multiple slots in one maintenance run, they get one
                // turn-to-pick DM per won game so they know exactly which slot
                // each pick fulfills.
                //
                // v2.70.0 — the same call also drives web push (turnToPick has
                // been in WEB_PUSH_TYPES since D4, but nothing shaped a body
                // for it, so the tray got the DM's first line: a sentence about
                // the game just won, with the deadline stranded in line two).
                // `pushBody` now carries the deadline and the honest
                // consequence, derived from the same instant as the feed
                // countdown. Opt-in semantics are untouched — this rides
                // `notify`, so the per-type pref, the webPush channel flag, the
                // rate limit and the pick-award gate all still apply, and a
                // user who never opted in gets nothing.
                trackBackground(import('../services/NotificationService.js').then(({ NotificationService }) => {
                    return db.get('SELECT slug FROM game_rooms WHERE id = ?', tournamentRow.game_room_id).then((r: any) => {
                        const link = r?.slug ? NotificationService.buildLink(r.slug, '/picks') : '';
                        const message = announceExtra
                            ? `${announceExtra} It's your turn to pick the next ${term.game} for **${tournamentRow.name}**. You have **${pickWindowMin} minutes** to use \`/pick-game\` or pick from the web, or ${pickFallbackPhrase(pickFallback)}.${link ? `\n${link}` : ''}`
                            : `You won **${activeGame.name}** in **${tournamentRow.name}** — it's your turn to pick the next ${term.game} for that slot. You have **${pickWindowMin} minutes** to use \`/pick-game\` or pick from the web, or ${pickFallbackPhrase(pickFallback)}.${link ? `\n${link}` : ''}`;
                        return NotificationService.notify({
                            userId: pickerId,
                            type: 'turnToPick',
                            message,
                            pushBody: pickPromptPushBody(tournamentRow.name, pickDeadline, pickFallback),
                            roomId: tournamentRow.game_room_id,
                            tournamentId,
                            pushUrl: link || undefined,
                        }).catch(() => {});
                    }).catch(() => {});
                }).catch(() => {}));
            } else if (!winnerPicks && !autoPick) {
                // Manual only — no pick windows, no auto-select
                logInfo(`   -> No ${term.game} queued. winner_picks=off, auto_pick=off — waiting for admin.`);
                // A poll winner (Pick by poll, ADR 0026) or an admin-queued table sits in the
                // tournament queue unowned by the winner, so the cascade above
                // never fires it — the fill loop does, moments later. Saying
                // "No Table Queued" right before it activates is false.
                if (picksChannelId && !(await this.hasRealQueuedGame(db, tournamentId))) {
                    const color = getTournamentColor(tournamentRow.type);
                    const description = pickAwardEnabled
                        ? `Auto-pick is disabled. A moderator should use \`/pick-game\` to select the next ${term.game}.`
                        : `Auto-pick is disabled. A moderator will queue the next ${term.game}.`;
                    const embed = new EmbedBuilder()
                        .setTitle(`No ${term.game} Queued`)
                        .setDescription(description)
                        .setColor(color)
                        .setFooter({ text: tournamentRow.name })
                        .setTimestamp();
                    await sendChannelEmbed(picksChannelId, embed);
                }
            } else {
                // winnerPicks=true but no winner found, or winnerPicks=true with auto_pick
                if (autoPick) {
                    logInfo(`   -> No ${term.game} queued and no winner found. auto_pick=on — auto-selecting.`);
                    await this.autoPickAndActivate(db, tournamentRow, tournamentId, activeGame, client, term, channelId, picksChannelId);
                } else {
                    logInfo(`   -> No ${term.game} queued and no winner found. auto_pick=off — waiting for admin.`);
                    if (picksChannelId && !(await this.hasRealQueuedGame(db, tournamentId))) {
                        const color = getTournamentColor(tournamentRow.type);
                        const description = pickAwardEnabled
                            ? `A moderator should use \`/pick-game\` or \`/nominate-picker\`.`
                            : `A moderator will queue the next ${term.game}.`;
                        const embed = new EmbedBuilder()
                            .setTitle(`No ${term.game} Queued`)
                            .setDescription(description)
                            .setColor(color)
                            .setFooter({ text: tournamentRow.name })
                            .setTimestamp();
                        await sendChannelEmbed(picksChannelId, embed);
                    }
                }
            }
        }
    }

    /**
     * True when the tournament has a QUEUED table that can start now
     * (placeholders excluded — the fill loop skips them too). Guards the "No
     * <Table> Queued" embed. A pick waiting for its cooldown does not count:
     * nothing would start, and the post is what tells a moderator (A6).
     */
    private async hasRealQueuedGame(db: any, tournamentId: string): Promise<boolean> {
        const rows = await db.all(
            `SELECT * FROM games WHERE tournament_id = ? AND status = 'QUEUED' AND name != '[Pending Pick]'`,
            tournamentId,
        );
        for (const row of rows) {
            if (await this.isQueuedRowEligible(row, { quiet: true })) return true;
        }
        return false;
    }

    /**
     * `allow_dynasty = 0` AND this winner also took the immediately-previous
     * COMPLETED slot in this tournament.
     *
     * Blocks only their own use-my-queue path — a disposition the winner set is
     * honored regardless (contract §4.5). Extracted from the pre-2026-08-17
     * `resolveNextPicker`; that method's other responsibilities now live in
     * `pickResolution.resolvePick`, which both the rotation and the timeout
     * chain share.
     */
    private async isDynastyBlocked(
        db: any,
        tournamentRow: any,
        activeGame: Game,
        winnerId: string | null,
    ): Promise<boolean> {
        if (!winnerId || tournamentRow.allow_dynasty !== 0) return false;
        // ARCHIVED counts: it is the terminal state of a finished slot and keeps
        // its submissions. An `immediate` / `retain 0` cleanup archives the
        // previous slot in the SAME maintenance pass that completed it, so a
        // COMPLETED-only lookup found nothing the next night and the block never
        // fired for those tournaments (pre-v2.155.6 it silently worked for
        // native-only rooms purely because cleanup could not see their rows).
        const prevGame = await db.get(
            `SELECT id FROM games WHERE tournament_id = ? AND status IN ('COMPLETED', 'ARCHIVED')
               AND round_no IS NULL AND id != ?
             ORDER BY end_date DESC LIMIT 1`,
            tournamentRow.id, activeGame.id,
        );
        if (!prevGame) return false;
        const prevWinnerRow = await db.get(
            `SELECT iscored_username, discord_user_id, submitted_by_user_id FROM submissions
             WHERE game_id = ? AND orphaned_at IS NULL ORDER BY score DESC LIMIT 1`,
            prevGame.id,
        );
        const prevWinnerId = await resolveSubmissionPlayerId(db, prevWinnerRow);
        return !!prevWinnerId && prevWinnerId === winnerId;
    }

    /**
     * Bookkeeping every ENGINE consumption of a queued row owes its owner
     * (v2.126.0). Two things, both non-fatal:
     *
     *   1. `compactQueue` — the promoted row left a hole in the player's 1..N
     *      sequence; close it so the stored positions keep matching what the
     *      player sees.
     *   2. `QueueLowNudgeService.maybeNudge` — the queue just got shorter, and
     *      a player whose queue empties silently stops getting their picks.
     *
     * Deliberately NOT called from the player's own delete: someone clearing
     * their own queue does not need to be told it is now short. Never throws —
     * a maintenance run must not fail on a courtesy DM.
     */
    private async afterQueueConsumed(tournamentId: string, pickerId: string | null | undefined): Promise<void> {
        if (!pickerId) return;
        try {
            const { compactQueue } = await import('../services/PickQueueService.js');
            await compactQueue(tournamentId, pickerId);
        } catch (err) {
            logError('   -> Failed to compact the queue after promotion (continuing):', err);
        }
        try {
            const { QueueLowNudgeService } = await import('../services/QueueLowNudgeService.js');
            trackBackground(QueueLowNudgeService.maybeNudge(pickerId, tournamentId)).catch(() => {});
        } catch { /* never surfaces */ }
    }

    /**
     * Slot accounting (2026-08-27 incident): a `[Pending Pick]` placeholder is a
     * RESERVED slot — its picker's window is live, and the game that fulfils it
     * will occupy the slot. Every "how many slots are free?" computation must
     * count these rows alongside ACTIVE games, or the reserved slot gets given
     * away (the fill loop stole "Junk Yard"/"Fathom" from reserved slots the
     * moment their windows opened). `excludePickerId` exists for the pick
     * endpoints: the placeholder's own holder is entitled to the slot their
     * placeholder reserves, so their own row must not block them.
     */
    public async countPendingPickSlots(tournamentId: string, excludePickerId?: string): Promise<number> {
        const db = await getDatabase();
        const row = excludePickerId
            ? await db.get(
                `SELECT COUNT(*) AS n FROM games
                 WHERE tournament_id = ? AND status = 'QUEUED' AND name = '[Pending Pick]'
                   AND (picker_discord_id IS NULL OR picker_discord_id != ?)`,
                tournamentId, excludePickerId)
            : await db.get(
                `SELECT COUNT(*) AS n FROM games
                 WHERE tournament_id = ? AND status = 'QUEUED' AND name = '[Pending Pick]'`,
                tournamentId);
        return row?.n ?? 0;
    }

    /**
     * The first cooldown-eligible game in THIS player's queue for this
     * tournament, or null.
     *
     * Queues are per-player and ordered by the player's own `queue_order` (see
     * `queueGame`) — there is no tournament-wide queue to walk any more.
     *
     * Games that lost eligibility while they waited are put ON HOLD as we walk
     * past them (v2.126.0, owner spec): `queue_held_at` is stamped, the row
     * stays QUEUED, and `QUEUE_ORDER_SQL` sorts held rows ahead of the player's
     * unheld picks — so the moment the cooldown clears, that game is the next
     * thing this walker returns. Pre-v2.126.0 the row was DELETED here, which
     * silently cost the player a pick they had deliberately lined up.
     *
     * The scope is just the player being consulted, rather than sweeping every
     * player's queue on every rotation.
     */
    public async nextEligibleQueuedFor(tournamentId: string, playerId: string): Promise<any | null> {
        const db = await getDatabase();
        const rows = await db.all(
            `SELECT * FROM games
             WHERE tournament_id = ? AND status = 'QUEUED' AND name != '[Pending Pick]'
               AND picker_discord_id = ?
             ORDER BY ${QUEUE_ORDER_SQL}`,
            tournamentId, playerId,
        );
        for (const row of rows) {
            if (await this.isQueuedRowEligible(row)) return row;
            if (!row.queue_held_at) await this.holdQueuedRow(row);
        }
        return null;
    }

    /**
     * THE test every consumer of a queued row runs (A6): may this row start
     * now? Its cooldown is over, or an admin allowed it once. An exception
     * never starts a table beside its own live round: it waits for that to end.
     */
    public async isQueuedRowEligible(
        row: { tournament_id: string; name: string; global_game_id?: string | null; cooldown_override_granted_at?: string | null },
        opts?: { quiet?: boolean },
    ): Promise<boolean> {
        if (row.cooldown_override_granted_at) {
            const db = await getDatabase();
            const twin = await db.get(
                `SELECT 1 FROM games WHERE tournament_id = ? AND status = 'ACTIVE' AND LOWER(name) = LOWER(?)`,
                row.tournament_id, row.name,
            );
            return !twin;
        }
        return this.isGameEligible(row.tournament_id, row.name, undefined, { quiet: opts?.quiet, globalGameId: row.global_game_id ?? null });
    }

    /**
     * Put a queued row the rotation reached during its cooldown on hold, and
     * tell its player (`pickHeld`, opt-in). Guarded on `status = 'QUEUED'` and
     * on no earlier hold, so a stale view can never stamp a row that has since
     * gone ACTIVE, and the player hears about one hold once.
     */
    private async holdQueuedRow(row: any): Promise<void> {
        const db = await getDatabase();
        const res = await db.run(
            `UPDATE games SET queue_held_at = ? WHERE id = ? AND status = 'QUEUED' AND queue_held_at IS NULL`,
            new Date().toISOString(), row.id,
        );
        if (res.changes !== 1) return;
        logInfo(`   -> Holding queued game "${row.name}" (cooldown) — it keeps its place and goes first once eligible.`);
        void trackBackground(import('../services/CooldownOverrideService.js')
            .then(({ CooldownOverrideService }) => CooldownOverrideService.notifyHeld(row.id))
            .catch(err => logError('Could not tell the player about a held pick (continuing):', err)));
    }

    /**
     * A6: start a pick an admin allowed once, when its player holds an open
     * pick and a slot is free. This is the web pick's own path (the placeholder
     * goes, the game goes live, its iScored board follows, the channel hears),
     * on the player's queued row instead of a new one.
     *
     * `'waiting'` = it stays queued and plays at the player's next turn.
     * Waits for a running rotation first, so it never fills the same slot.
     */
    public async startGrantedPick(gameId: string, actor: string, source: RotationSource): Promise<'started' | 'waiting'> {
        const db = await getDatabase();
        const peek = await db.get('SELECT tournament_id FROM games WHERE id = ?', gameId);
        if (!peek?.tournament_id) return 'waiting';
        await this.maintenanceLocks.get(peek.tournament_id)?.catch(() => {});

        const row = await db.get(
            `SELECT * FROM games WHERE id = ? AND status = 'QUEUED' AND cooldown_override_granted_at IS NOT NULL`, gameId);
        if (!row?.picker_discord_id || !(await this.isQueuedRowEligible(row, { quiet: true }))) return 'waiting';
        const tournament = await db.get('SELECT * FROM tournaments WHERE id = ? AND is_active = 1', row.tournament_id);
        if (!tournament) return 'waiting';

        const slot = await db.get(
            `SELECT * FROM games WHERE tournament_id = ? AND status = 'QUEUED' AND name = '[Pending Pick]' AND picker_discord_id = ?
              ORDER BY picker_designated_at ASC, rowid ASC LIMIT 1`,
            row.tournament_id, row.picker_discord_id,
        );
        if (!slot) return 'waiting';
        const live = (await this.getActiveGames(row.tournament_id)).length
            + await this.countPendingPickSlots(row.tournament_id, row.picker_discord_id);
        if (live >= (tournament.max_active_games ?? 1)) return 'waiting';

        // Claim the open pick first: of this and a pick made in the same
        // moment, only one finds it there.
        const claimed = await db.run(`DELETE FROM games WHERE id = ? AND status = 'QUEUED' AND name = '[Pending Pick]'`, slot.id);
        if (claimed.changes !== 1) return 'waiting';
        const started = await db.run(
            `UPDATE games SET status = 'ACTIVE', start_date = ?, ${QUEUE_LEAVE_SET_SQL} WHERE id = ? AND status = 'QUEUED'`,
            new Date().toISOString(), row.id,
        );
        if (started.changes !== 1) {
            // The pick was removed in between: the player keeps their turn.
            await db.run(
                `INSERT INTO games (id, tournament_id, name, status, picker_discord_id, picker_type, picker_designated_at, reminder_count, won_game_id, game_room_id)
                 VALUES (?, ?, '[Pending Pick]', 'QUEUED', ?, ?, ?, ?, ?, ?)`,
                slot.id, slot.tournament_id, slot.picker_discord_id, slot.picker_type, slot.picker_designated_at,
                slot.reminder_count ?? 0, slot.won_game_id, slot.game_room_id,
            );
            return 'waiting';
        }
        logInfo(`   -> Started "${row.name}" on a one-time cooldown exception (open pick).`);
        await rememberCatalogueEntry(row.id);
        await applyLibraryDefaults(db, tournament.game_room_id, row.id, row.name);

        const logBase = { gameRoomId: tournament.game_room_id, tournamentId: tournament.id, tournamentName: tournament.name, actor };
        await RotationAuditService.log({
            ...logBase, eventType: 'placeholder_deleted', gameId: slot.id, gameName: '[Pending Pick]',
            details: { reason: 'repurposed', picker: row.picker_discord_id, pickedGame: row.name },
        });
        await RotationAuditService.log({
            ...logBase, eventType: 'game_activated', source, queueOwner: row.picker_discord_id, gameId: row.id, gameName: row.name,
            details: { iscoredId: row.iscored_id ?? null, ...usedExceptionDetail(row) },
        });
        await this.afterQueueConsumed(tournament.id, row.picker_discord_id);

        const { getIScoredCredsForRoom } = await import('../utils/iscoredCreds.js');
        const creds = tournament.game_room_id ? await getIScoredCredsForRoom(tournament.game_room_id) : null;
        if (creds && !row.iscored_id) {
            const { createIScoredBoardAfterActivation } = await import('./iscoredBoardAfterActivation.js');
            void createIScoredBoardAfterActivation({
                roomId: tournament.game_room_id, tournamentId: tournament.id, tournamentType: tournament.type,
                gameId: row.id, gameName: row.name, styleId: row.style_id ?? undefined, creds,
            });
        }
        void trackBackground(this.announceGameActivated({
            tournamentId: tournament.id, gameName: row.name, pickerId: row.picker_discord_id,
            wonGameId: slot.won_game_id ?? null, gameId: row.id,
        }).catch(err => logWarn('Failed to announce an allowed pick:', err)));
        return 'started';
    }

    /**
     * Announcement label for a player id: their chosen display name, else any
     * iScored alias linked to them, else "A player" (D29: never the raw id; the
     * @mention, where one is allowed, comes from `resolveUserMention`).
     */
    public async labelForPlayer(playerId: string): Promise<string> {
        const db = await getDatabase();

        // display_name -> username -> iScored alias -> raw id.
        //
        // The `username` rung was missing until 2026-08-18 and a rotation embed
        // shipped a raw snowflake to the channel: "1393376372025458799 handed
        // their pick to mekelburgj". `user_profiles.username` is the provider
        // name stored on every login (v2.40.0), so it is populated for everyone
        // — the two rungs around it are not. A player only has a display_name
        // if they chose one, and only an alias if they ran /map-user or were
        // merged; two of four active players on rtx_pinball had neither.
        //
        // Same chain as `api/auth.ts`'s token mint (display_name || username ||
        // id), with the alias kept as a last resort before the id.
        const profile = await db.get(
            'SELECT display_name, username FROM user_profiles WHERE discord_user_id = ?',
            playerId,
        ).catch(() => null);
        if (profile?.display_name) return profile.display_name;
        if (profile?.username) return profile.username;

        const alias = await db.get(
            'SELECT iscored_username FROM user_mappings WHERE discord_user_id = ? ORDER BY created_at ASC LIMIT 1',
            playerId,
        ).catch(() => null);
        return presentableName(alias?.iscored_username, isDeletedUserId(playerId) ? DELETED_PLAYER_LABEL : null);
    }

    /**
     * Onboarding hook for a nominee who isn't a room member yet (ROADMAP —
     * "deliberate onboarding hook"). Posts to the tournament channel with an
     * @mention + a direct link to the room's Picks page, and DMs the nominee
     * too when reachable. Never throws — fire-and-forget from the caller.
     *
     * Public (was private pre-v2.10x /pick-game consolidation): the live
     * pass-pick path in `pickgame.ts` reuses this exact pathway for a
     * non-room-member target, same as the disposition-driven nominate branch
     * above — one onboarding hook, not a fork.
     */
    public async announceNomineeOnboarding(
        nomineeId: string,
        tournamentRow: any,
        channelId: string | null,
        term: ReturnType<typeof getTerminology>,
    ): Promise<void> {
        try {
            const db = await getDatabase();
            const room = tournamentRow.game_room_id
                ? await db.get('SELECT slug, name FROM game_rooms WHERE id = ?', tournamentRow.game_room_id)
                : null;
            const roomName = room?.name || 'the room';
            const link = room?.slug
                ? `https://arcaid.app/${room.slug}/picks?t=${tournamentUrlSlug(tournamentRow.name)}`
                : null;
            // The room's mentions switch and the non-Discord case, like every other post (D29).
            const mention = (await resolveUserMention(nomineeId, await this.labelForPlayer(nomineeId), tournamentRow.game_room_id)).text;
            const tournamentName = tournamentRow.name ?? 'the tournament';
            const copy = `${mention} — you have next pick for **${tournamentName}** in **${roomName}**!${link ? ` ${link}` : ''} Log in with your Discord to pick the next ${term.game} for **${tournamentName}**.`;

            if (channelId) {
                await sendChannelMessage(channelId, copy);
            }

            const { NotificationService } = await import('../services/NotificationService.js');
            await NotificationService.notify({
                userId: nomineeId,
                type: 'turnToPick',
                message: copy,
                pushBody: `You have next pick for ${tournamentName} in ${roomName}.`,
                roomId: tournamentRow.game_room_id,
                tournamentId: tournamentRow.id,
                pushUrl: link || undefined,
            }).catch(() => {});
        } catch (err) {
            logError('announceNomineeOnboarding failed (continuing):', err);
        }
    }

    /**
     * Auto-select an eligible game and immediately activate it.
     * Used when winner_picks is disabled or as a fallback when no winner exists.
     * v2.219.0 (ADR 0036): the eligible set is ranked by `rankAutoPick` —
     * ranked choice over the room's queues, then a weighted roam.
     */
    private async autoPickAndActivate(
        db: any,
        tournamentRow: any,
        tournamentId: string,
        completedGame: Game,
        client: IScoredClient | null,
        term: ReturnType<typeof getTerminology>,
        channelId: string | null,
        /** The `picks`-kind channel (E8) for "No Eligible"; defaults to `channelId`. */
        picksChannelId: string | null = channelId,
    ): Promise<void> {
        // Guard: if tournament already has max active games, skip auto-pick
        const maxSlots = tournamentRow.max_active_games ?? 1;
        const currentActiveGames = await this.getActiveGames(tournamentId);
        if (currentActiveGames.length >= maxSlots) {
            logInfo(`   -> Auto-pick skipped: tournament already at max active games (${currentActiveGames.length}/${maxSlots}).`);
            return;
        }

        // Parse platform rules
        const platformRules = parseTournamentRules(tournamentRow, tournamentId);

        const eligibilityDays = tournamentRow.eligibility_days ?? 120;

        // Get the catalogue (one row per name — variants collapsed for autopick).
        // `MIN(features)` alongside `MIN(platforms)`: the device axis reads
        // availability out of `features` post-fold (ADR 0016 catalogue phase
        // §4). Both are MIN over a name-group for the same pre-existing reason
        // — variants are collapsed for autopick and one row stands for the name.
        const libraryGames = await db.all(`
            SELECT name, MIN(type) AS mode, MIN(platforms) AS platforms, MIN(features) AS features
            FROM global_games WHERE status = 'approved'
            GROUP BY LOWER(name)
        `);

        // Pre-load this room's tag map (single query) so the platform-rule
        // filter can union room tags into each game's effective platforms
        // without N+1 lookups.
        let tagMap: Map<string, string[]> = new Map();
        if (tournamentRow.game_room_id) {
            const { RoomGameTagsService } = await import('../services/RoomGameTagsService.js');
            tagMap = await RoomGameTagsService.getTagMapByGameNameForRoom(tournamentRow.game_room_id);
        }

        // Filter by mode + platform rules. v2.6.x: `excluded` is a submission-
        // level filter only (see `passesplatformRules` JSDoc); game-level gate
        // checks `required` exclusively, against catalogue ∪ room tags.
        // v2.60.0 (ADR 0016 P2): both axes' `required` via `passesplatformRules`
        // — the same helper every other eligibility gate uses, so autopick can
        // no longer disagree with the pick/activate paths about what qualifies.
        const gameLevelRules = hasGameLevelPlatformRules(platformRules);
        const eligible = libraryGames.filter((g: any) => {
            // `catalogueTypeMatchesTournamentMode` bridges tournamentRow.mode
            // ('videogame') against global_games.type ('video_game' |
            // 'arcade') — see src/utils/tournamentMode.ts.
            if (!catalogueTypeMatchesTournamentMode(g.mode, tournamentRow.mode)) return false;
            if (!gameLevelRules) return true;
            const cataloguePlatforms = parsePlatformsList(g.platforms || '[]');
            const tags = tagMap.get(g.name.toLowerCase()) || [];
            return passesplatformRules(
                [...cataloguePlatforms, ...tags], platformRules, parsePlatformsList(g.features || '[]'),
            );
        });

        // Filter by cooldown
        const lookbackDate = new Date();
        lookbackDate.setDate(lookbackDate.getDate() - eligibilityDays);
        const recentlyPlayed = await db.all(
            `SELECT DISTINCT name FROM games
             WHERE tournament_id = ? AND start_date >= ? AND status != 'QUEUED'`,
            tournamentId, lookbackDate.toISOString()
        );
        const recentlyPlayedSet = new Set(recentlyPlayed.map((r: any) => r.name.toLowerCase()));
        const finalEligible = eligible.filter((g: any) => !recentlyPlayedSet.has(g.name.toLowerCase()));

        // v2.219.0 (ADR 0036) — rank instead of a dart throw. Null only when
        // every eligible name is already ACTIVE here (Tier 0 empty).
        const ranked = finalEligible.length === 0 ? null : rankAutoPick(
            finalEligible,
            await AutoPickSignalService.load({
                tournamentId, gameRoomId: tournamentRow.game_room_id,
                names: finalEligible.map((g: any) => g.name),
            }),
        );

        if (!ranked) {
            logWarn(`No eligible ${term.games} found for auto-pick in ${tournamentRow.name}.`);
            if (picksChannelId) {
                const color = getTournamentColor(tournamentRow.type);
                const embed = new EmbedBuilder()
                    .setTitle(`No Eligible ${term.games}`)
                    .setDescription(`No eligible ${term.games} were found for auto-pick in **${tournamentRow.name}**. A moderator must use \`/pick-game\`.`)
                    .setColor(color)
                    .setFooter({ text: tournamentRow.name })
                    .setTimestamp();
                await sendChannelEmbed(picksChannelId, embed);
            }
            return;
        }

        const pick: any = ranked.pick;
        logInfo(`   -> Auto-picked: ${pick.name} for ${tournamentRow.name} (tier ${ranked.tier}${ranked.points ? `, ${ranked.points} pts` : ''})`);

        // Create on iScored if client available
        let iscoredId: string | null = null;
        if (client) {
            try {
                const styleId = pick.style_id || undefined;
                iscoredId = await createIScoredGame(client, {
                    roomId: tournamentRow.game_room_id, name: pick.name, styleId, tag: tournamentRow.type,
                });
                await client.setGameTags(iscoredId, tournamentRow.type);
                await client.setGameStatus(iscoredId, { locked: false, hidden: false });
                logInfo(`   -> Created on iScored: ${pick.name} (ID: ${iscoredId})`);
            } catch (err) {
                logError('   -> Failed to create auto-picked game on iScored (continuing):', err);
            }
        }

        // Create game record as ACTIVE immediately
        const gameId = uuidv4();
        // A51.2: a Tier 1 pick is the game its queue rows named, when they agree.
        const chosen = ranked.tier === 1
            ? await AutoPickSignalService.contributorsCatalogueGame(ranked.contributors)
            : undefined;
        // Propagate display_name from the catalogue row this game will be
        // linked to (C23.4: the one chain, never the first of a tied name).
        const { catalogueLinkFor } = await import('../services/CatalogueEntryResolver.js');
        const pickLink = chosen
            ? { id: chosen.globalGameId }
            : await catalogueLinkFor({ name: pick.name, tournamentId, roomId: tournamentRow.game_room_id ?? null }, db);
        const libRow = pickLink && pickLink !== 'tie'
            ? await db.get('SELECT display_name FROM global_games WHERE id = ?', pickLink.id) as { display_name: string | null } | undefined
            : undefined;
        let catalogueStyleId: string | null = null;
        let logoStyleId: string | null = null;
        let bgStyleId: string | null = null;
        if (tournamentRow.game_room_id) {
            const libStyle = await db.get(
                `SELECT catalogue_style_id, logo_style_id, bg_style_id FROM game_room_game_library
                  WHERE game_room_id = ? AND LOWER(game_name) = LOWER(?) ORDER BY game_name = ? DESC LIMIT 1`,
                tournamentRow.game_room_id, pick.name, pick.name
            );
            if (libStyle) {
                catalogueStyleId = libStyle.catalogue_style_id;
                logoStyleId = libStyle.logo_style_id;
                bgStyleId = libStyle.bg_style_id;
            }
        }

        await db.run(
            `INSERT INTO games (id, tournament_id, name, status, start_date, iscored_id, style_id, display_name, catalogue_style_id, logo_style_id, bg_style_id, game_room_id, picked_vps_table_id)
             VALUES (?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            gameId, tournamentId, pick.name, new Date().toISOString(),
            iscoredId, pick.style_id || null,
            libRow?.display_name || null,
            catalogueStyleId, logoStyleId, bgStyleId, tournamentRow.game_room_id ?? null,
            chosen?.vpsTableId ?? null
        );
        await rememberCatalogueEntry(gameId, chosen);
        logInfo(`   -> Activated in DB: ${pick.name}`);

        // Tier 1: the queues that chose it spend their rows on it (the new
        // ACTIVE row above is a fresh id, never one of them).
        let queueCredit: string | null = null;
        if (ranked.tier === 1) {
            const affected = await AutoPickSignalService.consumeContributors(ranked.contributors, gameId);
            for (const pickerId of affected) await this.afterQueueConsumed(tournamentId, pickerId);
            queueCredit = await AutoPickSignalService.queueCredit(ranked.contributors);
        }

        RotationAuditService.log({
            gameRoomId: tournamentRow.game_room_id,
            tournamentId,
            tournamentName: tournamentRow.name,
            eventType: 'game_activated',
            actor: 'system:cron',
            source: 'auto_pick',
            queueOwner: null,
            gameId,
            gameName: pick.name,
            details: {
                replacedGame: completedGame.name,
                candidatePool: finalEligible.length,
                iscoredId,
                autoPick: AutoPickSignalService.auditDetails(ranked),
            },
        }).catch(() => {});

        // Log game rotation event
        if (tournamentRow.game_room_id) {
            RoomEventService.log(tournamentRow.game_room_id, 'game_rotation', {
                tournamentName: tournamentRow.name,
                oldGame: completedGame.name,
                newGame: pick.name,
            }).catch(() => {});

            // Lobby feed: auto-picked game activated
            trackBackground(import('../services/LobbyFeedService.js').then(({ LobbyFeedService }) => {
                return LobbyFeedService.emit({
                    gameRoomId: tournamentRow.game_room_id,
                    type: 'tournament_active',
                    icon: '\u{1F3C6}',
                    title: `Now active in ${tournamentRow.name}: ${pick.name}`,
                    gameName: pick.name,
                    tournamentId: tournamentRow.id,
                }).catch(() => {});
            }).catch(() => {}));
        }

        // Announce
        if (channelId) {
            const color = getTournamentColor(tournamentRow.type);
            const embed = new EmbedBuilder()
                .setTitle(`Now Active: ${pick.name}`)
                .setDescription(await PlayTableService.withPlayLine(queueCredit
                    ? `**${pick.name}** has been auto-selected for **${tournamentRow.name}** from the queues of ${queueCredit}.`
                    : `**${pick.name}** has been auto-selected and activated for **${tournamentRow.name}**.`, gameId))
                .setColor(color)
                .setFooter({ text: tournamentRow.name })
                .setTimestamp();
            const sent = await sendChannelEmbed(channelId, embed);
            await DiscordScorePostService.rememberActivationThread(sent, tournamentRow.id, pick.name);
        }

        emitGameRotated({
            tournamentName: tournamentRow.name,
            oldGame: completedGame.name,
            newGame: pick.name,
        });
    }

    /**
     * Hides completed games on iScored based on the tournament's cleanup rule.
     * - immediate / retain(0): hide all completed games
     * - retain(N): keep the N most recent completed games visible, hide the rest
     * - never: hide all of them in Arcaid, delete none from iScored. The stored
     *   rule wins over a passed one, so no cron or command can get round it.
     */
    public async runCleanup(
        tournamentId: string,
        rule?: CleanupRule,
        sharedClient?: IScoredClient | null,
        sharedCreds?: IScoredCreds | null,
    ): Promise<void> {
        const db = await getDatabase();

        const tournamentRow = await db.get('SELECT game_room_id, name, cleanup_rule FROM tournaments WHERE id = ?', tournamentId);
        let stored: CleanupRule | undefined;
        try { stored = JSON.parse(tournamentRow?.cleanup_rule || '{}'); } catch {}
        if (stored?.mode === 'never') rule = stored;
        rule ??= stored;
        if (!rule?.mode) rule = { mode: 'retain', count: 0 };

        const retainCount = rule.mode === 'retain' ? rule.count : 0;

        // EVERY completed game, newest first. A game that was never created on
        // iScored carries a NULL iscored_id — the room had iScored switched off
        // when it activated, or the create failed. It MUST still be selected:
        // there is nothing to delete remotely, so it archives locally. Pre-v2.155.6
        // the filter `AND iscored_id IS NOT NULL` hid those rows from cleanup
        // entirely, so a native-only room accumulated COMPLETED games forever (RTX
        // Daily Grind, 2026-09-09: nine locked cards, one per night since iScored
        // was turned off) — and the "iScored disabled for room" branch below could
        // never reach the rows it was written for.
        //
        // `round_no IS NULL` keeps Live Event ROUNDS out: a round is a `games` row
        // by design (ADR 0017) and the event clock owns its lifecycle — finishing
        // sets the tournament inactive and the frozen result is what the page
        // reads. Events register no maintenance or cleanup cron, but Discord
        // `/run-cleanup` walks every active tournament with the default
        // `retain 0` rule; before this filter an iScored-off event's completed
        // rounds were unreachable only by the accident this fix removes.
        const completed = await db.all(`
            SELECT id, name, iscored_id FROM games
            WHERE tournament_id = ? AND status = 'COMPLETED' AND round_no IS NULL
            ORDER BY end_date DESC
        `, tournamentId);

        // Keep the first `retainCount` visible, hide the rest. Say so when there
        // is nothing to do — a silent return is what made the RTX incident
        // undiagnosable from the log ("Running scheduled cleanup" and no outcome).
        const toHide = completed.slice(retainCount);
        if (toHide.length === 0) {
            logInfo(`Cleanup for tournament ${tournamentId}: nothing to archive (${completed.length} completed, retaining ${retainCount}).`);
            return;
        }
        // Rows that exist on iScored must be deleted there FIRST and stay COMPLETED
        // when the delete does not confirm; rows that were never on iScored have
        // nothing to wait for.
        const remote = toHide.filter((g) => g.iscored_id != null);
        const neverOnIScored = toHide.filter((g) => g.iscored_id == null);

        // Resolve creds. When called from runMaintenanceWork the caller
        // already has both the registry-managed client and the creds — reuse
        // them. When called standalone (runScheduledCleanup or admin), look
        // up creds and acquire a session via the registry — but only when there
        // is something on iScored to delete; a native-only pass never logs in.
        let creds: IScoredCreds | null = sharedCreds ?? null;
        if (remote.length > 0 && !sharedClient && sharedCreds === undefined) {
            const { getIScoredCredsForRoom } = await import('../utils/iscoredCreds.js');
            creds = await getIScoredCredsForRoom(tournamentRow?.game_room_id);
        }

        // game.id values safe to ARCHIVE: never on iScored, or confirmed gone from it.
        const archivable = new Set<string>(neverOnIScored.map((g) => g.id));
        if (neverOnIScored.length > 0) {
            logInfo(`Cleanup for tournament ${tournamentId}: ${neverOnIScored.length} completed game(s) were never on iScored — archiving locally.`);
        }
        const deleteAll = async (client: IScoredClient): Promise<void> => {
            for (const game of remote) {
                try {
                    // The other game's own cleanup deletes the entry later (F15).
                    if (await iscoredEntryInUse(game.iscored_id, game.id)) {
                        logInfo(`   -> Kept on iScored: ${game.name} (${game.iscored_id}), another live or queued game uses it. Archiving locally.`);
                        archivable.add(game.id);
                        continue;
                    }
                    const deleted = await client.deleteGame(game.iscored_id, game.name);
                    if (deleted) {
                        logInfo(`   -> Deleted from iScored: ${game.name}`);
                        archivable.add(game.id);
                    } else {
                        logWarn(`   -> Cleanup: iScored delete did NOT confirm for ${game.name} (gameID ${game.iscored_id}); leaving COMPLETED to retry next cycle.`);
                    }
                } catch (err) {
                    logWarn(`   -> Failed to delete ${game.name} from iScored (leaving COMPLETED to retry):`, err);
                }
            }
        };

        // Per-room delete kill-switch (ISCORED_ALLOW_DELETE=false), or the
        // tournament's own `never` rule. When deletes are refused, cleanup behaves
        // EXACTLY like the iScored-disabled branch below: the completed games move
        // to the ARCHIVED terminal state locally and iScored is never touched.
        // Checked before any session is used so a maintenance-shared client is
        // left alone too. One WARN per run.
        const deletesAllowed = rule.mode !== 'never' && await iscoredDeletesAllowed(tournamentRow?.game_room_id);

        if (remote.length === 0) {
            // Nothing on iScored to delete — no session, no snapshot, no WARN.
        } else if (rule.mode === 'never') {
            logInfo(`Cleanup for tournament ${tournamentId}: its rule never deletes from iScored — archiving locally only (${remote.length} game(s) stay there).`);
            remote.forEach((g) => archivable.add(g.id));
        } else if (!deletesAllowed) {
            logWarn(`Cleanup for tournament ${tournamentId} (room ${tournamentRow?.game_room_id ?? 'n/a'}): iScored deletes disabled for this room — archiving locally only (${remote.length} game(s) stay on iScored).`);
            remote.forEach((g) => archivable.add(g.id));
        } else if (sharedClient) {
            logInfo(`Cleanup for tournament ${tournamentId}: deleting ${remote.length} completed game(s) from iScored (shared session)`);
            await deleteAll(sharedClient);
        } else if (creds) {
            logInfo(`Cleanup for tournament ${tournamentId}: deleting ${remote.length} completed game(s) from iScored`);
            const cleanupCreds = creds;
            try {
                await IScoredSessionRegistry.getInstance().withSession(cleanupCreds, async (client) => {
                    // Standalone cleanup (scheduled cron / admin) opens its own
                    // session — snapshot inside it before anything is deleted. When
                    // cleanup runs INLINE from maintenance the shared-client branch
                    // above is taken and the maintenance snapshot already covers it
                    // (the debounce would skip this one anyway).
                    const { IScoredSnapshotService } = await import('../services/IScoredSnapshotService.js');
                    await IScoredSnapshotService.captureBeforeMutation(
                        client, cleanupCreds, 'cleanup',
                        tournamentRow?.game_room_id ? [tournamentRow.game_room_id] : [],
                    );
                    await deleteAll(client);
                });
            } catch (err) {
                // A failed login must not hold the rows that were never on iScored
                // hostage: they archive below regardless, the id-bearing rows stay
                // COMPLETED and are retried next cycle, and the audit row still lands.
                logError(`Cleanup for tournament ${tournamentId}: iScored session failed — ${remote.length} game(s) with an iScored id stay COMPLETED to retry next cycle:`, err);
            }
        } else {
            // iScored disabled for the room — nothing to delete remotely, so all
            // completed games can move straight to the ARCHIVED terminal state.
            logInfo(`Cleanup for tournament ${tournamentId}: marking ${remote.length} completed game(s) as ARCHIVED (iScored disabled for room)`);
            remote.forEach((g) => archivable.add(g.id));
        }

        // ARCHIVE only the games we CONFIRMED gone from iScored (or that were
        // never there). A failed delete
        // stays COMPLETED so the next cleanup cycle retries it. Pre-fix this loop
        // archived unconditionally, which stranded the iScored entity forever —
        // cleanup only ever scans COMPLETED rows, so an ARCHIVED orphan is never
        // retried (the iScored-cleanup-orphan bug). ARCHIVED remains the terminal
        // state and the historical anchor for score_history attribution (Stats and
        // Ranking read status IN ('COMPLETED','ARCHIVED')).
        const roomId = tournamentRow?.game_room_id;
        const archivedNames: string[] = [];
        for (const game of toHide) {
            if (!archivable.has(game.id)) continue; // delete failed → keep COMPLETED, retry next cycle
            await db.run('UPDATE games SET status = ? WHERE id = ?', 'ARCHIVED', game.id);
            archivedNames.push(game.name);

            // Clean up score photos for THIS game only (A9). The scope is the
            // archived game, never (name, room): the same table can be ACTIVE in a
            // sibling tournament of the room and its photos are not ours to purge.
            //   score_history   - game_id = this game, or (no game_id, same
            //                     tournament, inside this run's window).
            //   community_scores - same tournament + run window, plus the second
            //                     row of a score purged here: a web submit writes
            //                     both tables with one photo, and this one never
            //                     carries the tournament. Any other row with no
            //                     tournament id is free play and is KEPT.
            // A row with neither id (older rows) is kept: a photo that might belong
            // elsewhere outlives a table. A file is unlinked only when no row of any
            // score table still points at it.
            if (roomId) {
                try {
                    const scoped = await db.all(`
                        SELECT 'score_history' AS tbl, sh.id AS id, sh.photo_url AS photo_url
                        FROM score_history sh JOIN games g ON g.id = ?
                        WHERE sh.game_room_id = ? AND LOWER(sh.game_name) = LOWER(g.name)
                          AND sh.photo_url LIKE '/api/score-photos/%'
                          AND (sh.game_id = g.id
                               OR (sh.game_id IS NULL AND g.tournament_id IS NOT NULL
                                   AND sh.submitted_during_tournament_id = g.tournament_id
                                   AND ${gameRunWindowSql('sh', 'g')}))
                        UNION ALL
                        SELECT 'community_scores' AS tbl, sh.id AS id, sh.photo_url AS photo_url
                        FROM community_scores sh JOIN games g ON g.id = ?
                        WHERE sh.game_room_id = ? AND LOWER(sh.game_name) = LOWER(g.name)
                          AND sh.photo_url LIKE '/api/score-photos/%'
                          AND g.tournament_id IS NOT NULL
                          AND sh.submitted_during_tournament_id = g.tournament_id
                          AND ${gameRunWindowSql('sh', 'g')}
                    `, game.id, roomId, game.id, roomId);

                    const historyUrls = [...new Set(scoped.filter((r) => r.tbl === 'score_history').map((r) => r.photo_url as string))];
                    for (let i = 0; i < historyUrls.length; i += 400) {
                        const chunk = historyUrls.slice(i, i + 400);
                        scoped.push(...await db.all(
                            `SELECT 'community_scores' AS tbl, id, photo_url FROM community_scores
                              WHERE game_room_id = ? AND submitted_during_tournament_id IS NULL
                                AND photo_url IN (${chunk.map(() => '?').join(',')})`, roomId, ...chunk));
                    }

                    // Null the in-scope rows by id (no broken image links).
                    for (const tbl of ['score_history', 'community_scores']) {
                        const ids = scoped.filter((r) => r.tbl === tbl).map((r) => r.id as number);
                        for (let i = 0; i < ids.length; i += 400) {
                            const chunk = ids.slice(i, i + 400);
                            await db.run(`UPDATE ${tbl} SET photo_url = NULL WHERE id IN (${chunk.map(() => '?').join(',')})`, ...chunk);
                        }
                    }

                    // Only a file nothing else points at goes. The same file is
                    // referenced verbatim by the `submissions` best-per-player row
                    // and by any Global Scoreboard fan-out (the file is never
                    // duplicated), so those references go with it; a file another
                    // row (a sibling tournament's score) still holds stays, with
                    // every reference to it.
                    const urls = [...new Set(scoped.map((r) => r.photo_url as string))];
                    const unlinkedUrls: string[] = [];
                    for (const url of urls) {
                        const held = await db.get(
                            `SELECT 1 AS x FROM score_history WHERE photo_url = ?
                             UNION ALL SELECT 1 FROM community_scores WHERE photo_url = ? LIMIT 1`, url, url);
                        if (held) continue;
                        const relativePath = url.replace('/api/score-photos/', '');
                        const filePath = path.join(process.cwd(), 'data', 'score-photos', relativePath);
                        try { fs.unlinkSync(filePath); } catch {}
                        unlinkedUrls.push(url);
                    }
                    for (let i = 0; i < unlinkedUrls.length; i += 400) {
                        const chunk = unlinkedUrls.slice(i, i + 400);
                        const marks = chunk.map(() => '?').join(',');
                        await db.run(`UPDATE submissions SET photo_url = NULL WHERE photo_url IN (${marks})`, ...chunk);
                        await db.run(`UPDATE global_scores SET photo_url = NULL WHERE photo_url IN (${marks})`, ...chunk);
                    }

                    if (unlinkedUrls.length > 0) {
                        logInfo(`   -> Cleaned up ${unlinkedUrls.length} score photo(s) for ${game.name}`);
                    }
                } catch (err) {
                    logWarn(`   -> Failed to clean up score photos for ${game.name}:`, err);
                }
            }
        }

        // One summary row per cleanup pass. `considered` vs `archived` is the
        // useful pair: a gap means iScored refused a delete and those rows are
        // deliberately still COMPLETED, waiting for the next cycle.
        RotationAuditService.log({
            gameRoomId: roomId,
            tournamentId,
            tournamentName: tournamentRow?.name ?? null,
            eventType: 'cleanup_action',
            actor: 'system:cron',
            details: {
                mode: rule.mode,
                retainCount,
                considered: toHide.length,
                neverOnIScored: neverOnIScored.length,
                archived: archivedNames.length,
                archivedGames: archivedNames,
                iscoredDeletesAllowed: deletesAllowed,
            },
        }).catch(() => {});
    }

    /**
     * Runs scheduled cleanup for all tournaments with 'scheduled' cleanup_rule.
     * Called by the Scheduler on each tournament's cleanup cron.
     */
    public async runScheduledCleanup(tournamentId: string): Promise<void> {
        const db = await getDatabase();
        const row = await db.get('SELECT name, cleanup_rule FROM tournaments WHERE id = ?', tournamentId);
        if (!row) return;

        logInfo(`Running scheduled cleanup for ${row.name}`);

        // For scheduled mode, hide ALL completed games (full weekly/periodic wipe)
        await this.runCleanup(tournamentId, { mode: 'immediate' });
    }

    /**
     * Reorders the iScored lineup based on tournament display_order.
     * Within each tournament group: ACTIVE games first, then COMPLETED (locked).
     * Groups are sorted by tournament display_order, games within by start_date.
     * Unmanaged games (no tournament) remain at the bottom.
     *
     * Per-room aware: when rooms point at different iScored accounts, each
     * account's lineup is reordered independently using that room's creds.
     *
     * If `gameRoomId` is provided, restricts the operation to that room only.
     */
    public async reorderIScoredLineup(
        gameRoomId?: string,
        sharedClient?: IScoredClient | null,
    ): Promise<void> {
        const db = await getDatabase();

        const query = `
            SELECT g.iscored_id, g.status, t.display_order, t.game_room_id
            FROM games g
            JOIN tournaments t ON g.tournament_id = t.id
            WHERE g.status IN ('ACTIVE', 'COMPLETED') AND g.iscored_id IS NOT NULL
              ${gameRoomId ? 'AND t.game_room_id = ?' : ''}
            ORDER BY
                t.display_order ASC,
                CASE g.status WHEN 'ACTIVE' THEN 0 ELSE 1 END ASC,
                g.start_date DESC
        `;
        const managedGames = gameRoomId
            ? await db.all(query, gameRoomId)
            : await db.all(query);

        if (managedGames.length === 0) return;

        // Group by room so each iScored account is reordered with its own creds.
        const byRoom = new Map<string | null, string[]>();
        for (const g of managedGames as Array<{ iscored_id: string; game_room_id: string | null }>) {
            const key = g.game_room_id;
            if (!byRoom.has(key)) byRoom.set(key, []);
            byRoom.get(key)!.push(g.iscored_id);
        }

        const { getIScoredCredsForRoom } = await import('../utils/iscoredCreds.js');
        for (const [roomId, orderedIds] of byRoom) {
            const creds = await getIScoredCredsForRoom(roomId);
            if (!creds) {
                logWarn(`Reorder: skipping ${orderedIds.length} games from room ${roomId ?? '(unassigned)'} — iScored disabled or misconfigured.`);
                continue;
            }
            logInfo(`Reordering iScored lineup for room ${roomId ?? '(unassigned)'}: ${orderedIds.length} games on account ${creds.gameroomName}`);

            // If the caller already holds a session for this room's account,
            // reuse it. Otherwise route through the registry so we don't open
            // a parallel session contending with concurrent maintenance.
            const sharedAccountMatches = sharedClient
                && roomId === gameRoomId; // shared client is scoped to caller's room
            if (sharedAccountMatches && sharedClient) {
                await sharedClient.repositionLineup(orderedIds);
            } else {
                await IScoredSessionRegistry.getInstance().withSession(creds, async (client) => {
                    await client.repositionLineup(orderedIds);
                });
            }
        }
    }
}
