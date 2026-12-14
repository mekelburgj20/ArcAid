import { describe, it, expect, beforeEach } from 'vitest';
import { setupTestDb } from './helpers.js';
import { getDatabase } from '../database/database.js';
import { AccountDeletionService } from '../services/AccountDeletionService.js';

/**
 * D23 - every column that can name a person, against the MIGRATED schema.
 *
 * A column whose NAME looks like a user id is filled with a person's id, the
 * account is deleted, and the id must be gone from the whole database. So a new
 * `something_user_id` fails here until `AccountDeletionService` handles it, or
 * it is listed below with the reason it stays.
 *
 * Names, words and JSON cannot be proved that way (a name is not an id), so each
 * such column is listed with what happens to it. Not listed = failure.
 */

/** The id stays here ON PURPOSE. Each needs its reason. */
const KEPT: Record<string, string> = {
    'user_bans.discord_user_id': 'a ban must still bite when the person deletes and comes back',
    'audit_log.actor': 'the record of who did what, including the deletion itself',
    'audit_log.target_id': 'as above',
    'auto_score_suppressions.owner_key': 'the match key that stops a cabinet re-posting a deleted play (ADR 0024)',
    'user_identity_links.canonical_user_id': 'a ban on one login reaches the other through the link (D22)',
    'user_identity_links.provider_user_id': 'as above',
};

/** The name matches, but nobody's id is ever stored in it. */
const NOT_A_PERSON: Record<string, string> = {
    'attempt_pauses.ended_by': "'player' or 'cap'",
    'catalogue_records.placed_by': 'which import rule placed the row',
    'deleted_score_suppressions.iscored_username_lower': 'see WORDS',
    'global_games.ra_imported_by': 'the importer run',
    'player_aliases.old_username': 'iScored names, not tied to an account',
    'player_aliases.new_username': 'as above',
    'local_admins.username': 'a room password login, not an account',
    'witness_evidence.signed_by': "the game machine's signing key",
    'witness_devices.atgames_username': 'see WORDS',
    'witness_pair_requests.atgames_username': 'see WORDS',
};

