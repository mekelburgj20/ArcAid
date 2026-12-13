import { getDatabase } from '../database/database.js';
import { v4 as uuidv4 } from 'uuid';
import { IdentityLinkService } from './IdentityLinkService.js';

export interface Friend {
    id: string;
    friend_user_id: string;
    friend_discord_username: string | null;
    iscored_username: string | null;
    /** v2.8.0: friend's chosen global display name (from user_profiles). */
    display_name: string | null;
    avatar_hash: string | null;
    /** v2.35.0: full avatar URL for Google-identified friends (see lib/avatar.ts). */
    avatar_url: string | null;
    status: string;
    created_at: string;
}

/**
 * ## Which id a follow holds (B32.1)
 *
 * `friendships` stores the two accounts' ids AS THEY WERE when Follow was
 * pressed: a Discord snowflake, or `google:<sub>` for a player who has only ever
 * signed in with Google. Linking Google and Discord later re-keys scores and
 * profiles to the snowflake (`IdentityLinkService.createLink`) but not this
 * table, so either side of an old row can be a Google id whose player is now
 * known by their snowflake. Every read and write here therefore resolves both
 * sides: the ids handed out are canonical, and a row is found under any of the
 * person's ids.
 */
export class FriendsService {
    /**
     * Add a friend by Discord username. Resolves to their discord_user_id
     * via user_mappings.
     */
    static async addFriend(userId: string, friendDiscordUsername: string): Promise<{ friendUserId: string }> {
        const db = await getDatabase();

        // Try to find user by Discord username in user_mappings
        // The friend must already exist in the system (have submitted a score or logged in)
        const mapping = await db.get(
            'SELECT discord_user_id FROM user_mappings WHERE LOWER(iscored_username) = LOWER(?)',
            friendDiscordUsername
        );

        let friendUserId: string;
        if (mapping?.discord_user_id) {
            friendUserId = mapping.discord_user_id;
        } else {
            // Try resolving via Discord API
            const { resolveDiscordUserId } = await import('../utils/discord.js');
            const resolved = await resolveDiscordUserId(friendDiscordUsername);
            if (!resolved) {
                // Unlinked-player affordances (ROADMAP, S14 field-testing follow-up),
                // part (b) — distinguish "no such player anywhere" from "this name
                // belongs to a real player who just hasn't linked Discord yet", the
                // same distinction the enhanced-stats resolvers can make (they fall
                // back from user_mappings to room_members). This endpoint has no room
                // scope, so the existence check spans any room's nickname claim plus
                // any score ever submitted under the name — lookup-only, no writes.
                const exists = await db.get(
                    `SELECT 1 AS found FROM room_members WHERE LOWER(display_name) = LOWER(?)
                     UNION
                     SELECT 1 AS found FROM submissions WHERE LOWER(iscored_username) = LOWER(?)
                     LIMIT 1`,
                    friendDiscordUsername, friendDiscordUsername
                );
                if (exists) {
                    const err: Error & { code?: string } = new Error(
                        `${friendDiscordUsername} exists but hasn't linked a Discord account yet — they can't be followed until they log in and link.`
                    );
                    err.code = 'PLAYER_UNLINKED';
                    throw err;
                }
                throw new Error(`No player found by that name "${friendDiscordUsername}"`);
            }
            friendUserId = resolved;
        }

        userId = await IdentityLinkService.resolveCanonical(userId);
        friendUserId = await IdentityLinkService.resolveCanonical(friendUserId);
        if (friendUserId === userId) {
            throw new Error('Cannot add yourself as a friend');
        }

        const id = uuidv4();
        await db.run(
            `INSERT INTO friendships (id, user_id, friend_user_id, friend_discord_username)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(user_id, friend_user_id) DO UPDATE SET status = 'active'`,
            id, userId, friendUserId, friendDiscordUsername
        );

        return { friendUserId };
    }

    /**
     * Add a friend by account id (Discord snowflake or `google:<sub>`) directly (no username lookup).
     * The target must already be a known user in the system — either they
     * have a `user_profiles` row (created on first Discord login) or at
     * least one `user_mappings` alias (created on first score sync/submit), or
     * a score on the Global Scoreboard (where the Follow button is, B32.1).
     */
    static async addFriendById(userId: string, friendUserId: string): Promise<{ friendUserId: string }> {
        userId = await IdentityLinkService.resolveCanonical(userId);
        friendUserId = await IdentityLinkService.resolveCanonical(friendUserId);
        if (friendUserId === userId) {
            throw new Error('Cannot add yourself as a friend');
        }

        const db = await getDatabase();

        const known = await db.get(
            `SELECT 1 AS found FROM user_profiles WHERE discord_user_id = ?
             UNION
             SELECT 1 AS found FROM user_mappings WHERE discord_user_id = ?
             UNION
             SELECT 1 AS found FROM global_scores WHERE submitted_by_user_id = ?
             LIMIT 1`,
            friendUserId, friendUserId, friendUserId
        );
        if (!known) {
            throw new Error('Could not find that player');
        }

        // Resolve a display name for the friend_discord_username cache column:
        // the friend's chosen global display name first, else (v2.162.2) their
        // login username, else any iScored alias they hold, else null (caller
        // falls back further at render time) — the shared id-keyed label rule.
        const profile = await db.get('SELECT display_name, username FROM user_profiles WHERE discord_user_id = ?', friendUserId);
        let friendDisplayName: string | null = profile?.display_name || profile?.username || null;
        if (!friendDisplayName) {
            const alias = await db.get(
                'SELECT iscored_username FROM user_mappings WHERE discord_user_id = ? ORDER BY created_at, rowid LIMIT 1',
                friendUserId
            );
            friendDisplayName = alias?.iscored_username ?? null;
        }

        const id = uuidv4();
        await db.run(
            `INSERT INTO friendships (id, user_id, friend_user_id, friend_discord_username)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(user_id, friend_user_id) DO UPDATE SET status = 'active'`,
            id, userId, friendUserId, friendDisplayName
        );

        return { friendUserId };
    }

