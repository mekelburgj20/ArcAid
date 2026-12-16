import cron from 'node-cron';
import { getDatabase } from '../database/database.js';
import { playerKeySql } from '../utils/playerKeySql.js';
import { logInfo, logWarn, logError } from '../utils/logger.js';
import { Tournament, CadenceConfig, CleanupRule } from '../types/index.js';
import { TournamentEngine } from './TournamentEngine.js';
import { TimeoutManager } from './TimeoutManager.js';
import { VpsImportService } from '../services/VpsImportService.js';
import { getNextRunTime } from '../utils/cronUtils.js';
import { roomTimezonesFor, resolveTimezone } from '../utils/roomTimezone.js';
import { EventScheduler } from './EventScheduler.js';
import { SeasonScheduler } from './SeasonScheduler.js';
import { trackBackground } from '../utils/backgroundTasks.js';

export class Scheduler {
    private static instance: Scheduler;
    private tasks: Map<string, any> = new Map();

    private constructor() {}

    public static getInstance(): Scheduler {
        if (!Scheduler.instance) {
            Scheduler.instance = new Scheduler();
        }
        return Scheduler.instance;
    }

    /**
     * Starts the scheduler: loads all active tournament maintenance tasks
     * and starts the global timeout checker (every minute).
     */
    public async start(): Promise<void> {
        logInfo('Starting Scheduler...');
        const db = await getDatabase();
        // v2.4.14: LEFT JOIN game_rooms so per-tournament log lines carry the
        // room slug. Two rooms can independently have a "Daily Grind"; without
        // the slug the super-admin log reads "Scheduling maintenance for Daily
        // Grind" with no way to tell which room is being scheduled.
        const activeTournaments = await db.all(`
            SELECT t.*, r.slug AS room_slug
            FROM tournaments t
            LEFT JOIN game_rooms r ON r.id = t.game_room_id
            WHERE t.is_active = 1
        `);
        // Room default timezone - one batched lookup before the loop; a
        // tournament with no zone of its own runs on its room's ROOM_TIMEZONE.
        const roomTzById = await roomTimezonesFor(
            (activeTournaments as any[]).map(r => r.game_room_id).filter(Boolean),
        );

        for (const row of activeTournaments) {
            // Guard: a tournament whose game_room_id points to a deleted room
            // (non-NULL game_room_id but the LEFT JOIN found no room, so
            // room_slug is null) is an orphan from a pre-cascade room deletion.
            // Skip it — scheduling it would keep minting games on iScored for a
            // room that no longer exists. Legacy NULL-room tournaments are fine.
            if (row.game_room_id && !row.room_slug) {
                logWarn(`Scheduler: skipping orphaned tournament '${row.name}' (${row.id}) — game_room ${row.game_room_id} no longer exists. Run GameRoomService.purgeOrphanedTournaments() to clean it up.`);
                continue;
            }
            // W33: an EVENT never gets a maintenance or cleanup cron, whatever
            // its stored cadence says. Its rounds run on EventScheduler's clock;
            // a cron here let `runMaintenance` rotate TWR Tournament #1's round
            // out 13 h early and auto-pick a non-round game (2026-10-24).
            if (row.format === 'event') continue;
            const tournament: Tournament = {
                id: row.id,
                name: row.name,
                type: row.type,
                mode: row.mode || 'pinball',
                format: row.format === 'event' ? 'event' : 'rotation',
                cadence: JSON.parse(row.cadence || '{}'),
                discordChannelId: row.discord_channel_id,
                discordRoleId: row.discord_role_id,
                isActive: row.is_active === 1,
                winnerPicks: row.winner_picks !== 0,
                autoPick: row.auto_pick !== 0,
                eligibilityDays: row.eligibility_days ?? 120,
                winnerPickWindowMin: row.winner_pick_window_min ?? 60,
                runnerupPickWindowMin: row.runnerup_pick_window_min ?? 30,
            };

            const roomTz = row.game_room_id ? roomTzById.get(row.game_room_id) ?? null : null;
            this.scheduleTournament(tournament, row.room_slug ?? null, roomTz);

            // Schedule cleanup cron if configured
            let cleanupRule: CleanupRule | null = null;
            try { cleanupRule = JSON.parse(row.cleanup_rule || 'null'); } catch {}
            if (cleanupRule?.mode === 'scheduled') {
                this.scheduleCleanup(tournament.id, tournament.name, cleanupRule, row.room_slug ?? null, roomTz);
            }
        }

        // Run the timeout checker every minute to handle winner/runner-up pick windows
        this.startTimeoutChecker();

        // Live Event clock — check-in opens, rounds start/end, standings freeze
        this.startEventScheduler();

        // Season poll clock — post, mirror, close and resolve the poll queue
        this.startSeasonScheduler();
        this.startCooldownExceptionSweep();

        // Daily activity-log prune (3 AM, 90-day retention)
        this.startActivityLogPrune();

        // Daily prune of the rotation decision trail (3:15 AM, 180-day retention)
        this.startRotationLogPrune();

        // Daily cleanup of old lobby feed events (3:30 AM)
        this.startLobbyFeedCleanup();

        // Daily staleness-challenge feed event, per room (3:45 AM)
        this.startStalenessChallengeEmitter();

        // Expire stale submission drafts (every 5 minutes)
        this.startSubmissionDraftCleanup();

        // Weekly VPS catalogue sync (Wednesday 2 AM Pacific)
        this.startVpsCatalogueSync();

        // Tournament starting notifications (every 15 minutes)
        this.startTournamentStartingNotifier();

        // Rotation-readiness nudge sweep (every 15 minutes)
        this.startRotationReadinessNudge();

        // Opt-in engagement reminders: not played yet / halfway / 3 days left /
        // knocked off the podium / quiet for a few days (every 15 minutes)
        this.startEngagementReminderSweep();

        // Run recaps: post the By the numbers recap of a finished run (every minute)
        this.startRunRecapPostSweep();

        // S9: scheduled DB+assets backup (driven by global settings)
        await this.startBackupCron();

        // Nightly iScored room snapshots (4 AM)
        this.startIScoredSnapshotCron();

        // Nightly Discord profile refresh (4:20 AM)
        this.startProfileHydrationCron();

        // Nightly catalogue syncs (4:30 AM)
        this.startCatalogueSyncCron();
    }