/** A name, somebody's words, or JSON that can hold an id: what account deletion does with it. */
const WORDS: Record<string, string> = {
    // --- goes with the person's own row ---
    'friendships.friend_discord_username': 'deleted with the row',
    'game_comments.display_name': 'deleted with the row',
    'game_comments.body': 'deleted with the row',
    'global_game_comments.display_name': 'deleted with the row',
    'global_game_comments.body': 'deleted with the row',
    'identity_claims.iscored_username': 'deleted with the row',
    'room_members.display_name': 'deleted with the row',
    'style_profiles.settings': 'deleted with the row',
    'super_admins.username': 'deleted with the row',
    'user_mappings.iscored_username': 'deleted with the row',
    'user_preferences.notification_prefs': 'deleted with the row',
    'user_preferences.scoreboard_prefs': 'deleted with the row',
    'user_profiles.display_name': 'deleted with the row',
    'user_profiles.username': 'deleted with the row',
    'lobby_feed_events.metadata': 'deleted with the row',
    'attempts.note': 'deleted with the row',
    'attempts.players': 'deleted with the row (how many people played the game, a number)',
    'witness_private_plays.payload': 'deleted with the row',
    'witness_log_requests.shared_note': 'deleted with the row, and its file',
    'witness_log_requests.fail_reason': 'deleted with the row',
    'witness_pair_requests.atgames_username': 'deleted with the row',
    'activity_log.player_alias': 'deleted with the row',
    'global_leaderboard_cache.rankings': 'the cache is emptied',
    'global_standings_cache.players': 'the cache is emptied',
    'leaderboard_cache.rankings': 'the cache is emptied',
    'ranking_groups_cache.rankings': 'the cache is emptied',
    'lobby_feed_events.title': 'deleted with the row, as every event about them or sent to them',
    'lobby_feed_events.subtitle': 'deleted with the row',
    'user_profiles.email_local_part': 'deleted with the row',
    'activity_log.summary': 'deleted with the row',
    // --- rewritten ---
    'submissions.photo_url': 'cleared, and its file',
    'score_history.photo_url': 'cleared, and its file',
    'community_scores.photo_url': 'cleared, and its file',
    'global_scores.photo_url': 'cleared, and its file',
    'activity_log.details': "ids are replaced on rows about somebody else; the person's own rows go",
    'rotation_events.details': 'ids are replaced',
    'tournaments.event_result': 'ids are replaced',
    'admin_invites.display_name': '"Deleted player" on the invite they used',
    'anonymous_identities.server_nickname': 'DELETED-<row id> when it was merged into the account',
    'comment_reports.reported_body': 'cleared when the comment was theirs (D22)',
    'content_reports.target_name': '"Deleted player" on a report about them',
    'content_reports.target_key': 'DELETED-<row id> on a report about them',
    'standings_appeals.note': 'cleared',
    'standings_appeals.decision_reason': 'cleared',
    'witness_devices.atgames_username': 'cleared, or deleted with the device',
    // --- the score's handle: kept, "Deleted player <n>" when it was the account id (B33) ---
    'submissions.submitted_by_anonymous_name': 'cleared on their scores',
    'score_history.submitted_by_anonymous_name': 'cleared on their scores',
    'community_scores.submitted_by_anonymous_name': 'cleared on their scores',
    'global_scores.submitted_by_anonymous_name': 'cleared on their scores',
    // --- kept on purpose ---
    'audit_log.details': 'kept: the record of who did what',
    'user_bans.reason': 'kept: the ban stays',
    'comment_reports.reason': 'kept for the moderator, without who wrote it (D22)',
    'content_reports.reason': 'kept for the moderator, without who wrote it (D22)',
    'score_reports.reason': 'kept for the moderator, without who wrote it',
    'game_feedback.note': 'kept for the moderator, without who wrote it (D22)',
    'game_feedback.resolution_note': "kept: the operator's answer",
    'merge_records.reason': "kept: the admin's reason for the merge",
    'merge_records.score_ids_snapshot': 'kept: score ids, no people',
    'game_rooms.suspended_reason': 'kept: about the room',
    'anon_room_claims.display_name': 'kept: a guest name, not tied to an account',
    'deleted_score_suppressions.iscored_username_lower': 'kept: the match key that stops iScored re-posting a deleted score',
    'local_admins.display_name': 'a room password login, not an account',
    'submission_drafts.player_name': 'kept: no account on it, gone within minutes',
    'player_achievements.metadata': 'kept: the score',
    'audit_log.ip_address': 'kept: the record of who did what',
    'submission_drafts.photo_path': 'as above',
    'submission_drafts.target_json': 'as above',
    'comment_reports.resolution': "kept: the moderator's answer",
    'content_reports.resolution': "kept: the moderator's answer",
    'score_reports.resolution': "kept: the moderator's answer",
    'game_feedback.resolution': "kept: the operator's answer",
    'game_feedback.suggested_value': 'kept: a fact about a game, without who wrote it (D22)',
    // --- not about people ---
    'lobby_announcements.title': "the room's announcement",
    'lobby_announcements.body': "the room's announcement",
    'community_shelf_items.title': "the room's link",
    'maintenance_runs.summary': 'what a job did',
    'sync_logs.summary': 'what an import did',
    'ra_games.title': 'a game',
    'ra_games.normalized_title': 'a game',
    'game_room_game_library.display_name': 'a game',
    'games.display_name': 'a game',
    'games.notes': 'a room note on a game',
    'global_games.display_name': 'a game',
    'global_games.players': 'how many can play',
    'run_recap_posts.reason': 'why a recap was not posted',
    'signing_keys.note': 'a key',
    'style_catalogue.notes': 'a style',
    'witness_app_releases.notes': 'a release',
    'witness_evidence.reasons': 'rule names',
    'witness_evidence.signature_reason': 'a code',
    'standings_appeals.reasons': 'rule names',
    'witness_play_moves.reason': 'why a move failed or ran out, our words',
};

