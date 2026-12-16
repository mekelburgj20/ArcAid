import type { getDatabase } from '../database/database.js';
import { logInfo } from '../utils/logger.js';

type Db = Awaited<ReturnType<typeof getDatabase>>;

/**
 * A54 - linking a Google login to a Discord account moves what is left once
 * `IdentityLinkService.createLink` has moved the account itself, the Witness
 * records (D30) and the pick flow (A53): words, ratings, My Tables, requests,
 * iScored names, the AtGames link, and who did what.
 *
 * A new column anywhere that holds a player id goes in a list here, or in the
 * allow-list of `account-link-coverage.test.ts` with the reason it stays.
 */

/** Both identity columns of every score table. No unique key on any of them. */
const SCORES = [
    ['submissions', 'discord_user_id'], ['submissions', 'submitted_by_user_id'],
    ['score_history', 'discord_user_id'], ['score_history', 'submitted_by_user_id'],
    ['community_scores', 'discord_user_id'], ['community_scores', 'submitted_by_user_id'],
    ['global_scores', 'player_id'], ['global_scores', 'submitted_by_user_id'],
] as const;

/** Moved as they are: no unique key holds the player. */
const PLAIN = [
    // Who they are elsewhere: an AtGames account they had linked to the Google
    // login. (Their iScored names move in `moveRecords`, which names them.)
    ['user_identity_links', 'canonical_user_id'],
    ['admin_invites', 'discord_user_id'], ['admin_invites', 'created_by'],
    // Their words. Both logins' comments stay.
    ['game_comments', 'user_id'], ['game_comments', 'deleted_by'],
    ['global_game_comments', 'discord_user_id'], ['global_game_comments', 'deleted_by'],
    // The room's feed and their trophies.
    ['lobby_feed_events', 'player_id'], ['lobby_feed_events', 'target_user_id'],
    ['player_achievements', 'discord_user_id'],
    ['tournaments', 'created_by_user_id'],
    ['scores', 'discord_user_id'],
    ['score_reports', 'reporter_discord_id'],
    ['comment_reports', 'reported_user_id'], ['content_reports', 'target_user_id'],
    ['merge_records', 'target_discord_user_id'],
    // What they did as an admin or a host.
    ['tournament_participants', 'added_by'], ['tournament_roster', 'added_by'],
    ['score_reports', 'resolved_by'], ['comment_reports', 'resolved_by'], ['content_reports', 'resolved_by'],
    ['game_feedback', 'resolved_by'], ['join_requests', 'resolved_by'], ['identity_claims', 'resolved_by'],
    ['tournament_entry_requests', 'resolved_by'], ['standings_appeals', 'decided_by'],
    ['user_bans', 'banned_by'], ['user_bans', 'lifted_by'], ['game_rooms', 'suspended_by'],
    ['merge_records', 'admin_discord_user_id'], ['merge_records', 'reversal_admin_id'],
    ['deleted_score_suppressions', 'deleted_by_user_id'],
    ['score_history', 'verified_by'], ['global_scores', 'deleted_by'],
    ['lobby_announcements', 'created_by'],
    ['game_name_reconciles', 'created_by'], ['game_name_reconciles', 'undone_by'],
    ['global_games', 'submitted_by'], ['global_games', 'submitted_by_user_id'], ['global_games', 'reviewed_by'],
] as const;

/** The player is part of a unique key and the row says nothing more: one of the two is enough. */
const KEYED = [
    ['player_tables', 'user_id'],
    ['global_game_pins', 'discord_user_id'],
    ['player_milestones_fired', 'player_key'],
    ['atgames_event_joins', 'user_id'],
] as const;

/** One open report per person and subject. The second one stays where it is: it is somebody's words. */
const OPEN_REPORTS = [
    ['comment_reports', 'reporter_discord_id'], ['content_reports', 'reporter_user_id'], ['game_feedback', 'reporter_discord_id'],
] as const;