    /**
     * Nightly catalogue syncs (v2.195.0, WORK.md C4).
     *
     * 04:30 in BOT_TIMEZONE — behind the 04:00 iScored snapshot and the 04:20
     * profile refresh so the nightly jobs never contend, and hours clear of
     * the 22:00 maintenance wave. Runs the live-source importers in sequence
     * (VPS → Wizard manifest → Steam → AtGames, + OPDB when keyed) through
     * `CatalogueSyncService.runScheduled`, which skips a source whose run is
     * still live and lets one failure leave the rest alone. Each importer
     * still writes its own `sync_logs` row (visible on Admin → Catalogue) and
     * its own Discord alert on error/partial. Off switch:
     * `CATALOGUE_AUTOSYNC_ENABLED='false'`; default ON.
     */
    private startCatalogueSyncCron(): void {
        const timezone = process.env.BOT_TIMEZONE || 'America/Chicago';
        const task = cron.schedule('30 4 * * *', async () => {
            try {
                const { CatalogueSyncService } = await import('../services/CatalogueSyncService.js');
                if (await CatalogueSyncService.isEnabled()) {
                    await CatalogueSyncService.runScheduled();
                } else {
                    logInfo('Nightly catalogue sync skipped (CATALOGUE_AUTOSYNC_ENABLED=false).');
                }
            } catch (error) {
                logError('Nightly catalogue sync error:', error);
            }
            // C23.1 (ADR 0053): the health report runs after the syncs, synced
            // or not, so each night's counts describe what the imports left.
            // `recordNightly` never throws.
            const { CatalogueHealthService } = await import('../services/CatalogueHealthService.js');
            await CatalogueHealthService.recordNightly();
        }, { timezone });

        this.tasks.set('__catalogue_sync__', task);
        logInfo('Catalogue sync cron scheduled (daily at 4:30 AM).');
    }

    /**
     * Nightly Discord profile refresh (v2.127.0).
     *
     * 04:20 in BOT_TIMEZONE — 20 minutes behind the iScored snapshot sweep so
     * the two nightly jobs never contend. Re-fetches the `user_profiles` rows
     * whose `avatar_fetched_at` has gone stale (or was never stamped), so an
     * avatar change or a Discord rename eventually reaches Arcaid even for
     * users who never log into the web app. Gated by
     * `PROFILE_HYDRATION_ENABLED` inside the service; defaults ON.
     */
    private startProfileHydrationCron(): void {
        const timezone = process.env.BOT_TIMEZONE || 'America/Chicago';
        const task = cron.schedule('20 4 * * *', async () => {
            try {
                const { UserProfileService } = await import('../services/UserProfileService.js');
                await UserProfileService.refreshStaleDiscordProfiles({});
            } catch (error) {
                logError('Nightly profile hydration error:', error);
            }
        }, { timezone });

        this.tasks.set('__profile_hydration__', task);
        logInfo('Profile hydration cron scheduled (daily at 4:20 AM).');
    }

    /**
     * Nightly iScored room snapshot sweep (v2.117.0).
     *
     * 04:00 in BOT_TIMEZONE — after the 22:00 maintenance/cleanup wave and after
     * the 03:00-03:45 housekeeping crons, so the night's rotations are already
     * reflected. Iterates EVERY enabled iScored account (rooms sharing creds
     * collapse into one), forces past the pre-mutation debounce, then prunes.
     * Gated by `ISCORED_SNAPSHOTS_ENABLED` inside the service — unlike backups
     * it defaults ON, because a rollback net must work out of the box.
     * One account's failure never blocks the others.
     */
    private startIScoredSnapshotCron(): void {
        const timezone = process.env.BOT_TIMEZONE || 'America/Chicago';
        const task = cron.schedule('0 4 * * *', async () => {
            try {
                const { IScoredSnapshotService } = await import('../services/IScoredSnapshotService.js');
                if (!(await IScoredSnapshotService.isEnabled())) {
                    logInfo('Nightly iScored snapshot skipped (ISCORED_SNAPSHOTS_ENABLED=false).');
                    return;
                }
                const { getIScoredAccounts } = await import('../utils/iscoredCreds.js');
                const { IScoredSessionRegistry } = await import('./IScoredSessionRegistry.js');
                const accounts = await getIScoredAccounts();
                if (accounts.length === 0) {
                    logInfo('Nightly iScored snapshot: no iScored-enabled accounts.');
                    return;
                }
                let ok = 0;
                for (const account of accounts) {
                    try {
                        const result = await IScoredSessionRegistry.getInstance().withSession(
                            account.creds,
                            (client) => IScoredSnapshotService.capture(
                                client, account.creds, 'nightly', account.roomIds, { force: true },
                            ),
                        );
                        if (result.ok) ok++;
                    } catch (error) {
                        logError(`Nightly iScored snapshot failed for ${account.creds.gameroomName}:`, error);
                    }
                }
                logInfo(`Nightly iScored snapshot: ${ok}/${accounts.length} account(s) captured.`);
                await IScoredSnapshotService.prune();
            } catch (error) {
                logError('Nightly iScored snapshot error:', error);
            }
        }, { timezone });

        this.tasks.set('__iscored_snapshot__', task);
        logInfo('iScored snapshot cron scheduled (daily at 4 AM).');
    }

