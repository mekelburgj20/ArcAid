import { randomBytes } from 'crypto';
import { getDatabase } from '../database/database.js';
import { IdentityLinkService } from './IdentityLinkService.js';
import { DELETED_PLAYER_LABEL } from './PlayerProfileResolver.js';
import { WitnessLogService } from './WitnessLogService.js';
import { DEFAULT_TIME_SQL, GONE_KEEP_DAYS, WitnessPlaySessionService } from './WitnessPlaySessionService.js';
import { JOIN_TOLERANCE_SEC, LAUNCH_GRACE_SEC } from './WitnessVerifyService.js';
import { loadLoginCutoffs, writeLoginCutoffs } from '../api/auth.js';
import { DELETED_USER_SENTINEL, isDeletedUserId, isGoogleUserId } from '../utils/identityProvider.js';
import { deleteScorePhotoFiles } from '../utils/scorePhotoCleanup.js';
import { logInfo, logWarn } from '../utils/logger.js';
import { unlinkedAtGamesRowSql } from '../utils/playerKeySql.js';

/**
 * Single greppable placeholder written into NOT-NULL identity columns when a row
 * is anonymized rather than deleted (styled like the existing 'SYSTEM' / 'ANON' /
 * 'COMMUNITY' sentinels). Nullable attribution columns are set to NULL instead so
 * leaderboards — which partition on
 *   COALESCE(submitted_by_user_id, 'iscored:' || LOWER(iscored_username))
 * — re-anchor the score to the anonymous iScored handle.
 *
 * NOTE: any FUTURE runtime GROUP BY over discord_user_id / player_id must treat
 * this value as a non-identity (the existing NOT IN ('SYSTEM','COMMUNITY','ANON','')
 * filters are one-time migration backfills, so there is no runtime leak today).
 */
export { DELETED_USER_SENTINEL };

export interface AccountDeletionOptions {
    /** 'self' = the user deleting their own account; 'admin' = a super-admin acting. */
    actor: 'self' | 'admin';
    /** Acting super-admin's Discord id when actor === 'admin' (audit context only). */
    actorDiscordId?: string;
}

export interface AccountDeletionResult {
    discordUserId: string;
    /** Distinct tables that actually had rows changed (empty on a no-op re-run). */
    tablesAffected: string[];
    /** Total rows removed by DELETE-outright statements. */
    rowsDeleted: number;
    /** Total field-level anonymization writes (sum of UPDATE change counts). */
    rowsAnonymized: number;
    /** On-disk proof-photo files unlinked after commit. */
    photosDeleted: number;
    /** Witness log requests removed; any bundle file is unlinked after commit (D23). */
    logBundlesDeleted: number;
    /** Cached-ranking rows flushed so live scoreboards drop the identity. */
    cachesBusted: number;
    /** Rooms left with zero admins after this user's admin rows were removed. */
    roomsLeftAdminless: string[];
}

/**
 * Thrown BEFORE any mutation when the target is the only remaining super-admin.
 * The route maps this to HTTP 409 — super-admin must be transferred first.
 */
export class LastSuperAdminError extends Error {
    constructor(message = 'Cannot delete the only super-admin account. Transfer super-admin to another account first.') {
        super(message);
        this.name = 'LastSuperAdminError';
    }
}

/**
 * Account deletion = ANONYMIZE-AND-KEEP-SCORES.
 *
 * Strips every piece of personal data tied to a Discord account (identity,
 * sessions, avatar/display name, proof photos, mappings, prefs, social graph,
 * comments, ratings, privileges) while KEEPING the score rows under their
 * anonymous iScored handle so leaderboards / rankings stay intact — the score is
 * de-identified, not deleted.
 *
 * Design contract:
 *  1. Transactional — mirrors GameRoomService.delete (BEGIN → work → COMMIT,
 *     ROLLBACK + rethrow on any error).
 *  2. FK-safe under PRAGMA foreign_keys=ON — the DELETE-outright tables have no
 *     inbound FK children, and merge_records + anonymous_identities are
 *     ANONYMIZED (never deleted) so the NO-ACTION `anonymous_identity_id`
 *     pseudo-FK is never violated.
 *  3. Idempotent — every predicate is `WHERE col = ?`, so a re-run changes 0 rows
 *     and returns zeroed counts.
 *  4. Photos are NON-transactional — URLs are collected BEFORE the tx (the UPDATE
 *     nulls both photo_url and its predicate column), files are unlinked
 *     best-effort AFTER commit, and an unlink failure never rolls back the DB.
 *  5. Precondition guard — throws LastSuperAdminError before the tx if the target
 *     is the sole super-admin.
 *  6. Linked logins go too (D22) — linking moves the scores and the account's own
 *     rows to the Discord id, but comments, ratings, follows and more stay under
 *     the Google login they were written with, so every step runs for each login.
 *     The link rows stay: a ban on one login reaches the other through them.
 *  7. Every column that can name a person is listed, with what happens to it, in
 *     `account-deletion-coverage.test.ts` (D23). A new table or column fails that
 *     test until it is handled here or kept on purpose with a reason.
 *  8. What other people still need keeps working: a shared Witness device stays
 *     paired for the others, results and poll tallies keep their numbers.
 *  9. Kept for a short while, naming nobody (D24): when the account was deleted,
 *     for 25 hours, so a login token already handed out is refused (`auth.ts`);
 *     and when somebody who is gone was playing on a device, for
 *     `GONE_KEEP_DAYS`, so a play it re-sends late is not credited to the others,
 *     nor to whoever pairs it next (D27).
 *
 * The caller (route) is responsible for AuditService.log (needs req.ip /
 * correlationId) and for emitting the post-commit `leaderboard:updated`
 * WebSocket event.
 */