/** One pending request per person and subject. `same` compares `o` with the table's own row. */
const REQUESTS = [
    { table: 'join_requests', person: 'user_id', same: 'o.game_room_id = join_requests.game_room_id' },
    { table: 'tournament_entry_requests', person: 'user_id', same: 'o.tournament_id = tournament_entry_requests.tournament_id' },
    { table: 'identity_claims', person: 'claimant_user_id', same: 'LOWER(o.iscored_username) = LOWER(identity_claims.iscored_username)' },
] as const;

/** One rating per person and key. `beats`: the Google login's row `o` is the one that counts. */
const RATINGS = [
    {
        table: 'global_game_ratings', person: 'discord_user_id',
        same: 'o.global_game_id = global_game_ratings.global_game_id AND o.platform = global_game_ratings.platform',
        beats: 'o.updated_at > global_game_ratings.updated_at',
    },
    {
        // A row with `moved_to` counts nowhere (its rating is the catalogue game's now).
        table: 'game_ratings', person: 'user_id',
        same: 'o.game_room_id = game_ratings.game_room_id AND o.game_name = game_ratings.game_name',
        beats: `CASE WHEN (o.moved_to IS NULL) = (game_ratings.moved_to IS NULL)
                     THEN o.updated_at > game_ratings.updated_at ELSE o.moved_to IS NULL END`,
    },
] as const;