    /**
     * S9 — registers (or re-registers) the scheduled backup cron from global
     * settings. Gated on `BACKUP_ENABLED !== 'false'` and a non-empty
     * `BACKUP_SCHEDULE_CRON`. On fire it creates a DB+assets backup (no iScored
     * client → live-state capture is skipped) then prunes per retention.
     *
     * Driven by global settings keys:
     *   - `BACKUP_ENABLED`           ('true' | 'false', default enabled)
     *   - `BACKUP_SCHEDULE_CRON`     (5-field cron; supports custom 'L')
     *   - `BACKUP_RETENTION_COUNT`   (keep newest N — optional)
     *   - `BACKUP_RETENTION_DAYS`    (delete older than N days — optional)
     */
    private async startBackupCron(): Promise<void> {
        const TASK_KEY = '__backup__';
        // Always clear any existing handle first (idempotent re-register).
        if (this.tasks.has(TASK_KEY)) {
            this.tasks.get(TASK_KEY)?.stop();
            this.tasks.delete(TASK_KEY);
        }

        const { SettingsService } = await import('../services/SettingsService.js');
        const enabled = (await SettingsService.get('BACKUP_ENABLED')) !== 'false';
        const cronStr = (await SettingsService.get('BACKUP_SCHEDULE_CRON')) || '';
        if (!enabled || !cronStr.trim()) {
            logInfo('Backup cron not scheduled (disabled or no schedule configured).');
            return;
        }

        const retentionCount = parseInt((await SettingsService.get('BACKUP_RETENTION_COUNT')) || '', 10);
        const retentionDays = parseInt((await SettingsService.get('BACKUP_RETENTION_DAYS')) || '', 10);

        const timezone = process.env.BOT_TIMEZONE || 'America/Chicago';
        const { cronExpr, isLastDay } = this.resolveCron(cronStr);

        const task = cron.schedule(cronExpr, async () => {
            if (isLastDay && !this.isLastDayOfMonth(timezone)) return;
            logInfo('Running scheduled backup (DB + assets, no iScored client)...');
            try {
                const { BackupManager } = await import('./BackupManager.js');
                const manager = BackupManager.getInstance();
                // Scheduled backups are DB+assets only — no live iScored capture.
                // createBackup() with no client skips the iScored step.
                const backupPath = await manager.createBackup();
                if (backupPath) {
                    logInfo(`Scheduled backup completed: ${backupPath}`);
                } else {
                    logError('Scheduled backup returned no path (createBackup failed).');
                }

                // Prune per retention policy.
                const opts: { retentionCount?: number; retentionDays?: number } = {};
                if (Number.isFinite(retentionCount) && retentionCount > 0) opts.retentionCount = retentionCount;
                if (Number.isFinite(retentionDays) && retentionDays > 0) opts.retentionDays = retentionDays;
                if (opts.retentionCount || opts.retentionDays) {
                    const removed = await manager.pruneBackups(opts);
                    if (removed > 0) logInfo(`Backup prune: removed ${removed} old backup(s).`);
                }
            } catch (error) {
                logError('Scheduled backup error:', error);
            }
        }, { timezone });

        this.tasks.set(TASK_KEY, task);
        logInfo(`Backup cron scheduled using cron: '${cronStr}'${isLastDay ? ' (last day of month)' : ''} (${timezone}).`);
    }

    /**
     * S9 — hot-reload entry point for the backup cron. Called from the admin
     * `PUT /api/admin/backups/config` route handler after it persists
     * BACKUP_SCHEDULE_CRON / BACKUP_ENABLED, so the schedule updates without a
     * full Scheduler reload (which would re-register every tournament cron).
     * Re-reads settings and re-registers the backup task. (NOTE: settings
     * written via SettingsService.saveMany outside that route do NOT auto-call
     * this — the schedule keys are only edited through that endpoint today.)
     */
    public async rescheduleBackup(): Promise<void> {
        logInfo('Rescheduling backup cron...');
        await this.startBackupCron();
    }

    /**
     * Schedules a per-minute check for picker timeouts across all tournaments.
     */
    private startTimeoutChecker(): void {
        const timezone = process.env.BOT_TIMEZONE || 'America/Chicago';
        const task = cron.schedule('* * * * *', async () => {
            try {
                await TimeoutManager.getInstance().checkTimeouts();
            } catch (error) {
                logError('Timeout checker error:', error);
            }
        }, { timezone });

        this.tasks.set('__timeout_checker__', task);
        logInfo('Timeout checker started (every minute).');
    }

