import type { getDatabase } from '../database/database.js';
import { logInfo } from '../utils/logger.js';

type Db = Awaited<ReturnType<typeof getDatabase>>;

/**
 * A53 - linking a Google login to a Discord account moves the whole pick flow
 * to it: queued picks, an open pick, "If I win next", requests for a cooldown
 * exception, poll votes, what the pick reminders already sent, and the names
 * in the rotation log.
 *
 * A new column in one of these tables that holds a player id goes in a list
 * here (`picks-follow-link.test.ts` reads the schema and fails until it does).
 */

/** Moved as they are: no unique key holds the player. */
const PLAIN = [
    // Every status: the open pick and the runs they picked, not only the queue.
    ['games', 'picker_discord_id'],
    ['picker_dispositions', 'nominee_discord_id'],
    ['cooldown_override_requests', 'requester_user_id'], ['cooldown_override_requests', 'resolved_by'],
    ['rotation_events', 'queue_owner'],
] as const;

/** The player is part of a unique key: where both have a row, the linked account's stays. */
const KEYED = [
    ['picker_dispositions', 'discord_user_id'],
    ['rotation_nudges', 'discord_user_id'],
    ['queue_low_nudges', 'user_id'],
    ['engagement_reminders', 'user_id'],
    ['podium_sightings', 'user_id'],
] as const;

interface QueuedRow { id: string; name: string; global_game_id: string | null }