const ID_LIKE = /user_id|discord_id|_by$|player_id|player_key|owner|actor|picker_discord|nominee|claimant|reporter|canonical|default_player|username|^target_id$/;
const WORDS_LIKE = /(^|_)(body|notes?|reasons?|display_name|nickname|anonymous_name|player_name|target_name|target_key|player_alias|details|metadata|snapshot|event_result|rankings|players|payload|prefs|summary|title|subtitle|resolution|suggested_value|target_json|photo_url|photo_path|ip_address|email\w*)$|friend_discord_username|atgames_username|iscored_username_lower|^style_profiles.settings$/;
/** Usernames that are somebody's chosen name, never an id, live in WORDS. */
const isIdColumn = (key: string) => ID_LIKE.test(key.split('.')[1]!) && !(key in NOT_A_PERSON) && !(key in WORDS);
const isWordsColumn = (key: string) => WORDS_LIKE.test(key.split('.')[1]!) || WORDS_LIKE.test(key);

interface Column { table: string; name: string; type: string; notnull: number; dflt_value: string | null; pk: number }

async function schema(): Promise<Column[]> {
    const db = await getDatabase();
    const tables = await db.all<Array<{ name: string }>>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`);
    const out: Column[] = [];
    for (const { name } of tables) {
        for (const c of await db.all<Array<Omit<Column, 'table'>>>(`PRAGMA table_info("${name}")`)) out.push({ ...c, table: name });
    }
    return out;
}

/** One row per id-like column, holding `id` there and nothing else of note. */
async function seedEverywhere(columns: Column[], ids: string[]): Promise<string[]> {
    const db = await getDatabase();
    await db.exec('PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON;');
    let n = 0;
    const seeded: string[] = [];
    for (const target of columns.filter(c => isIdColumn(`${c.table}.${c.name}`))) {
        for (const id of ids) {
            const cols = columns.filter(c => c.table === target.table
                && (c === target || (c.notnull && c.dflt_value === null) || (c.pk && !/INT/i.test(c.type))));
            const values = cols.map(c => {
                n++;
                if (c === target) return id;
                return /INT|REAL|NUM/i.test(c.type) ? 900_000 + n : `x${n}`;
            });
            await db.run(
                `INSERT INTO "${target.table}" (${cols.map(c => `"${c.name}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
                ...values);
        }
        seeded.push(`${target.table}.${target.name}`);
    }
    await db.exec('PRAGMA ignore_check_constraints = OFF; PRAGMA foreign_keys = ON;');
    return seeded;
}

/** Every column that still holds any of `ids`, anywhere in its text. */
async function whereFound(columns: Column[], ids: string[]): Promise<string[]> {
    const db = await getDatabase();
    const found: string[] = [];
    for (const c of columns) {
        const hit = await db.get(
            `SELECT 1 FROM "${c.table}" WHERE ${ids.map(() => `instr(LOWER(CAST("${c.name}" AS TEXT)), ?) > 0`).join(' OR ')} LIMIT 1`,
            ...ids.map(i => i.toLowerCase()));
        if (hit) found.push(`${c.table}.${c.name}`);
    }
    return found;
}

describe('account deletion covers every column that can name a person (D23)', () => {
    const ME = '424242424242424242';
    const GOOGLE = 'google:d23sub';
    let columns: Column[];

    beforeEach(async () => {
        await setupTestDb();
        columns = await schema();
    });

    it('an id anywhere in the schema is gone afterwards, unless it is kept on purpose', async () => {
        const db = await getDatabase();
        // The first link makes GOOGLE a login of ME, so both are deleted together.
        await db.run('INSERT INTO user_identity_links (provider_user_id, canonical_user_id) VALUES (?, ?)', GOOGLE, ME);
        await db.run(`INSERT INTO super_admins (discord_user_id) VALUES ('another-super-admin')`);
        const own = columns.filter(c => c.table !== 'user_identity_links');
        const seeded = await seedEverywhere(own, [ME, GOOGLE]);
        // The pattern really finds them (and did not quietly stop matching).
        expect(seeded.length).toBeGreaterThan(120);
        for (const known of ['witness_devices.canonical_user_id', 'attempts.canonical_user_id', 'global_game_pins.discord_user_id', 'score_history.verified_by']) {
            expect(seeded).toContain(known);
        }

        await AccountDeletionService.anonymizeUser(ME, { actor: 'self' });

        const found = await whereFound(columns, [ME, GOOGLE]);
        expect(found.filter(k => k in KEPT).sort(), 'what is kept on purpose really is kept').toEqual(Object.keys(KEPT).sort());
        const left = found.filter(k => !(k in KEPT));
        expect(left, 'these columns still hold a deleted person\'s id: handle them in AccountDeletionService, or list them in KEPT with the reason').toEqual([]);

        const again = await AccountDeletionService.anonymizeUser(ME, { actor: 'self' });
        expect(again.rowsDeleted + again.rowsAnonymized).toBe(0);
    });

    it('what is kept for a short while on purpose names nobody (D24)', async () => {
        const db = await getDatabase();
        const OTHER = '515151515151515151';
        await db.run(
            `INSERT INTO witness_devices (atgames_unique_id, canonical_user_id, token_hash, default_player) VALUES ('cab', ?, 'h', ?)`, OTHER, ME);
        // Every column of the two tables that can be filled, filled, on a device that stays.
        for (const user of [OTHER, ME]) {
            await db.run(
                `INSERT INTO witness_device_players (device_id, canonical_user_id, role, slot, added_by, target_room_id, target_tournament_id, cabinet_screens)
                 VALUES ('cab', ?, 'owner', ?, ?, 'their-room', 'their-tournament', 'their-screens')`, user, `slot-${user}`.slice(0, 8), ME);
        }
        await db.run(`INSERT INTO witness_play_sessions (device_id, canonical_user_id, started_by) VALUES ('cab', ?, ?)`, ME, ME);

        await AccountDeletionService.anonymizeUser(ME, { actor: 'self' });

        expect(await whereFound(columns, [ME])).toEqual([]);
        // When somebody who is gone was playing here: 8 days (`GONE_KEEP_DAYS`).
        const gone = expect.stringMatching(/^DELETED-/);
        expect(await db.all('SELECT canonical_user_id, started_by, started_via FROM witness_play_sessions ORDER BY started_via')).toEqual([
            { canonical_user_id: gone, started_by: null, started_via: 'default' },
            { canonical_user_id: gone, started_by: null, started_via: 'web' },
        ]);
        expect(await db.get(`SELECT canonical_user_id, role, added_by, target_room_id, target_tournament_id, cabinet_screens
                                FROM witness_device_players WHERE removed_at IS NOT NULL`)).toEqual({
            canonical_user_id: gone, role: 'player', added_by: null, target_room_id: null, target_tournament_id: null, cabinet_screens: null,
        });
        // When the account was deleted, under a hash: 25 hours.
        expect(await db.all('SELECT * FROM login_cutoffs')).toEqual([
            { login_hash: expect.stringMatching(/^[0-9a-f]{64}$/), cutoff_ms: expect.any(Number) }]);
    });

    it('every name, free text or JSON column says what happens to it', () => {
        const unlisted = columns.map(c => `${c.table}.${c.name}`)
            .filter(k => isWordsColumn(k) && !(k in WORDS) && !(k in NOT_A_PERSON));
        expect(unlisted, 'say in WORDS what account deletion does with these').toEqual([]);
    });

    it('the lists name only columns that exist', () => {
        const real = new Set(columns.map(c => `${c.table}.${c.name}`));
        const stale = [...Object.keys(KEPT), ...Object.keys(NOT_A_PERSON), ...Object.keys(WORDS)].filter(k => !real.has(k));
        expect(stale).toEqual([]);
    });

    it('a new column or table that looks like a user id fails until it is handled', async () => {
        const db = await getDatabase();
        await db.exec('CREATE TABLE d23_new_thing (id INTEGER PRIMARY KEY, winner_user_id TEXT)');
        columns = await schema();
        await seedEverywhere(columns.filter(c => c.table === 'd23_new_thing'), [ME]);
        await AccountDeletionService.anonymizeUser(ME, { actor: 'self' });
        expect(await whereFound(columns, [ME])).toEqual(['d23_new_thing.winner_user_id']);
    });
});