    /**
     * Live Event clock (v2.135.0, ADR 0017) — opens check-in, starts and closes
     * rounds, freezes the final standings.
     *
     * Per-minute, like the timeout checker, and for the same reason: it is the
     * finest granularity a cron gives, and an event window that opens up to 60s
     * late is acceptable where a missed one is not. `EventScheduler.tick` is
     * stateless and reentrancy-guarded, so re-registering it on every
     * `reload()` costs nothing.
     */
    private startEventScheduler(): void {
        const timezone = process.env.BOT_TIMEZONE || 'America/Chicago';
        const task = cron.schedule('* * * * *', async () => {
            try {
                await EventScheduler.getInstance().tick();
            } catch (error) {
                logError('Event scheduler error:', error);
            }
            // G14 (ADR 0037) - device offline transitions and "launched, no
            // score arrived" rows, on the same per-minute clock.
            try {
                const { ActivityLogService } = await import('../services/ActivityLogService.js');
                await ActivityLogService.sweepDevices();
            } catch (error) {
                logError('Activity log device sweep error:', error);
            }
            // W131.4 (ADR 0045) - Witness play move requests that are due to expire.
            try {
                const { WitnessPlayMoveService } = await import('../services/WitnessPlayMoveService.js');
                await WitnessPlayMoveService.expireDue();
            } catch (error) {
                logError('Witness play move expiry error:', error);
            }
            // B50 - timed bans that have run out give back what they hid.
            try {
                const { ScoreReportService } = await import('../services/ScoreReportService.js');
                await ScoreReportService.endRunOutBans();
            } catch (error) {
                logError('Ban expiry error:', error);
            }
        }, { timezone });

        this.tasks.set('__event_scheduler__', task);
        logInfo('Live Event scheduler started (every minute).');
    }

    /**
     * Season poll clock (docs/season-format-plan.md §5) — per-minute, beside
     * the Live Event clock and for the same reasons: stateless and
     * reentrancy-guarded, so re-registering on every `reload()` costs nothing.
     */
    private startSeasonScheduler(): void {
        const timezone = process.env.BOT_TIMEZONE || 'America/Chicago';
        const task = cron.schedule('* * * * *', async () => {
            try {
                await SeasonScheduler.getInstance().tick();
            } catch (error) {
                logError('Season scheduler error:', error);
            }
        }, { timezone });

        this.tasks.set('__season_scheduler__', task);
        logInfo('Season poll scheduler started (every minute).');
    }

    /**
     * Once a minute: close the cooldown exception requests whose reason is
     * gone (A6). Stateless, like the two clocks above.
     */
    private startCooldownExceptionSweep(): void {
        const timezone = process.env.BOT_TIMEZONE || 'America/Chicago';
        const task = cron.schedule('* * * * *', async () => {
            const { CooldownOverrideService } = await import('../services/CooldownOverrideService.js');
            await CooldownOverrideService.settle();
        }, { timezone });
        this.tasks.set('__cooldown_exceptions__', task);
    }

    /**
     * Daily prune of the activity log at 3 AM (G14, ADR 0037 §8: 90 days).
     * Took over the slot of the retired room_events cleanup.
     */
    private startActivityLogPrune(): void {
        const timezone = process.env.BOT_TIMEZONE || 'America/Chicago';
        const task = cron.schedule('0 3 * * *', async () => {
            try {
                const { ActivityLogService } = await import('../services/ActivityLogService.js');
                const pruned = await ActivityLogService.prune();
                if (pruned > 0) logInfo(`Activity log prune: removed ${pruned} rows older than 90 days.`);
            } catch (error) {
                logError('Activity log prune error:', error);
            }
            // W140 - private Witness plays go after PRIVATE_PLAY_DAYS.
            try {
                const { WitnessPrivatePlayService } = await import('../services/WitnessPrivatePlayService.js');
                await WitnessPrivatePlayService.prune();
            } catch (error) {
                logError('Private Witness plays prune error:', error);
            }
            // D24 - what an account deletion leaves behind for a short while.
            try {
                const { WitnessPlaySessionService } = await import('../services/WitnessPlaySessionService.js');
                await WitnessPlaySessionService.pruneGone();
                const { loadLoginCutoffs } = await import('../api/auth.js');
                await loadLoginCutoffs(await getDatabase());
            } catch (error) {
                logError('Deleted account leftovers prune error:', error);
            }
            // D27 - logins past their 30 days. No refresh accepts one (`refreshAccessToken`).
            try {
                const { cleanExpiredSessions } = await import('../api/auth.js');
                const removed = await cleanExpiredSessions();
                if (removed > 0) logInfo(`Expired logins prune: removed ${removed}.`);
            } catch (error) {
                logError('Expired logins prune error:', error);
            }
        }, { timezone });

        this.tasks.set('__activity_log_prune__', task);
        logInfo('Activity log prune scheduled (daily at 3 AM).');
    }

