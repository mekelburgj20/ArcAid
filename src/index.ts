import 'dotenv/config';
import { logInfo, logError, logWarn } from './utils/logger.js';
import { initDatabase, getDatabase } from './database/database.js';
import { DiscordClient } from './discord/DiscordClient.js';
import { isOutboundAllowed, arcaidEnv } from './utils/outboundGuard.js';
import { startApiServer } from './api/server.js';
import { serverEvents } from './api/server.js';
import { validateEnvironment } from './utils/startup.js';
import { Scheduler } from './engine/Scheduler.js';
import { ScoreSyncPoller } from './engine/ScoreSyncPoller.js';

async function bootstrap() {
    logInfo('Starting Arcaid...');

    try {
        // 1. Initialize Database
        await initDatabase();
        logInfo('Database initialized.');

        // 1.4 Encrypt any legacy plaintext secret rows, fail fast if SECRETS_KEY
        //     is missing while encrypted rows exist. Also hash any plaintext
        //     refresh tokens in sessions (no SECRETS_KEY required — sha256 only).
        const db = await getDatabase();
        const { runSecretsMigration, loadSettingsToEnv, migrateRefreshTokensToHashed } =
            await import('./utils/secretsMigration.js');
        await migrateRefreshTokensToHashed(db);
        await runSecretsMigration(db);

        // 1.5 Load settings from DB into environment (decrypts secret keys
        //     so downstream env reads see plaintext, never ciphertext).
        await loadSettingsToEnv(db);

        // 1.55 Logins of accounts deleted in the last day (D24). Before the API starts.
        await (await import('./api/auth.js')).loadLoginCutoffs(db);

        // 1.6 Clear stale leaderboard cache
        await db.run('DELETE FROM leaderboard_cache');

        // 1.65 Sweep catalogue-sync rows abandoned by the previous process.
        //      A deploy or crash mid-import leaves the job row at 'running'
        //      forever: the admin UI reports a phantom in-flight sync, the
        //      single-flight guard refuses new runs, and the resume path has
        //      no signal that there is work to pick up. Non-fatal.
        try {
            const { SyncLogService } = await import('./services/SyncLogService.js');
            await SyncLogService.sweepStaleRunning();
        } catch (err) {
            logError('Sync log sweep failed (non-fatal):', err);
        }

        // 1.7 Auto-import style catalogue if table is empty and scraped data exists
        try {
            const styleCount = await db.get('SELECT COUNT(*) as count FROM style_catalogue');
            if (styleCount?.count === 0) {
                const { StyleCatalogueService } = await import('./services/StyleCatalogueService.js');
                const result = await StyleCatalogueService.importFromScraped();
                logInfo(`Auto-imported ${result.imported} styles into catalogue.`);
            }
        } catch (err) {
            // Non-fatal — styles can be imported later via admin UI
            logInfo('Style catalogue auto-import skipped (scraped data not found or already populated).');
        }

        // 1.75 Callouts: one-time import of the legacy data/callouts.json.
        //      Only runs while the `callouts` table is empty, so an existing
        //      deployment keeps the list it already had and every later boot
        //      no-ops. After this the DB is the source of truth and the file
        //      is never read again — the super admin uploads a new list from
        //      Admin → Settings → Callouts.
        try {
            const { CalloutService } = await import('./services/CalloutService.js');
            await CalloutService.seedFromFileIfEmpty();

            // v2.125.0 — make sure every built-in live answer has a trigger.
            // Runs AFTER the seed so a fresh deployment gets the legacy list
            // first and the built-ins are appended behind it (first-match-wins
            // order, so an existing entry always keeps priority). Idempotent:
            // an action that already has ANY row — enabled or disabled — is
            // left alone, so a disabled built-in stays disabled.
            await CalloutService.ensureBuiltinHelpEntries();

            // v2.125.0 — lift the v2.123.0 per-room keys onto the four
            // CHAT_RESPONSES_* keys and delete the old rows. Idempotent (skips
            // any room that already has the new master key), non-fatal, and a
            // no-op after the first boot on this version.
            const { migrateLegacyCalloutSettings } = await import(
                './services/ChatResponseSettingsService.js'
            );
            const migratedRooms = await migrateLegacyCalloutSettings();
            if (migratedRooms > 0) {
                logInfo(`[chat-responses] Migrated ${migratedRooms} room(s) from the v2.123.0 CALLOUTS_* settings.`);
            }

            // ENABLE_CALLOUTS was the global on/off switch. It is now only a
            // legacy master KILL switch ('false' silences every room) and is
            // scheduled for removal; the real control is the per-room
            // CALLOUTS_ENABLED opt-in.
            if (process.env.ENABLE_CALLOUTS !== undefined) {
                logWarn(
                    `[callouts] ENABLE_CALLOUTS is deprecated (value: '${process.env.ENABLE_CALLOUTS}'). `
                    + "Callouts are now opted into per room (Room Settings → Discord → 'Arcaid Callout Responses'). "
                    + "Only the literal value 'false' still does anything: it silences callouts in every room. "
                    + 'Remove the variable once each room is configured.',
                );
            }
        } catch (err) {
            logError('Callout seed/deprecation check failed (non-fatal):', err);
        }

        // 1.8 Validate environment configuration
        const { canStartBot } = validateEnvironment();

        // 2. Start API Server for Admin UI
        const port = parseInt(process.env.PORT || '3001', 10);
        startApiServer(port);

        // BUG-05: Listen for graceful restart signal from server
        serverEvents.on('restart', async () => {
            logInfo('Graceful restart initiated...');
            await new Promise(r => setTimeout(r, 1000));
            process.exit(0); // Docker/PM2 will restart
        });

        // 3. Initialize Discord Client (if configured) — non-fatal; API stays up on failure
        if (canStartBot) {
            try {
                const discord = new DiscordClient();
                // X37: only a copy that may reach Discord logs the bot in.
                const gatewayOn = isOutboundAllowed('discord-gateway');
                if (!gatewayOn) {
                    logWarn(`[outbound] Discord bot is OFF on this copy (ARCAID_ENV=${arcaidEnv()}): no gateway login, no slash-command registration. Set ARCAID_OUTBOUND_ALLOW=discord-gateway to turn it on.`);
                }

                // 4. Deploy slash commands globally so they work in every guild
                //    the bot joins — no per-room redeploys when a room swaps
                //    its Discord server. Global commands take up to 1 hour to
                //    propagate; fine for real-world config changes, which are
                //    rare. Old per-guild registrations remain until Discord
                //    garbage-collects them.
                if (gatewayOn) await discord.deployCommands();

                // 5. Connect to Discord
                if (gatewayOn) await discord.connect();

                // 6. Start Scheduler (cron maintenance + timeout checker)
                await Scheduler.getInstance().start();
            } catch (discordErr) {
                logError('Discord initialization failed — API will run without Discord. Check DISCORD_BOT_TOKEN.', discordErr);
            }
        }

        // 7. Start iScored API score poller. The poller now iterates over every
        //    room's configured iScored account (per-room creds → env fallback),
        //    so it's safe to start even when env-level ISCORED_PUBLIC_URL is
        //    absent — rooms with their own creds still get polled. The poller
        //    itself no-ops when no rooms have iScored enabled.
        //
        //    The 10s tick is the cadence at which we check iScored's static
        //    notification .txt file per account; the costly getAllScores call
        //    only fires when that file has changed (or every backstop window,
        //    default 10 min, controlled by ISCORED_API_POLL_BACKSTOP_MS).
        if (process.env.ISCORED_API_ENABLED !== 'false') {
            const intervalSec = parseInt(process.env.ISCORED_API_POLL_INTERVAL || '10', 10);
            ScoreSyncPoller.getInstance().start(intervalSec * 1000);
        }

    } catch (error) {
        logError('Critical failure during bootstrap:', error);
        process.exit(1);
    }
}

bootstrap();