export class AccountDeletionService {
    static async anonymizeUser(
        discordUserId: string,
        opts: AccountDeletionOptions,
    ): Promise<AccountDeletionResult> {
        const db = await getDatabase();
        const S = DELETED_USER_SENTINEL;
        // An AtGames link is no login: nobody writes under it, and its synced
        // scores are AtGames' own public names.
        const links = await IdentityLinkService.getLinkForCanonical(discordUserId);
        const logins = [discordUserId, ...links.map(l => l.provider_user_id).filter(isGoogleUserId)];

        const tablesAffected = new Set<string>();
        let rowsAnonymized = 0;
        let rowsDeleted = 0;
        let cachesBusted = 0;
        const roomsLeftAdminless: string[] = [];

        // UPDATE (anonymize) helper: accumulate changed-row count + table name.
        const anon = async (table: string, sql: string, ...params: unknown[]): Promise<number> => {
            const result = await db.run(sql, ...params);
            const changed = result.changes || 0;
            if (changed > 0) {
                rowsAnonymized += changed;
                tablesAffected.add(table);
            }
            return changed;
        };
        // DELETE (outright) helper: accumulate removed-row count + table name.
        const del = async (table: string, sql: string, ...params: unknown[]): Promise<number> => {
            const result = await db.run(sql, ...params);
            const changed = result.changes || 0;
            if (changed > 0) {
                rowsDeleted += changed;
                tablesAffected.add(table);
            }
            return changed;
        };

        // STEP 0 — last-super-admin precondition (BEFORE the tx). Only blocks when
        // the target actually IS a super-admin AND is the only one; deleting a
        // super-admin while others remain is allowed.
        const supers = await db.all<Array<{ discord_user_id: string }>>('SELECT discord_user_id FROM super_admins');
        if (supers.length > 0 && supers.every(a => logins.includes(a.discord_user_id))) {
            throw new LastSuperAdminError();
        }

        const photoUrls: Array<string | null | undefined> = [];
        const logBundleIds: string[] = [];
        const loginsJson = JSON.stringify(logins);
        const inLogins = 'IN (SELECT value FROM json_each(?))';
        // A `score_history sh` row an event board puts under this person (its
        // `IDENTITY_KEY_SQL`): by account, else an AtGames row by its linked
        // AtGames login (never by its name, A52), else by a name linked to it.
        // Three params.
        const theirScore = `(sh.submitted_by_user_id ${inLogins}
                OR (${unlinkedAtGamesRowSql('sh')} AND sh.discord_user_id ${inLogins})
                OR (sh.submitted_by_user_id IS NULL AND NOT ${unlinkedAtGamesRowSql('sh')}
                    AND sh.iscored_username COLLATE NOCASE IN
                      (SELECT iscored_username FROM user_mappings WHERE discord_user_id ${inLogins})))`;

        /**
         * Some Witness plays were stored under the account id as the player's
         * name (B33). That name stays on the boards, so it becomes a neutral one.
         * Runs for every login before anything reads a handle.
         */
        const renameIdHandles = async (id: string): Promise<void> => {
            const name = `${DELETED_PLAYER_LABEL} ${randomBytes(3).toString('hex')}`;
            // `submissions.id` is `<game>-<name>`; a report or a ban's undo list may point at it.
            const rows = await db.all<Array<{ id: string; game_id: string }>>(
                'SELECT id, game_id FROM submissions WHERE iscored_username = ? COLLATE NOCASE', id);
            for (const row of rows) {
                const newId = row.id === `${row.game_id}-${id.toLowerCase()}` ? `${row.game_id}-${name.toLowerCase()}` : row.id;
                await anon('submissions', 'UPDATE submissions SET id = ?, iscored_username = ? WHERE id = ?', newId, name, row.id);
                await anon('score_reports', 'UPDATE score_reports SET score_id = ? WHERE score_id = ?', newId, row.id);
                await anon('ban_content_actions',
                    `UPDATE ban_content_actions SET row_id = ? WHERE table_name = 'submissions' AND row_id = ?`, newId, row.id);
            }
            for (const table of ['score_history', 'community_scores', 'global_scores', 'scores', 'player_achievements']) {
                await anon(table, `UPDATE ${table} SET iscored_username = ? WHERE iscored_username = ? COLLATE NOCASE`, name, id);
            }
            await anon('deleted_score_suppressions',
                'UPDATE deleted_score_suppressions SET iscored_username_lower = ? WHERE iscored_username_lower = ?',
                name.toLowerCase(), id.toLowerCase());
            await del('player_milestones_fired', 'DELETE FROM player_milestones_fired WHERE player_key = ?', `iscored:${id.toLowerCase()}`);
        };

        /**
         * The Witness devices, and everything they reported about this person
         * (D23). Runs before the scores stop saying whose they are.
         *
         * On a device that stays, their place and their last days of sessions stay
         * under `gone`: `WitnessPlaySessionService.resolve` needs them (D24).
         *
         * A device others are on stays paired for them: the person leaves it, and
         * when no owner is left the longest-standing player becomes one (an owner
         * may never be missing, ADR 0045). A device nobody else is on is unpaired:
         * its token stops working. The trail rows of a score that stays on a board
         * stay with it (its badges, its Witness points), naming nobody.
         */
        const stripWitness = async (id: string, gone: string): Promise<void> => {
            // Scores of theirs on an event round that a device vouched for. The
            // round board reads the device's sessions live, so those few stay, or a
            // flagged score would start to count (ADR 0031).
            const eventScores = await db.all<Array<{ handle: string; ended: number; opened: number | null }>>(
                `SELECT LOWER(sh.iscored_username) AS handle, CAST(strftime('%s', sh.created_at) AS INTEGER) AS ended,
                        CAST(strftime('%s', g.scheduled_start_at) AS INTEGER) AS opened
                   FROM score_history sh
                   JOIN tournaments t ON t.id = sh.submitted_during_tournament_id AND t.format = 'event'
                   LEFT JOIN games g ON g.id = sh.game_id
                  WHERE sh.source IN ('atgames', 'vpx') AND ${theirScore}`,
                loginsJson, loginsJson, loginsJson);
            const handles = [...new Set(eventScores.map(s => s.handle))];

            // A move still waiting for an answer has nobody to answer it.
            const pending = `SELECT id FROM witness_play_moves WHERE status IN ('pending', 'accepting') AND (from_user_id = ? OR to_user_id = ?)`;
            await del('witness_play_move_items', `DELETE FROM witness_play_move_items WHERE move_id IN (${pending})`, id, id);
            await del('witness_play_moves', `DELETE FROM witness_play_moves WHERE id IN (${pending})`, id, id);
            for (const column of ['from_user_id', 'to_user_id', 'initiated_by', 'decided_by']) {
                await anon('witness_play_moves', `UPDATE witness_play_moves SET ${column} = ? WHERE ${column} = ?`, gone, id);
            }

            const devices = await db.all<Array<{ device_id: string }>>(
                `SELECT atgames_unique_id AS device_id FROM witness_devices WHERE canonical_user_id = ? OR default_player = ?
                 UNION SELECT device_id FROM witness_device_players WHERE canonical_user_id = ?
                 UNION SELECT device_id FROM witness_evidence WHERE canonical_user_id = ?
                 UNION SELECT atgames_unique_id FROM witness_observations WHERE canonical_user_id = ?
                 UNION SELECT atgames_unique_id FROM witness_checkins WHERE canonical_user_id = ?`,
                id, id, id, id, id, id,
            );
            for (const [i, { device_id: deviceId }] of devices.entries()) {
                const device = await db.get<{ canonical_user_id: string; revoked_at: string | null }>(
                    'SELECT canonical_user_id, revoked_at FROM witness_devices WHERE atgames_unique_id = ?', deviceId);
                const others = await db.all<Array<{ canonical_user_id: string; role: string; removed_at: string | null }>>(
                    `SELECT canonical_user_id, role, removed_at FROM witness_device_players
                      WHERE device_id = ? AND canonical_user_id NOT ${inLogins}
                        AND canonical_user_id NOT LIKE 'iscored:%' AND canonical_user_id NOT LIKE ? || '%'
                      ORDER BY added_at, rowid`, deviceId, loginsJson, S);
                const pairedByOther = !!device && !logins.includes(device.canonical_user_id) && !isDeletedUserId(device.canonical_user_id);
                // Somebody who deleted their account earlier: their event scores still look here.
                const pastByHandle = await db.get(
                    `SELECT 1 FROM witness_device_players WHERE device_id = ? AND canonical_user_id LIKE 'iscored:%'`, deviceId);
                const stays = others.length > 0 || pairedByOther || !!pastByHandle;
                // Nobody else was ever on it: what is left of it no longer names the machine either.
                const keptAs = stays ? deviceId : `${gone}-${i + 1}`;

                if (!stays) {
                    await del('witness_observations',
                        `DELETE FROM witness_observations WHERE atgames_unique_id = ? AND canonical_user_id = ?
                            AND NOT EXISTS (SELECT 1 FROM json_each(?) s
                                             WHERE ABS(exit_ts - json_extract(s.value, '$.ended')) <= ${JOIN_TOLERANCE_SEC})`,
                        deviceId, id, JSON.stringify(eventScores));
                    await del('witness_checkins',
                        `DELETE FROM witness_checkins WHERE atgames_unique_id = ? AND canonical_user_id = ?
                            AND NOT EXISTS (SELECT 1 FROM json_each(?) s
                                             WHERE CAST(strftime('%s', server_ts) AS INTEGER)
                                                   BETWEEN json_extract(s.value, '$.opened') - ${LAUNCH_GRACE_SEC} AND json_extract(s.value, '$.ended'))`,
                        deviceId, id, JSON.stringify(eventScores));
                }
                for (const table of ['witness_observations', 'witness_checkins']) {
                    await anon(table,
                        `UPDATE ${table} SET canonical_user_id = ?, atgames_unique_id = ? WHERE atgames_unique_id = ? AND canonical_user_id = ?`,
                        gone, keptAs, deviceId, id);
                }
                await del('witness_evidence',
                    `DELETE FROM witness_evidence WHERE device_id = ? AND canonical_user_id = ?
                        AND score_history_id IS NULL AND global_score_id IS NULL`, deviceId, id);
                await anon('witness_evidence',
                    'UPDATE witness_evidence SET canonical_user_id = ?, device_id = ? WHERE device_id = ? AND canonical_user_id = ?',
                    gone, keptAs, deviceId, id);

                // Playing by default needs no session, so that time is written down as one.
                if (stays && (await WitnessPlaySessionService.defaultPlayer(deviceId, db)) === id) {
                    await anon('witness_play_sessions', DEFAULT_TIME_SQL, gone, deviceId, id);
                }
                // Their place on the device names nobody. Their event scores, now under the
                // handle, still have to find its sessions: a past player by handle.
                if (stays) {
                    await anon('witness_play_sessions',
                        `UPDATE witness_play_sessions SET canonical_user_id = ?, started_by = NULL, ended_at = COALESCE(ended_at, datetime('now'))
                          WHERE device_id = ? AND canonical_user_id = ? AND (ended_at IS NULL OR ended_at > datetime('now', '-${GONE_KEEP_DAYS} days'))`,
                        gone, deviceId, id);
                }
                // Their place, on a device nobody else is on too (D27): an account that
                // pairs it within days must not get the games they played.
                await anon('witness_device_players',
                    `UPDATE witness_device_players SET canonical_user_id = ?, role = 'player', added_by = NULL, cabinet_screens = NULL,
                            target_room_id = NULL, target_tournament_id = NULL, removed_at = COALESCE(removed_at, datetime('now'))
                      WHERE device_id = ? AND canonical_user_id = ?`, gone, deviceId, id);
                if (await db.get(
                    `SELECT 1 FROM witness_observations WHERE atgames_unique_id = ?
                      UNION ALL SELECT 1 FROM witness_checkins WHERE atgames_unique_id = ?`, keptAs, keptAs)) {
                    for (const handle of handles) {
                        await anon('witness_device_players',
                            `INSERT OR IGNORE INTO witness_device_players (device_id, canonical_user_id, role, slot, removed_at)
                             VALUES (?, ?, 'player', ?, datetime('now'))`,
                            keptAs, `iscored:${handle}`, randomBytes(4).toString('hex'));
                    }
                }

                const live = device && !device.revoked_at ? others.filter(o => o.removed_at === null) : [];
                if (!stays) {
                    await del('witness_devices', 'DELETE FROM witness_devices WHERE atgames_unique_id = ?', deviceId);
                } else if (live.length > 0) {
                    const owner = live.find(o => o.role === 'owner') ?? live[0]!;
                    await anon('witness_device_players',
                        `UPDATE witness_device_players SET role = 'owner' WHERE device_id = ? AND canonical_user_id = ? AND role <> 'owner'`,
                        deviceId, owner.canonical_user_id);
                    await anon('witness_devices',
                        'UPDATE witness_devices SET canonical_user_id = ?, atgames_username = NULL WHERE atgames_unique_id = ? AND canonical_user_id = ?',
                        owner.canonical_user_id, deviceId, id);
                } else {
                    // Only people who already left it: unpaired, as if the person had done it.
                    await anon('witness_devices',
                        `UPDATE witness_devices SET revoked_at = datetime('now'), token_hash = '', default_player = NULL
                          WHERE atgames_unique_id = ? AND revoked_at IS NULL`, deviceId);
                    await anon('witness_devices',
                        `UPDATE witness_devices SET canonical_user_id = ?, atgames_username = NULL, token_hash = ''
                          WHERE atgames_unique_id = ? AND canonical_user_id = ?`, gone, deviceId, id);
                }
                await anon('witness_devices',
                    'UPDATE witness_devices SET default_player = NULL WHERE atgames_unique_id = ? AND default_player = ?', deviceId, id);
                if (live.length === 0) {
                    await del('witness_device_invites', 'DELETE FROM witness_device_invites WHERE device_id = ?', deviceId);
                    await del('witness_pair_requests', 'DELETE FROM witness_pair_requests WHERE device_id = ?', deviceId);
                }
                if (!stays) await anon('activity_log', 'UPDATE activity_log SET device_id = NULL WHERE device_id = ?', deviceId);
            }

            await anon('witness_device_players', 'UPDATE witness_device_players SET added_by = NULL WHERE added_by = ?', id);
            await del('witness_device_invites', 'DELETE FROM witness_device_invites WHERE created_by = ? OR consumed_by = ?', id, id);
            await del('witness_pairing_codes', 'DELETE FROM witness_pairing_codes WHERE canonical_user_id = ?', id);
            await del('witness_pair_requests', 'DELETE FROM witness_pair_requests WHERE approved_by = ?', id);
            await del('witness_play_sessions', 'DELETE FROM witness_play_sessions WHERE canonical_user_id = ?', id);
            await anon('witness_play_sessions', 'UPDATE witness_play_sessions SET started_by = NULL WHERE started_by = ?', id);
            await del('witness_nowhere_periods', 'DELETE FROM witness_nowhere_periods WHERE canonical_user_id = ?', id);
            // Log bundles: theirs alone, a copy sent to Arcaid support included.
            logBundleIds.push(...(await db.all<Array<{ id: string }>>(
                'SELECT id FROM witness_log_requests WHERE canonical_user_id = ?', id)).map(r => r.id));
            await del('witness_log_requests', 'DELETE FROM witness_log_requests WHERE canonical_user_id = ?', id);
            // Limited attempts, practice pauses and game starts. The score stays on its board.
            await del('attempts', 'DELETE FROM attempts WHERE canonical_user_id = ?', id);
            await anon('attempts', 'UPDATE attempts SET voided_by = NULL WHERE voided_by = ?', id);
            await del('attempt_pauses', 'DELETE FROM attempt_pauses WHERE canonical_user_id = ?', id);
            await del('attempt_starts', 'DELETE FROM attempt_starts WHERE canonical_user_id = ?', id);
        };

        /** Tournaments: entries, picks, polls and the frozen result (D23). Also before the scores change. */
        const stripTournaments = async (id: string, gone: string): Promise<void> => {
            // An event's standings are worked out from the entries on every read, so
            // the entry follows the scores to the handle they will stand under.
            await anon('tournament_participants',
                `INSERT OR IGNORE INTO tournament_participants (tournament_id, user_id, checked_in_at, source)
                 SELECT DISTINCT tp.tournament_id, 'iscored:' || LOWER(sh.iscored_username), tp.checked_in_at, tp.source
                   FROM tournament_participants tp
                   JOIN score_history sh ON sh.submitted_during_tournament_id = tp.tournament_id
                  WHERE tp.user_id = ? AND ${theirScore}`,
                id, loginsJson, loginsJson, loginsJson);
            await del('tournament_participants', 'DELETE FROM tournament_participants WHERE user_id = ?', id);
            await anon('tournament_participants', 'UPDATE tournament_participants SET added_by = NULL WHERE added_by = ?', id);
            await del('tournament_roster', 'DELETE FROM tournament_roster WHERE user_id = ?', id);
            await anon('tournament_roster', 'UPDATE tournament_roster SET added_by = NULL WHERE added_by = ?', id);
            await anon('tournaments',
                `UPDATE tournaments SET event_result = REPLACE(event_result, '"' || ? || '"', '"' || ? || '"')
                  WHERE instr(event_result, '"' || ? || '"') > 0`, id, gone, id);
            await anon('tournaments', 'UPDATE tournaments SET created_by_user_id = NULL WHERE created_by_user_id = ?', id);

            // A queued pick is "play this if I win": it goes with them. A slot waiting
            // for them to pick gets a window that is over, so TimeoutManager hands it
            // to the next player within a minute instead of the card staying empty.
            const queued = `status = 'QUEUED' AND picker_discord_id = ? AND name <> '[Pending Pick]'`;
            await del('leaderboard_cache', `DELETE FROM leaderboard_cache WHERE game_id IN (SELECT id FROM games WHERE ${queued})`, id);
            await del('games',
                `DELETE FROM games WHERE ${queued}
                    AND NOT EXISTS (SELECT 1 FROM submissions s WHERE s.game_id = games.id)
                    AND NOT EXISTS (SELECT 1 FROM scores s WHERE s.game_id = games.id)`, id);
            await anon('games',
                `UPDATE games SET picker_discord_id = ?, picker_designated_at = '2000-01-01T00:00:00.000Z'
                  WHERE status = 'QUEUED' AND name = '[Pending Pick]' AND picker_discord_id = ?`, S, id);
            await del('picker_dispositions',
                'DELETE FROM picker_dispositions WHERE discord_user_id = ? OR nominee_discord_id = ?', id, id);

            // A vote counts as long as its poll is open; a decided poll keeps its tally.
            await anon('season_poll_votes',
                `UPDATE season_poll_votes SET user_id = ?
                  WHERE user_id = ? AND poll_id IN (SELECT id FROM season_polls WHERE status <> 'open')`, gone, id);
            await del('season_poll_votes', 'DELETE FROM season_poll_votes WHERE user_id = ?', id);

            // The rotation log keeps what happened and to which game (180 days).
            await anon('rotation_events',
                `UPDATE rotation_events SET actor = REPLACE(actor, ?, ?) WHERE actor IN (?, 'player:' || ?, 'admin:' || ?)`, id, S, id, id, id);
            await anon('rotation_events', 'UPDATE rotation_events SET queue_owner = ? WHERE queue_owner = ?', S, id);
        };

        /** Ids inside a JSON `details` column on rows that are about somebody else: `"<id>"` and `"admin:<id>"`. */
        const scrubDetails = (table: string, id: string) => anon(table,
            `UPDATE ${table}
                SET details = REPLACE(REPLACE(details, '"' || ? || '"', '"' || ? || '"'), ':' || ? || '"', ':' || ? || '"')
              WHERE instr(details, '"' || ? || '"') > 0 OR instr(details, ':' || ? || '"') > 0`,
            id, S, id, S, id, id);

        // Everything below `id`, one login at a time, inside the transaction.
        const stripLogin = async (id: string): Promise<void> => {
            // One value per deletion and login, for columns that must stay filled in
            // and may not be shared by two deleted people.
            const gone = `${S}-${randomBytes(6).toString('hex')}`;
            await stripWitness(id, gone);
            await stripTournaments(id, gone);

            // STEP 1 — collect data before the statements below null its source columns:
            //   (a) on-disk proof-photo URLs across the four score tables (the UPDATE
            //       nulls photo_url AND the identity predicate, so read them first),
            //   (b) anon-identity ids merge-linked to this user (merge_records loses
            //       its target_discord_user_id).
            const photoRows = await db.all(
                `SELECT photo_url FROM submissions
                    WHERE (submitted_by_user_id = ? OR discord_user_id = ?) AND photo_url LIKE '/api/score-photos/%'
                 UNION ALL
                 SELECT photo_url FROM score_history
                    WHERE (submitted_by_user_id = ? OR discord_user_id = ?) AND photo_url LIKE '/api/score-photos/%'
                 UNION ALL
                 SELECT photo_url FROM community_scores
                    WHERE (submitted_by_user_id = ? OR discord_user_id = ?) AND photo_url LIKE '/api/score-photos/%'
                 UNION ALL
                 SELECT photo_url FROM global_scores
                    WHERE (player_id = ? OR submitted_by_user_id = ?) AND photo_url LIKE '/api/score-photos/%'`,
                id, id, id, id, id, id, id, id,
            );
            photoUrls.push(...photoRows.map((r) => r.photo_url));

            const mergeAnonRows = await db.all(
                'SELECT anonymous_identity_id FROM merge_records WHERE target_discord_user_id = ?',
                id,
            );
            const mergeAnonIds: number[] = mergeAnonRows
                .map((r) => r.anonymous_identity_id as number | null | undefined)
                .filter((x): x is number => x !== null && x !== undefined);

            // STEP 2 — strip it.
            // --- Standings appeals (B32.3), BEFORE the scores below stop saying whose they are ---
            // A waiting appeal has nobody to answer to. A decision stays with the
            // score, as a fact about it, without what the player or the operator wrote.
            const mine = 'global_score_id IN (SELECT id FROM global_scores WHERE player_id = ? OR submitted_by_user_id = ?)';
            await del('standings_appeals', `DELETE FROM standings_appeals WHERE status = 'pending' AND ${mine}`, id, id);
            await anon('standings_appeals',
                `UPDATE standings_appeals SET note = NULL, decision_reason = NULL, log_request_id = NULL WHERE ${mine}`, id, id);
            await anon('standings_appeals', 'UPDATE standings_appeals SET decided_by = NULL WHERE decided_by = ?', id);
            await del('standings_flag_alerts', 'DELETE FROM standings_flag_alerts WHERE canonical_user_id = ?', id);
            await del('friend_passed_digests', 'DELETE FROM friend_passed_digests WHERE user_id = ?', id);

            // --- ANONYMIZE the four score tables (keep iscored_username + score) ---
            // Nulling submitted_by_user_id re-anchors the score to the anon handle;
            // the NOT-NULL discord_user_id / player_id take the sentinel. score_history
            // rows MUST survive — tournament leaderboards read them via
            // submitted_during_tournament_id.
            await anon('submissions',
                `UPDATE submissions
                    SET submitted_by_user_id = NULL,
                        submitted_by_anonymous_name = NULL,
                        merged_from_anonymous_identity_id = NULL,
                        discord_user_id = ?,
                        photo_url = NULL
                  WHERE submitted_by_user_id = ? OR discord_user_id = ?`,
                S, id, id);
            await anon('score_history',
                `UPDATE score_history
                    SET submitted_by_user_id = NULL,
                        submitted_by_anonymous_name = NULL,
                        merged_from_anonymous_identity_id = NULL,
                        discord_user_id = ?,
                        photo_url = NULL
                  WHERE submitted_by_user_id = ? OR discord_user_id = ?`,
                S, id, id);
            await anon('community_scores',
                `UPDATE community_scores
                    SET submitted_by_user_id = NULL,
                        submitted_by_anonymous_name = NULL,
                        merged_from_anonymous_identity_id = NULL,
                        discord_user_id = ?,
                        photo_url = NULL
                  WHERE submitted_by_user_id = ? OR discord_user_id = ?`,
                S, id, id);
            await anon('global_scores',
                `UPDATE global_scores
                    SET submitted_by_user_id = NULL,
                        submitted_by_anonymous_name = NULL,
                        merged_from_anonymous_identity_id = NULL,
                        player_id = ?,
                        photo_url = NULL
                  WHERE player_id = ? OR submitted_by_user_id = ?`,
                S, id, id);
            // A row this user soft-deleted as an admin keeps the ledger but loses the actor.
            await anon('global_scores',
                'UPDATE global_scores SET deleted_by = NULL WHERE deleted_by = ?', id);
            // A score this user verified as an admin stays verified.
            await anon('score_history',
                'UPDATE score_history SET verified_by = NULL WHERE verified_by = ?', id);

            // --- ANONYMIZE the legacy verified-flag scores table ---
            await anon('scores',
                'UPDATE scores SET discord_user_id = ? WHERE discord_user_id = ?', S, id);

            // --- ANONYMIZE catalogue contributor attribution (KEEP the shared row + art) ---
            await anon('global_games',
                'UPDATE global_games SET submitted_by_user_id = NULL WHERE submitted_by_user_id = ?', id);
            await anon('global_games',
                'UPDATE global_games SET submitted_by = NULL WHERE submitted_by = ?', id);
            await anon('global_games',
                'UPDATE global_games SET reviewed_by = NULL WHERE reviewed_by = ?', id);

            // --- ANONYMIZE miscellaneous attribution columns ---
            await anon('games',
                'UPDATE games SET picker_discord_id = NULL WHERE picker_discord_id = ?', id);
            await anon('admin_invites',
                'UPDATE admin_invites SET discord_user_id = NULL, display_name = ? WHERE discord_user_id = ?', DELETED_PLAYER_LABEL, id);
            await anon('admin_invites',
                'UPDATE admin_invites SET created_by = NULL WHERE created_by = ?', id);
            await anon('lobby_announcements',
                'UPDATE lobby_announcements SET created_by = NULL WHERE created_by = ?', id);
            await anon('game_rooms',
                'UPDATE game_rooms SET suspended_by = NULL WHERE suspended_by = ?', id);
            await anon('game_name_reconciles',
                'UPDATE game_name_reconciles SET created_by = NULL WHERE created_by = ?', id);
            await anon('game_name_reconciles',
                'UPDATE game_name_reconciles SET undone_by = NULL WHERE undone_by = ?', id);
            for (const table of ['witness_app_releases', 'witness_music_tracks']) {
                await anon(table, `UPDATE ${table} SET uploaded_by = NULL WHERE uploaded_by = ?`, id);
            }
            // Who won a table stays true, under the handle.
            await anon('player_achievements',
                'UPDATE player_achievements SET discord_user_id = NULL WHERE discord_user_id = ?', id);

            // --- ANONYMIZE the merge chain (scrub anon identities FIRST, then records) ---
            // A merged anon identity's server_nickname may hold the user's real Discord
            // server nickname. server_nickname is NOT NULL and carries UNIQUE partial
            // indexes on (guild_id, LOWER(server_nickname)) and (room_id,
            // LOWER(server_nickname)) (migration 059) — so a plain 'DELETED' would
            // collide across two merge-linked identities in one guild, or across
            // successive account deletions in the same guild, aborting the whole tx.
            // The row's own (unique) id makes the tombstone collision-proof while
            // staying greppable (LIKE 'DELETED-%').
            if (mergeAnonIds.length > 0) {
                const placeholders = mergeAnonIds.map(() => '?').join(',');
                await anon('anonymous_identities',
                    `UPDATE anonymous_identities SET server_nickname = ? || '-' || id WHERE id IN (${placeholders})`,
                    S, ...mergeAnonIds);
            }
            // Keep the merge audit trail; strip the PII from it.
            await anon('merge_records',
                'UPDATE merge_records SET target_discord_user_id = ? WHERE target_discord_user_id = ?', S, id);
            await anon('merge_records',
                'UPDATE merge_records SET admin_discord_user_id = ? WHERE admin_discord_user_id = ?', S, id);
            await anon('merge_records',
                'UPDATE merge_records SET reversal_admin_id = NULL WHERE reversal_admin_id = ?', id);

            // --- ANONYMIZE abuse-prevention actor columns (KEEP the ban subject rows) ---
            // A banned user must not evade the ban by deleting + recreating, so the
            // subject rows (discord_user_id = X) are retained under legitimate
            // interest; only the actor columns are de-identified.
            await anon('user_bans',
                'UPDATE user_bans SET banned_by = ? WHERE banned_by = ?', S, id);
            await anon('user_bans',
                'UPDATE user_bans SET lifted_by = NULL WHERE lifted_by = ?', id);

            // --- ANONYMIZE moderation records + the deleted-score tombstone actor ---
            await anon('score_reports',
                'UPDATE score_reports SET reporter_discord_id = ? WHERE reporter_discord_id = ?', S, id);
            await anon('score_reports',
                'UPDATE score_reports SET resolved_by = NULL WHERE resolved_by = ?', id);
            // The other report queues (D22): the report itself stays for the moderator.
            // These three allow one OPEN report per reporter and target, so two deleted
            // reporters need two names: the row's own id, like the nicknames above.
            for (const [table, reporter] of [
                ['comment_reports', 'reporter_discord_id'],
                ['content_reports', 'reporter_user_id'],
                ['game_feedback', 'reporter_discord_id'],
            ] as const) {
                await anon(table, `UPDATE ${table} SET ${reporter} = ? || '-' || id WHERE ${reporter} = ?`, S, id);
                await anon(table, `UPDATE ${table} SET resolved_by = NULL WHERE resolved_by = ?`, id);
            }
            // A report ABOUT their name (D23): the report stays, the name it is about is gone.
            await anon('content_reports',
                `UPDATE content_reports SET target_user_id = NULL, target_name = ?, target_key = 'name:' || ? || '-' || id
                  WHERE target_user_id = ?`, DELETED_PLAYER_LABEL, S, id);
            // KEEP the suppression rows (a delete resurrects the score on next sync);
            // only null the actor.
            await anon('deleted_score_suppressions',
                'UPDATE deleted_score_suppressions SET deleted_by_user_id = NULL WHERE deleted_by_user_id = ?', id);
            // Same intent for the auto-posted-score tombstone (v2.156.0, ADR
            // 0024): KEEP the rows — deleting one would let the cabinet's next
            // replay resurrect the play — and only null the actor. `owner_key`
            // is deliberately left alone: it IS the match key, and blanking it
            // would switch the suppression off.
            await anon('auto_score_suppressions',
                'UPDATE auto_score_suppressions SET deleted_by_user_id = NULL WHERE deleted_by_user_id = ?', id);

            // --- DELETE-OUTRIGHT identity / session ---
            await del('user_profiles', 'DELETE FROM user_profiles WHERE discord_user_id = ?', id);
            await del('user_mappings', 'DELETE FROM user_mappings WHERE discord_user_id = ?', id);
            await del('user_preferences', 'DELETE FROM user_preferences WHERE discord_user_id = ?', id);
            // B32.5 - the Standings profile: country, state, birth decade.
            await del('player_attributes', 'DELETE FROM player_attributes WHERE user_id = ?', id);
            // Refresh tokens — MUST go so the account cannot re-authenticate.
            await del('sessions', 'DELETE FROM sessions WHERE discord_user_id = ?', id);
            // Browser push endpoints (S15) — device-identifying, must not outlive the account.
            await del('push_subscriptions', 'DELETE FROM push_subscriptions WHERE discord_user_id = ?', id);

            // --- DELETE-OUTRIGHT requests, reminders and saved settings (D23) ---
            for (const [table, owner] of [
                ['join_requests', 'user_id'],
                ['identity_claims', 'claimant_user_id'],
                ['tournament_entry_requests', 'user_id'],
                ['cooldown_override_requests', 'requester_user_id'],
            ] as const) {
                await del(table, `DELETE FROM ${table} WHERE ${owner} = ?`, id);
                await anon(table, `UPDATE ${table} SET resolved_by = NULL WHERE resolved_by = ?`, id);
            }
            for (const [table, owner] of [
                ['global_game_pins', 'discord_user_id'],
                ['style_profiles', 'owner_user_id'],
                ['atgames_event_joins', 'user_id'],
                ['rotation_nudges', 'discord_user_id'],
                ['queue_low_nudges', 'user_id'],
                ['engagement_reminders', 'user_id'],
                ['podium_sightings', 'user_id'],
            ] as const) {
                await del(table, `DELETE FROM ${table} WHERE ${owner} = ?`, id);
            }
            // An AtGames account still linked would go on crediting its next scores to
            // the deleted account. Google links stay (design contract 6).
            await del('user_identity_links',
                `DELETE FROM user_identity_links WHERE canonical_user_id = ? AND provider_user_id LIKE 'atgames:%'`, id);

            // --- DELETE-OUTRIGHT social ---
            await del('friendships',
                'DELETE FROM friendships WHERE user_id = ? OR friend_user_id = ?', id, id);
            // A comment the author soft-deleted (D6) is still theirs: it goes too, and
            // so do the words a report kept of any of their comments.
            await anon('comment_reports',
                `UPDATE comment_reports SET reported_body = NULL, reported_user_id = NULL
                  WHERE reported_user_id = ? OR comment_id IN (SELECT id FROM game_comments WHERE deleted_by = ?)`, id, id);
            await del('game_comments', 'DELETE FROM game_comments WHERE user_id = ? OR deleted_by = ?', id, id);
            await del('game_ratings', 'DELETE FROM game_ratings WHERE user_id = ?', id);
            await del('global_game_comments', 'DELETE FROM global_game_comments WHERE discord_user_id = ? OR deleted_by = ?', id, id);
            await del('global_game_ratings', 'DELETE FROM global_game_ratings WHERE discord_user_id = ?', id);
            // W140 - games kept private to this player alone.
            await del('witness_private_plays', 'DELETE FROM witness_private_plays WHERE canonical_user_id = ?', id);
            // C2 - table inventory (My Tables).
            await del('player_tables', 'DELETE FROM player_tables WHERE user_id = ?', id);
            // Frees the per-room first-claim display_name.
            await del('room_members', 'DELETE FROM room_members WHERE user_id = ?', id);

            // --- DELETE-OUTRIGHT privilege / ledger / feed ---
            // Capture the rooms this user administers BEFORE removing the rows so we
            // can flag any left with zero admins (non-blocking warning).
            const adminRooms = await db.all(
                'SELECT game_room_id FROM game_room_admins WHERE discord_user_id = ?', id);
            await del('game_room_admins', 'DELETE FROM game_room_admins WHERE discord_user_id = ?', id);
            for (const row of adminRooms) {
                const roomId = row.game_room_id as string;
                const remaining = await db.get(
                    'SELECT COUNT(*) AS c FROM game_room_admins WHERE game_room_id = ?', roomId);
                if ((remaining?.c ?? 0) === 0) roomsLeftAdminless.push(roomId);
            }
            // Guarded by STEP 0 — never the last super-admin.
            await del('super_admins', 'DELETE FROM super_admins WHERE discord_user_id = ?', id);
            // player_key = COALESCE(submitted_by_user_id, 'iscored:'||LOWER(handle)),
            // so a Discord user's fired-milestone rows are keyed on their discord id.
            await del('player_milestones_fired', 'DELETE FROM player_milestones_fired WHERE player_key = ?', id);
            await del('lobby_feed_events',
                'DELETE FROM lobby_feed_events WHERE player_id = ? OR target_user_id = ?', id, id);

            // G14 (ADR 0037) - the activity log's rows about or by this user
            // (it replaced room_events, whose best-effort JSON scrub lived here).
            await del('activity_log',
                'DELETE FROM activity_log WHERE canonical_user_id = ? OR actor_user_id = ?', id, id);
            await scrubDetails('activity_log', id);
            await scrubDetails('rotation_events', id);
        };

        // STEP 3 — the transaction. The logins are cut off last, so nothing they
        // got while it ran is good either.
        await db.exec('BEGIN');
        try {
            for (const login of logins) await renameIdHandles(login);
            for (const login of logins) await stripLogin(login);

            // --- BUST cached rankings (they embed player name + avatar) ---
            // Only when something actually changed: a true no-op re-run has no cached
            // identity to flush, keeping the operation idempotent. All four caches
            // self-recompute lazily on next read.
            if (rowsAnonymized + rowsDeleted > 0) {
                const c1 = await db.run('DELETE FROM leaderboard_cache');
                const c2 = await db.run('DELETE FROM global_leaderboard_cache');
                const c3 = await db.run('DELETE FROM ranking_groups_cache');
                const c4 = await db.run('DELETE FROM global_standings_cache');
                cachesBusted = (c1.changes || 0) + (c2.changes || 0) + (c3.changes || 0) + (c4.changes || 0);
            }

            await writeLoginCutoffs(db, logins);
            await db.exec('COMMIT');
        } catch (err) {
            await db.exec('ROLLBACK');
            throw err;
        }

        await loadLoginCutoffs(db);

        // POST-COMMIT — unlink proof-photo files best-effort. A failure here leaves
        // an unreferenced orphan on disk (acceptable) and never affects the DB.
        const photosDeleted = deleteScorePhotoFiles(photoUrls);
        await WitnessLogService.deleteFiles(logBundleIds);

        if (roomsLeftAdminless.length > 0) {
            logWarn(
                `Account deletion (${opts.actor}) for ${discordUserId} left ${roomsLeftAdminless.length} room(s) with zero admins: ${roomsLeftAdminless.join(', ')}`,
            );
        }

        logInfo(
            `Account ${discordUserId} anonymized (actor=${opts.actor}${opts.actorDiscordId ? `, by=${opts.actorDiscordId}` : ''}): ` +
            `${rowsAnonymized} anonymized, ${rowsDeleted} deleted, ${photosDeleted} photo(s) removed, ${cachesBusted} cache row(s) flushed`,
        );

        return {
            discordUserId,
            tablesAffected: Array.from(tablesAffected),
            rowsDeleted,
            rowsAnonymized,
            photosDeleted,
            logBundlesDeleted: logBundleIds.length,
            cachesBusted,
            roomsLeftAdminless,
        };
    }
}