    /**
     * Nightly prune of the rotation decision trail at 3:15 AM (v2.146.0).
     *
     * 180-day retention — long enough that "what happened to my tournament
     * last season" is still answerable, which is the whole reason the trail
     * exists, and slotted between the 3:00 room-event and 3:30 lobby-feed
     * sweeps so the housekeeping crons never contend.
     */
    private startRotationLogPrune(): void {
        const timezone = process.env.BOT_TIMEZONE || 'America/Chicago';
        const task = cron.schedule('15 3 * * *', async () => {
            try {
                const { RotationAuditService } = await import('../services/RotationAuditService.js');
                const deleted = await RotationAuditService.prune();
                if (deleted > 0) logInfo(`Rotation log prune: removed ${deleted} old events.`);
            } catch (error) {
                logError('Rotation log prune error:', error);
            }
        }, { timezone });

        this.tasks.set('__rotation_log_prune__', task);
        logInfo('Rotation log prune scheduled (daily at 3:15 AM).');
    }

    /**
     * Schedules a daily cleanup of old lobby feed events at 3:30 AM (90-day retention).
     */
    private startLobbyFeedCleanup(): void {
        const timezone = process.env.BOT_TIMEZONE || 'America/Chicago';
        const task = cron.schedule('30 3 * * *', async () => {
            try {
                const { LobbyFeedService } = await import('../services/LobbyFeedService.js');
                const deleted = await LobbyFeedService.cleanup(90);
                if (deleted > 0) logInfo(`Lobby feed cleanup: removed ${deleted} old events.`);
            } catch (error) {
                logError('Lobby feed cleanup error:', error);
            }
        }, { timezone });

        this.tasks.set('__lobby_feed_cleanup__', task);
        logInfo('Lobby feed cleanup scheduled (daily at 3:30 AM).');
    }

    /**
     * S14 social loops — the "dead-config revival" of `stalenessThresholdDays`
     * / the `staleness_challenge` feed type (both existed in the LobbyAdmin FE
     * with nothing on the backend ever emitting them). Runs once daily per
     * room: finds the room's single STALEST game (oldest last-score, past the
     * room's configured threshold) and emits one challenge event, deduped
     * against any staleness_challenge already emitted for that game within
     * the threshold window. One bad room's failure never blocks the rest.
     */
    private startStalenessChallengeEmitter(): void {
        const timezone = process.env.BOT_TIMEZONE || 'America/Chicago';
        const task = cron.schedule('45 3 * * *', async () => {
            try {
                const db = await getDatabase();
                const rooms = await db.all('SELECT id FROM game_rooms');
                for (const room of rooms) {
                    try {
                        await this.emitStalenessChallengeForRoom(room.id);
                    } catch (error) {
                        logError(`Staleness challenge emitter error for room ${room.id}:`, error);
                    }
                }
            } catch (error) {
                logError('Staleness challenge emitter error:', error);
            }
        }, { timezone });

        this.tasks.set('__staleness_challenge__', task);
        logInfo('Staleness challenge emitter scheduled (daily at 3:45 AM).');
    }

    /**
     * Per-room worker for {@link startStalenessChallengeEmitter}. Skips the
     * room entirely if `staleness_challenge` isn't in the room's
     * LOBBY_FEED_SETTINGS.enabledTypes (or the room hasn't configured feed
     * settings at all — `isTypeEnabled` treats a null/unset list as
     * all-enabled, matching every other feed-type gate in the codebase).
     */
    private async emitStalenessChallengeForRoom(gameRoomId: string): Promise<void> {
        const { GameRoomSettingsService } = await import('../services/GameRoomSettingsService.js');
        const { isTypeEnabled } = await import('../services/LobbyFeedGenerator.js');

        const raw = await GameRoomSettingsService.get(gameRoomId, 'LOBBY_FEED_SETTINGS');
        let thresholdDays = 14;
        let enabledTypes: string[] | null = null;
        if (raw) {
            try {
                const settings = JSON.parse(raw);
                if (typeof settings.stalenessThresholdDays === 'number' && settings.stalenessThresholdDays > 0) {
                    thresholdDays = settings.stalenessThresholdDays;
                }
                if (Array.isArray(settings.enabledTypes) && settings.enabledTypes.length > 0) {
                    enabledTypes = settings.enabledTypes;
                }
            } catch { /* malformed settings JSON — fall back to defaults */ }
        }

        if (!isTypeEnabled(enabledTypes, 'staleness_challenge')) return;

        const db = await getDatabase();

        // Stalest game: per-game last-score timestamp, oldest wins. Room-scoped,
        // orphaned rows excluded (mirrors every other score_history query).
        const stalest = await db.get<{ game_name: string; last_score_at: string; days_since: number }>(`
            SELECT game_name, MAX(created_at) as last_score_at,
                   CAST(julianday('now') - julianday(MAX(created_at)) AS INTEGER) as days_since
            FROM score_history
            WHERE game_room_id = ?
              AND orphaned_at IS NULL
            GROUP BY LOWER(game_name)
            HAVING last_score_at <= datetime('now', ?)
            ORDER BY last_score_at ASC
            LIMIT 1
        `, gameRoomId, `-${thresholdDays} days`);

        if (!stalest) return;

        // Dedupe: skip if a staleness_challenge for this game already fired
        // within the threshold window (app-level check, no migration).
        const existing = await db.get(`
            SELECT id FROM lobby_feed_events
            WHERE game_room_id = ?
              AND type = 'staleness_challenge'
              AND LOWER(game_name) = LOWER(?)
              AND created_at >= datetime('now', ?)
            LIMIT 1
        `, gameRoomId, stalest.game_name, `-${thresholdDays} days`);
        if (existing) return;

        // Top score for the challenge copy — canonical best-per-player partition.
        const top = await db.get<{ iscored_username: string; score: number }>(`
            SELECT iscored_username, score FROM (
                SELECT iscored_username, score,
                       ROW_NUMBER() OVER (
                           PARTITION BY ${playerKeySql('')}
                           ORDER BY score DESC, created_at ASC
                       ) as rn
                FROM score_history
                WHERE game_room_id = ?
                  AND LOWER(game_name) = LOWER(?)
                  AND orphaned_at IS NULL
            )
            WHERE rn = 1
            ORDER BY score DESC
            LIMIT 1
        `, gameRoomId, stalest.game_name);

        const { LobbyFeedService } = await import('../services/LobbyFeedService.js');
        await LobbyFeedService.emit({
            gameRoomId,
            type: 'staleness_challenge',
            title: `It's been ${stalest.days_since} days since anyone scored on ${stalest.game_name} — beat the record!`,
            gameName: stalest.game_name,
            metadata: { days: stalest.days_since, topScore: top?.score ?? null, topPlayer: top?.iscored_username ?? null },
        });
    }