    /** Unfollow. Removes the row under any id either player has been known by. */
    static async removeFriend(userId: string, friendUserId: string): Promise<void> {
        const db = await getDatabase();
        await db.run(
            `DELETE FROM friendships
              WHERE user_id IN (SELECT value FROM json_each(?))
                AND friend_user_id IN (SELECT value FROM json_each(?))`,
            JSON.stringify(await IdentityLinkService.expandCandidatesMany([userId])),
            JSON.stringify(await IdentityLinkService.expandCandidatesMany([friendUserId])),
        );
    }

    /** The players this viewer follows, one row each, `friend_user_id` canonical. */
    static async getFriends(userId: string): Promise<Friend[]> {
        const db = await getDatabase();
        // m.iscored_username may be one of several aliases; use MIN as a stable
        // representative (one row per friend Discord ID). avatar_hash + display_name
        // come from user_profiles (single-row per Discord ID, no ambiguity).
        const rows: Friend[] = await db.all(`
            SELECT f.id, f.friend_user_id, f.friend_discord_username, f.status, f.created_at,
                   MIN(m.iscored_username) AS iscored_username,
                   up.avatar_hash, up.avatar_url, up.display_name
            FROM (
                SELECT fr.id, COALESCE(l.canonical_user_id, fr.friend_user_id) AS friend_user_id,
                       fr.friend_discord_username, fr.status, fr.created_at
                FROM friendships fr
                LEFT JOIN user_identity_links l ON l.provider_user_id = fr.friend_user_id
                WHERE fr.user_id IN (SELECT value FROM json_each(?)) AND fr.status = 'active'
            ) f
            LEFT JOIN user_mappings m ON m.discord_user_id = f.friend_user_id
            LEFT JOIN user_profiles up ON up.discord_user_id = f.friend_user_id
            GROUP BY f.id, f.friend_user_id, f.friend_discord_username, f.status, f.created_at, up.avatar_hash, up.avatar_url, up.display_name
            ORDER BY f.created_at DESC
        `, JSON.stringify(await IdentityLinkService.expandCandidatesMany([userId])));
        // Followed once under each id, or their own two logins following each
        // other: one person is one row, and nobody is their own friend.
        const seen = new Set<string>([await IdentityLinkService.resolveCanonical(userId)]);
        return rows.filter(r => !seen.has(r.friend_user_id) && Boolean(seen.add(r.friend_user_id)));
    }

    /** Fast lookup: the canonical ids of everyone this viewer follows. */
    static async getFriendIds(userId: string): Promise<string[]> {
        return FriendsService.otherSide('user_id', 'friend_user_id', userId);
    }

    /**
     * The Friends slice of a board (B32.1): the viewer and everyone they follow,
     * as every id any of them may have on a score row.
     */
    static async getFriendCircle(userId: string): Promise<string[]> {
        return IdentityLinkService.expandCandidatesMany([userId, ...await FriendsService.getFriendIds(userId)]);
    }

    /** Reverse lookup: who has this user as a friend? Canonical ids. */
    static async getPlayersWhoFriended(userId: string): Promise<string[]> {
        return FriendsService.otherSide('friend_user_id', 'user_id', userId);
    }

    private static async otherSide(
        mine: 'user_id' | 'friend_user_id', theirs: 'user_id' | 'friend_user_id', userId: string,
    ): Promise<string[]> {
        const db = await getDatabase();
        const ids = await IdentityLinkService.expandCandidatesMany([userId]);
        const rows = await db.all(
            `SELECT DISTINCT COALESCE(l.canonical_user_id, f.${theirs}) AS id
               FROM friendships f
               LEFT JOIN user_identity_links l ON l.provider_user_id = f.${theirs}
              WHERE f.${mine} IN (SELECT value FROM json_each(?)) AND f.status = 'active'`,
            JSON.stringify(ids),
        );
        return rows.map((r: any) => r.id as string).filter(id => !ids.includes(id));
    }
}