export class PickAccountLinkService {
    /**
     * Move everything from `from` (a Google login) to `to` (the account it is
     * linked to). Runs on the caller's connection, inside its transaction; a
     * second run finds nothing. `joined` counts the picks both logins had
     * queued, which are one pick now.
     */
    static async movePicks(db: Db, from: string, to: string): Promise<{ moved: number; joined: number }> {
        let moved = 0;
        const run = async (sql: string, ...params: unknown[]) => { moved += (await db.run(sql, ...params)).changes ?? 0; };

        const joined = await joinQueues(db, from, to);
        await joinVotes(db, from, to);
        await db.run(
            `UPDATE podium_sightings SET last_on_podium_at = MAX(last_on_podium_at, (
                    SELECT p.last_on_podium_at FROM podium_sightings p WHERE p.game_id = podium_sightings.game_id AND p.user_id = ?))
              WHERE user_id = ? AND game_id IN (SELECT game_id FROM podium_sightings WHERE user_id = ?)`,
            from, to, from,
        );
        for (const [table, column] of PLAIN) await run(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`, to, from);
        for (const [table, column] of KEYED) {
            await run(`UPDATE OR IGNORE ${table} SET ${column} = ? WHERE ${column} = ?`, to, from);
            await db.run(`DELETE FROM ${table} WHERE ${column} = ?`, from);
        }
        // "Give my pick to my other login" is keeping it.
        await db.run('DELETE FROM picker_dispositions WHERE discord_user_id = ? AND nominee_discord_id = ?', to, to);

        await run(
            `UPDATE rotation_events SET actor = REPLACE(actor, ?, ?) WHERE actor IN (?, 'player:' || ?, 'admin:' || ?)`,
            from, to, from, from, from,
        );
        await run(
            `UPDATE rotation_events SET details = REPLACE(REPLACE(details, '"' || ? || '"', '"' || ? || '"'), ':' || ? || '"', ':' || ? || '"')
              WHERE instr(details, ? || '"') > 0`,
            from, to, from, to, from,
        );
        if (moved + joined > 0) logInfo(`Account link: ${moved} pick records moved, ${joined} picks queued under both logins joined.`);
        return { moved, joined };
    }
}

/**
 * Two queues for one tournament become one: the linked account's picks in their
 * order, then the other login's in theirs. Nothing is dropped to fit
 * `PICK_QUEUE_MAX`: a queue over it stays whole and takes no new pick until it
 * is under the limit again. Two open picks are two wins, so both stay.
 */
async function joinQueues(db: Db, from: string, to: string): Promise<number> {
    const queue = (tournamentId: string, player: string) => db.all<QueuedRow[]>(
        `SELECT id, name, global_game_id FROM games
          WHERE tournament_id = ? AND status = 'QUEUED' AND name != '[Pending Pick]' AND picker_discord_id = ?
          ORDER BY queue_order ASC, rowid ASC`,
        tournamentId, player,
    );
    const tournaments = await db.all<Array<{ id: string }>>(
        `SELECT DISTINCT tournament_id AS id FROM games
          WHERE status = 'QUEUED' AND name != '[Pending Pick]' AND picker_discord_id = ? AND tournament_id IS NOT NULL`,
        from,
    );
    let joined = 0;
    for (const { id: tournamentId } of tournaments) {
        const mine = await queue(tournamentId, to);
        const order = mine.map(r => r.id);
        for (const pick of await queue(tournamentId, from)) {
            // The queue's own rule for "the same game" (`checkPickQueueEligibility`).
            const twin = mine.find(r => r.name.toLowerCase() === pick.name.toLowerCase()
                && (!r.global_game_id || !pick.global_game_id || r.global_game_id === pick.global_game_id));
            if (twin && await joinPicks(db, twin, pick)) joined++;
            else order.push(pick.id);
        }
        for (const [i, id] of order.entries()) await db.run('UPDATE games SET queue_order = ? WHERE id = ?', i + 1, id);
    }
    return joined;
}

/**
 * The same game queued under both logins: `keep` stays in its place, with what
 * only `gone` had (a hold, an admin's "allow once", the chosen table, its
 * requests). False when scores point at `gone`: then both stay.
 */
async function joinPicks(db: Db, keep: QueuedRow, gone: QueuedRow): Promise<boolean> {
    for (const table of ['submissions', 'scores', 'score_history']) {
        if (await db.get(`SELECT 1 FROM ${table} WHERE game_id = ? LIMIT 1`, gone.id)) return false;
    }
    await db.run(
        `UPDATE games SET
            queue_held_at = COALESCE(MIN(games.queue_held_at, g.queue_held_at), games.queue_held_at, g.queue_held_at),
            cooldown_override_granted_at = COALESCE(games.cooldown_override_granted_at, g.cooldown_override_granted_at),
            queue_wait_chosen = MAX(games.queue_wait_chosen, g.queue_wait_chosen),
            global_game_id = COALESCE(games.global_game_id, g.global_game_id),
            picked_vps_table_id = COALESCE(games.picked_vps_table_id, g.picked_vps_table_id)
           FROM (SELECT * FROM games WHERE id = ?) AS g
          WHERE games.id = ?`,
        gone.id, keep.id,
    );
    // One pending request per pick: a second one is left with no pick, and
    // `CooldownOverrideService.settle` closes it and its Discord post.
    await db.run(
        `UPDATE cooldown_override_requests SET game_id = NULL
          WHERE game_id = ? AND status = 'pending'
            AND EXISTS (SELECT 1 FROM cooldown_override_requests WHERE game_id = ? AND status = 'pending')`,
        gone.id, keep.id,
    );
    await db.run('UPDATE cooldown_override_requests SET game_id = ?, game_name = ? WHERE game_id = ?', keep.id, keep.name, gone.id);
    await db.run('DELETE FROM leaderboard_cache WHERE game_id = ?', gone.id);
    await db.run('DELETE FROM games WHERE id = ?', gone.id);
    return true;
}

/**
 * One vote per person. In an open poll with a vote from each login, the rules
 * of voting decide: a vote here beats a Discord one, then the later one counts.
 * A decided poll keeps its count, so there the second vote stays where it is
 * (`resolveUserLabels` still names it).
 */
async function joinVotes(db: Db, from: string, to: string): Promise<void> {
    const OPEN = `poll_id IN (SELECT id FROM season_polls WHERE status = 'open')`;
    await db.run(
        `DELETE FROM season_poll_votes WHERE user_id = ? AND ${OPEN} AND EXISTS (
            SELECT 1 FROM season_poll_votes o WHERE o.poll_id = season_poll_votes.poll_id AND o.user_id = ?
               AND o.source = 'web' AND (season_poll_votes.source != 'web' OR o.voted_at > season_poll_votes.voted_at))`,
        to, from,
    );
    await db.run('UPDATE OR IGNORE season_poll_votes SET user_id = ? WHERE user_id = ?', to, from);
    await db.run(`DELETE FROM season_poll_votes WHERE user_id = ? AND ${OPEN}`, from);
}