export class PlayerAccountLinkService {
    /**
     * Every score of `from` is `to`'s. Runs on the caller's connection, inside
     * its transaction; a second run finds nothing.
     */
    static async moveScores(db: Db, from: string, to: string): Promise<number> {
        let moved = 0;
        for (const [table, column] of SCORES) {
            moved += (await db.run(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`, to, from)).changes ?? 0;
        }
        return moved;
    }

    /**
     * Everything else, with what the linked account already has deciding the
     * collisions. Call it AFTER the memberships and tournament places moved: a
     * request that they answer is closed here. `joined` counts the rows both
     * logins had, which are one now. `aliases` are the iScored names that moved:
     * the caller runs `IdentityAliasEffectsService.onAliasLinked` for each (a
     * migration need not: the effects already ran for the Google login, and
     * every row they touched has moved with it).
     */
    static async moveRecords(db: Db, from: string, to: string): Promise<{ moved: number; joined: number; aliases: string[] }> {
        let moved = 0;
        let joined = 0;
        const run = async (sql: string, ...params: unknown[]) => { moved += (await db.run(sql, ...params)).changes ?? 0; };
        const drop = async (sql: string, ...params: unknown[]) => { joined += (await db.run(sql, ...params)).changes ?? 0; };

        // The iScored names: the poller credits by them. `iscored_username` is
        // unique, so a name is only ever one person's and cannot collide.
        const aliases = (await db.all<Array<{ name: string }>>(
            'SELECT iscored_username AS name FROM user_mappings WHERE discord_user_id = ? ORDER BY iscored_username', from)).map(r => r.name);
        await run('UPDATE user_mappings SET discord_user_id = ? WHERE discord_user_id = ?', to, from);

        for (const [table, column] of PLAIN) await run(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`, to, from);

        // The newer opinion stands (ADR 0035), whichever login it came from.
        for (const { table, person, same, beats } of RATINGS) {
            await drop(`DELETE FROM ${table} WHERE ${person} = ? AND EXISTS (SELECT 1 FROM ${table} o WHERE o.${person} = ? AND ${same} AND ${beats})`, to, from);
            await run(`UPDATE OR IGNORE ${table} SET ${person} = ? WHERE ${person} = ?`, to, from);
            await drop(`DELETE FROM ${table} WHERE ${person} = ?`, from);
        }
        for (const [table, column] of KEYED) {
            await run(`UPDATE OR IGNORE ${table} SET ${column} = ? WHERE ${column} = ?`, to, from);
            await drop(`DELETE FROM ${table} WHERE ${column} = ?`, from);
        }
        for (const [table, column] of OPEN_REPORTS) await run(`UPDATE OR IGNORE ${table} SET ${column} = ? WHERE ${column} = ?`, to, from);

        // Asked under both: one request, waiting since the first. Answered ones are history and all stay.
        for (const { table, person, same } of REQUESTS) {
            const theirs = `SELECT o.requested_at FROM ${table} o WHERE o.${person} = ? AND o.status = 'pending' AND ${same}`;
            await db.run(
                `UPDATE ${table} SET requested_at = MIN(requested_at, (${theirs})) WHERE ${person} = ? AND status = 'pending' AND EXISTS (${theirs})`,
                from, to, from,
            );
            await drop(`DELETE FROM ${table} WHERE ${person} = ? AND status = 'pending' AND EXISTS (${theirs})`, from, to);
            await run(`UPDATE ${table} SET ${person} = ? WHERE ${person} = ?`, to, from);
        }
        // Asking for what the other login already had: they are in.
        await db.run(
            `UPDATE join_requests SET status = 'approved', resolved_at = datetime('now'), resolved_by = 'auto:link'
              WHERE user_id = ? AND status = 'pending' AND game_room_id IN (SELECT room_id FROM room_members WHERE user_id = ?)`, to, to);
        await db.run(
            `UPDATE tournament_entry_requests SET status = 'approved', resolved_at = datetime('now'), resolved_by = 'auto:link'
              WHERE user_id = ? AND status = 'pending' AND tournament_id IN (SELECT tournament_id FROM tournament_roster WHERE user_id = ?)`, to, to);

        moved += await moveStyleProfiles(db, from, to);

        // A finished event's result. Where both logins stand in it, it stays as
        // it was: one player cannot hold two places, and labels follow the link.
        await run(
            `UPDATE tournaments SET event_result = REPLACE(event_result, '"' || ? || '"', '"' || ? || '"')
              WHERE instr(event_result, '"' || ? || '"') > 0 AND instr(event_result, '"' || ? || '"') = 0`,
            from, to, from, to,
        );
        await run(
            `UPDATE activity_log SET details = REPLACE(REPLACE(details, '"' || ? || '"', '"' || ? || '"'), ':' || ? || '"', ':' || ? || '"')
              WHERE instr(details, '"' || ? || '"') > 0 OR instr(details, ':' || ? || '"') > 0`,
            from, to, from, to, from, from,
        );
        if (moved + joined > 0) logInfo(`Account link: ${moved} other records moved, ${joined} held under both logins joined.`);
        return { moved, joined, aliases };
    }
}

/**
 * Saved room looks. A name both logins used gets a number, so both stay; the
 * linked account's "default for all my rooms" stays the default.
 */
async function moveStyleProfiles(db: Db, from: string, to: string): Promise<number> {
    const theirs = await db.all<Array<{ id: string; name: string }>>(
        'SELECT id, name FROM style_profiles WHERE owner_user_id = ? ORDER BY created_at, id', from);
    if (theirs.length === 0) return 0;
    await db.run(
        `UPDATE style_profiles SET is_default = 0
          WHERE owner_user_id = ? AND EXISTS (SELECT 1 FROM style_profiles WHERE owner_user_id = ? AND is_default = 1)`, from, to);
    const held = await db.all<Array<{ name: string }>>('SELECT name FROM style_profiles WHERE owner_user_id IN (?, ?)', from, to);
    const mine = new Set((await db.all<Array<{ name: string }>>(
        'SELECT name FROM style_profiles WHERE owner_user_id = ?', to)).map(r => r.name.toLowerCase()));
    const taken = new Set(held.map(r => r.name.toLowerCase()));
    for (const { id, name } of theirs) {
        let next = name;
        if (mine.has(name.toLowerCase())) {
            for (let n = 2; taken.has(next.toLowerCase()); n++) next = `${name} (${n})`;
            taken.add(next.toLowerCase());
        }
        await db.run('UPDATE style_profiles SET owner_user_id = ?, name = ? WHERE id = ?', to, next, id);
    }
    return theirs.length;
}