    /**
     * Sprint 10 — sweeps expired submission drafts (plan §15). 5-minute TTL so
     * a 5-minute sweep is frequent enough that storage never builds up.
     */
    private startSubmissionDraftCleanup(): void {
        const timezone = process.env.BOT_TIMEZONE || 'America/Chicago';
        const task = cron.schedule('*/5 * * * *', async () => {
            try {
                const { SubmissionDraftService } = await import('../services/SubmissionDraftService.js');
                const deleted = await SubmissionDraftService.cleanup();
                if (deleted > 0) logInfo(`Submission draft cleanup: removed ${deleted} stale drafts.`);
            } catch (error) {
                logError('Submission draft cleanup error:', error);
            }
        }, { timezone });

        this.tasks.set('__submission_draft_cleanup__', task);
        logInfo('Submission draft cleanup scheduled (every 5 minutes).');
    }

    /** Tracks which tournament+timestamp combos have already been notified to avoid repeats. */
    private notifiedStarting = new Set<string>();

    /**
     * Every 15 minutes, checks if any tournament's next maintenance is within 60 minutes.
     * Sends a one-time "tournament starting" DM to opted-in players.
     */
    private startTournamentStartingNotifier(): void {
        const task = cron.schedule('*/15 * * * *', async () => {
            try {
                const db = await getDatabase();
                const tournaments = await db.all(
                    "SELECT id, name, cadence, game_room_id FROM tournaments WHERE is_active = 1 AND cadence IS NOT NULL AND COALESCE(format, 'rotation') <> 'event'"
                );
                const now = Date.now();
                const roomTzById = await roomTimezonesFor(
                    (tournaments as any[]).map(r => r.game_room_id).filter(Boolean),
                );

                for (const t of tournaments) {
                    let cadence: CadenceConfig;
                    try { cadence = JSON.parse(t.cadence); } catch { continue; }
                    if (!cadence.cron) continue;

                    const tz = resolveTimezone(cadence.timezone, t.game_room_id ? roomTzById.get(t.game_room_id) : null);
                    const nextRun = getNextRunTime(cadence.cron, tz);
                    if (!nextRun) continue;

                    const msUntil = nextRun.getTime() - now;
                    // Notify if within 45–60 minutes (narrow window avoids repeat sends)
                    if (msUntil > 0 && msUntil <= 60 * 60000 && msUntil > 45 * 60000) {
                        const key = `${t.id}:${nextRun.toISOString()}`;
                        if (this.notifiedStarting.has(key)) continue;
                        this.notifiedStarting.add(key);

                        // Clean old keys (keep set from growing)
                        if (this.notifiedStarting.size > 200) {
                            const iter = this.notifiedStarting.values();
                            for (let i = 0; i < 100; i++) iter.next();
                            // Just clear old entries
                            this.notifiedStarting.clear();
                        }

                        const { NotificationService } = await import('../services/NotificationService.js');
                        const users = await Scheduler.resolveTournamentStartingRecipients(db, t.game_room_id);
                        const room = t.game_room_id
                            ? await db.get('SELECT slug FROM game_rooms WHERE id = ?', t.game_room_id)
                            : null;
                        const link = room?.slug ? NotificationService.buildLink(room.slug) : '';
                        const mins = Math.round(msUntil / 60000);

                        for (const u of users) {
                            try {
                                const prefs = JSON.parse(u.notification_prefs || '{}');
                                if (!prefs.tournamentStarting) continue;
                                trackBackground(NotificationService.notify({
                                    userId: u.discord_user_id,
                                    type: 'tournamentStarting',
                                    message: `**${t.name}** rotates in ~${mins} minutes — get your scores in!${link ? `\n${link}` : ''}`,
                                    roomId: t.game_room_id,
                                    tournamentId: t.id,
                                }).catch(() => {}));
                            } catch { /* skip malformed prefs */ }
                        }
                    }
                }
            } catch (error) {
                logError('Tournament starting notifier error:', error);
            }
        });

        this.tasks.set('__tournament_starting_notifier__', task);
        logInfo('Tournament starting notifier scheduled (every 15 minutes).');
    }

    /**
     * Rotation-readiness nudge, T-1h sweep trigger (a) — ROADMAP "Next-win
     * disposition + dynasty option + rotation-readiness nudge". Every 15
     * minutes, evaluates every active tournament (RotationNudgeService itself
     * no-ops instantly for anything not within an hour of its next rotation),
     * nudging the current top 3 on each ACTIVE slot who lack both a queued
     * game and a stored disposition. Dedup lives in `rotation_nudges`
     * (RotationNudgeService), not here — this cron may re-evaluate the same
     * tournament many times inside one hour window and that's fine.
     *
     * Deliberately its own lightweight cron rather than folded into
     * `startTournamentStartingNotifier` — that notifier answers "is the
     * tournament about to fire at all" (room-wide recipients, no standings);
     * this one answers "are the people actually in contention ready", which
     * needs per-tournament active-slot standings that notifier has no reason
     * to load.
     */
    private startRotationReadinessNudge(): void {
        const task = cron.schedule('*/15 * * * *', async () => {
            try {
                const db = await getDatabase();
                const tournaments = await db.all(
                    `SELECT id, name, cadence, game_room_id FROM tournaments WHERE is_active = 1 AND cadence IS NOT NULL AND COALESCE(format, 'rotation') <> 'event'`,
                );
                const { RotationNudgeService } = await import('../services/RotationNudgeService.js');
                const roomTzById = await roomTimezonesFor(
                    (tournaments as any[]).map(r => r.game_room_id).filter(Boolean),
                );
                for (const t of tournaments) {
                    const roomTz = t.game_room_id ? roomTzById.get(t.game_room_id) ?? null : null;
                    await RotationNudgeService.evaluateTournament(t, roomTz).catch((error) => {
                        logError(`Rotation readiness nudge error for tournament ${t.id}:`, error);
                    });
                }
            } catch (error) {
                logError('Rotation readiness nudge sweep error:', error);
            }
        });

        this.tasks.set('__rotation_readiness_nudge__', task);
        logInfo('Rotation readiness nudge sweep scheduled (every 15 minutes).');
    }

    /** True while an engagement-reminder sweep is running (reentrancy guard). */
    private engagementSweepRunning = false;
    private runRecapSweepRunning = false;

    /**
     * Engagement reminders. Every 15 minutes `EngagementReminderService.sweep`
     * looks at each live rotation table and sends the opt-in DMs that are due
     * (dedupe + 20 h spacing live in `engagement_reminders`). A sweep that is
     * still running when the next tick fires makes that tick a no-op.
     */
    private startEngagementReminderSweep(): void {
        const task = cron.schedule('*/15 * * * *', async () => {
            if (this.engagementSweepRunning) return;
            this.engagementSweepRunning = true;
            try {
                const { EngagementReminderService } = await import('../services/EngagementReminderService.js');
                await EngagementReminderService.sweep();
                // B32.4 - the daily "you've been passed" digest keeps its own time of day.
                const { FriendPassedService } = await import('../services/FriendPassedService.js');
                await FriendPassedService.sweep();
            } catch (error) {
                logError('Engagement reminder sweep error:', error);
            } finally {
                this.engagementSweepRunning = false;
            }
        });

        this.tasks.set('__engagement_reminders__', task);
        logInfo('Engagement reminder sweep scheduled (every 15 minutes).');
    }

    /**
     * Run recap posts (B31.5): every minute, post the recap of each run that
     * ended 10 min to 6 h ago in a room with DISCORD_RUN_RECAPS_ENABLED on.
     * The ledger (run_recap_posts) makes it once-only; a sweep still running
     * when the next tick fires makes that tick a no-op.
     */
    private startRunRecapPostSweep(): void {
        const task = cron.schedule('* * * * *', async () => {
            if (this.runRecapSweepRunning) return;
            this.runRecapSweepRunning = true;
            try {
                const { RunRecapPostService } = await import('../services/RunRecapPostService.js');
                await RunRecapPostService.sweep();
            } catch (error) {
                logError('Run recap post sweep error:', error);
            } finally {
                this.runRecapSweepRunning = false;
            }
        });

        this.tasks.set('__run_recap_posts__', task);
        logInfo('Run recap post sweep scheduled (every minute).');
    }

    /**
     * Resolve the recipient set for a tournamentStarting DM.
     *
     * Recipients are the MEMBERS of the tournament's room (room_members is the
     * authoritative, backfilled membership set — see migration 055). Scoping
     * here prevents cross-room spam where a server-wide opt-in user got DMed
     * about a tournament in a room they never touched. Legacy single-room
     * tournaments (game_room_id NULL) have no room_members rows to scope by, so
     * fall back to the global query for them.
     *
     * Extracted as a static seam so the room-scoping is unit-testable without
     * driving the cron. room_members PK is (user_id, room_id) → one row per
     * user per room, so no DISTINCT is needed.
     */
    static async resolveTournamentStartingRecipients(
        db: { all: (sql: string, ...params: any[]) => Promise<any[]> },
        gameRoomId: string | null | undefined
    ): Promise<Array<{ discord_user_id: string; notification_prefs: string | null }>> {
        if (gameRoomId) {
            return db.all(
                `SELECT up.discord_user_id, up.notification_prefs
                 FROM room_members rm
                 JOIN user_preferences up ON up.discord_user_id = rm.user_id
                 WHERE rm.room_id = ?
                   AND up.notification_prefs IS NOT NULL`,
                gameRoomId
            );
        }
        return db.all(
            "SELECT discord_user_id, notification_prefs FROM user_preferences WHERE notification_prefs IS NOT NULL"
        );
    }

    /**
     * Schedules a weekly VPS catalogue sync every Wednesday at 2 AM Pacific.
     */
    private startVpsCatalogueSync(): void {
        const task = cron.schedule('0 2 * * 3', async () => {
            logInfo('Running scheduled VPS catalogue sync...');
            try {
                const result = await VpsImportService.importFromVps();
                logInfo(`VPS catalogue sync complete: ${result.imported} imported, ${result.updated} updated, ${result.skipped} skipped (${result.total} total).`);
            } catch (error) {
                logError('VPS catalogue sync error:', error);
            }
        }, { timezone: 'America/Los_Angeles' });

        this.tasks.set('__vps_catalogue_sync__', task);
        logInfo('VPS catalogue sync scheduled (Wednesday 2 AM Pacific).');
    }

    /**
     * Schedules a maintenance task for a specific tournament.
     *
     * `roomTz` is the tournament's room `ROOM_TIMEZONE`, already resolved by
     * the caller (batched in `start()`); it applies only when the cadence
     * carries no zone of its own (see utils/roomTimezone.ts).
     */
    public scheduleTournament(tournament: Tournament, roomSlug?: string | null, roomTz?: string | null): void {
        const { id, name, cadence } = tournament;
        const tag = roomSlug ? ` [${roomSlug}]` : '';

        if (tournament.format === 'event') {
            logInfo(`Skipping scheduler for tournament ${name}${tag} (ID: ${id}) - event (rounds run on their own clock).`);
            return;
        }
        if (!cadence || !cadence.cron) {
            logInfo(`Skipping scheduler for tournament ${name}${tag} (ID: ${id}) - No cadence configured.`);
            return;
        }

        // Stop existing task if it exists
        if (this.tasks.has(id)) {
            this.tasks.get(id)?.stop();
        }

        const timezone = resolveTimezone(cadence.timezone, roomTz);
        const { cronExpr, isLastDay } = this.resolveCron(cadence.cron);
        logInfo(`Scheduling maintenance for ${name}${tag} using cron: '${cadence.cron}'${isLastDay ? ' (last day of month)' : ''}`);

        const task = cron.schedule(cronExpr, async () => {
            if (isLastDay && !this.isLastDayOfMonth(timezone)) return;
            logInfo(`Running scheduled maintenance for tournament: ${name}${tag}`);
            try {
                await TournamentEngine.getInstance().runMaintenance(id);
            } catch (error) {
                logError(`Maintenance failed for tournament ${name}${tag}:`, error);
            }
        }, { timezone });

        this.tasks.set(id, task);
    }

    /**
     * Schedules a cleanup task for a tournament with 'scheduled' cleanup_rule.
     */
    private scheduleCleanup(tournamentId: string, name: string, rule: CleanupRule & { mode: 'scheduled' }, roomSlug?: string | null, roomTz?: string | null): void {
        const taskKey = `__cleanup_${tournamentId}__`;
        const tag = roomSlug ? ` [${roomSlug}]` : '';

        if (this.tasks.has(taskKey)) {
            this.tasks.get(taskKey)?.stop();
        }

        const timezone = resolveTimezone(rule.timezone, roomTz);
        const { cronExpr, isLastDay } = this.resolveCron(rule.cron);
        logInfo(`Scheduling cleanup for ${name}${tag} using cron: '${cronExpr}' (${timezone})${isLastDay ? ' (last day of month)' : ''}`);

        const task = cron.schedule(cronExpr, async () => {
            if (isLastDay && !this.isLastDayOfMonth(timezone)) return;
            logInfo(`Running scheduled cleanup for tournament: ${name}${tag}`);
            try {
                await TournamentEngine.getInstance().runScheduledCleanup(tournamentId);
            } catch (error) {
                logError(`Scheduled cleanup failed for tournament ${name}${tag}:`, error);
            }
        }, { timezone });

        this.tasks.set(taskKey, task);
    }

    /**
     * Resolves a cron expression, handling the custom 'L' (last day of month) marker.
     * node-cron doesn't support 'L', so we replace it with '28-31' and flag it
     * for a runtime check.
     */
    private resolveCron(cronStr: string): { cronExpr: string; isLastDay: boolean } {
        const parts = cronStr.split(' ');
        if (parts[2] === 'L') {
            parts[2] = '28-31';
            return { cronExpr: parts.join(' '), isLastDay: true };
        }
        return { cronExpr: cronStr, isLastDay: false };
    }

    /**
     * Returns true if today is the last day of the month in the given timezone.
     */
    private isLastDayOfMonth(timezone: string): boolean {
        const now = new Date(new Date().toLocaleString('en-US', { timeZone: timezone }));
        const tomorrow = new Date(now);
        tomorrow.setDate(now.getDate() + 1);
        return tomorrow.getDate() === 1;
    }

    /**
     * Reloads all scheduled tasks from the database.
     * Call after tournament create/update/delete to pick up schedule changes.
     */
    public async reload(): Promise<void> {
        logInfo('Reloading Scheduler...');
        this.stop();
        await this.start();
    }

    /**
     * Stops all scheduled tasks.
     */
    public stop(): void {
        for (const task of this.tasks.values()) {
            task.stop();
        }
        this.tasks.clear();
        logInfo('Scheduler stopped.');
    }
}
