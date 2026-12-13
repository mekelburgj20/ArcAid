import { getDatabase } from '../database/database.js';
import { logError } from '../utils/logger.js';
import { trackBackground } from '../utils/backgroundTasks.js';
import { IdentityAutoLinkService } from './IdentityAutoLinkService.js';

export type RoomMemberSource = 'submission' | 'admin_invite' | 'claim' | 'backfill' | 'self_join';

export interface RoomForUser {
    roomId: string;
    name: string;
    slug: string;
    logoUrl: string | null;
    joinedAt: string;
    source: RoomMemberSource;
    lastActivityAt: string | null;
}

/** Which rooms are a user's: the ONE rule behind "Your rooms" and "My rooms". Binds the user id. */
const ROOMS_OF_USER_SQL = `FROM room_members rm
             JOIN game_rooms gr ON gr.id = rm.room_id
             WHERE rm.user_id = ? AND gr.suspended_at IS NULL`;

const SENTINEL_USER_IDS = new Set(['SYSTEM', 'COMMUNITY', 'ANON', '']);

export function isRealUserId(userId: string | null | undefined): userId is string {
    if (!userId || SENTINEL_USER_IDS.has(userId)) return false;
    // `iscored:<name>` is the sync poller's synthetic "nobody owns this row" id,
    // not an account — v2.125.2 stopped it reaching here (normalizeSubmitterUserId
    // returns null for it) and v2.127.0 folded away the rows it had already left
    // behind. This is the belt-and-braces so no future writer can recreate them.
    if (userId.toLowerCase().startsWith('iscored:')) return false;
    return true;
}

export class RoomMembershipService {
    /**
     * Idempotent upsert. No-op when userId is a sentinel (SYSTEM/COMMUNITY/ANON).
     * Existing rows are left alone — first source wins so 'admin_invite' isn't
     * downgraded to 'submission' on later score writes.
     */
    static async addMember(
        userId: string | null | undefined,
        roomId: string,
        source: RoomMemberSource,
    ): Promise<void> {
        if (!isRealUserId(userId)) return;
        if (!roomId) return;
        try {
            const db = await getDatabase();
            const res = await db.run(
                `INSERT OR IGNORE INTO room_members (user_id, room_id, joined_at, source)
                 VALUES (?, ?, datetime('now'), ?)`,
                userId, roomId, source
            );
            // Third auto-link trigger (2026-08-20): joining is the moment a room's
            // unclaimed iScored names become YOUR problem, and waiting for the next
            // login or the next synced score is an arbitrary delay.
            //
            // Gated on `res.changes` — INSERT OR IGNORE runs on every score submit
            // ('submission' source), and this must fire on membership CREATION, not
            // on every write that touches the row. Fire-and-forget via
            // trackBackground (v2.24.1 doctrine); a membership must never fail
            // because an identity lookup did.
            if (res?.changes) {
                trackBackground(IdentityAutoLinkService.autoLinkForUser(userId, { roomId })).catch(() => {});
            }
        } catch (err) {
            logError('RoomMembershipService.addMember', err);
        }
    }

    /**
     * Explicit "leave" (v2.38.0). Deletes only the room_members row — deliberately
     * does NOT touch game_room_admins. Admin/owner grants are a separate table;
     * an owner who leaves just drops the room from their "My Game Rooms" list,
     * they keep their admin rights and can still manage the room. Idempotent:
     * deleting a non-existent row is a no-op, not an error.
     */
    static async removeMember(userId: string, roomId: string): Promise<void> {
        const db = await getDatabase();
        await db.run(
            'DELETE FROM room_members WHERE user_id = ? AND room_id = ?',
            userId, roomId
        );
    }

    static async isMember(userId: string, roomId: string): Promise<boolean> {
        if (!isRealUserId(userId) || !roomId) return false;
        const db = await getDatabase();
        const row = await db.get(
            'SELECT 1 FROM room_members WHERE user_id = ? AND room_id = ? LIMIT 1',
            userId, roomId
        );
        return !!row;
    }

    /**
     * v2.100.0 (linked-identity role-sync fix) — IN-variant of `isMember` for
     * a set of candidate ids (a linked-identity expansion — see
     * `IdentityLinkService.expandCandidates`). A membership row may sit on
     * EITHER side of a Google<->Discord link (createLink re-keys
     * `room_members` for rooms only the non-canonical side belonged to, but a
     * row created directly against the presented id before a later link — or
     * any future write path that doesn't normalize — can still sit on either
     * side), so a single-id lookup at login/portal time can miss it.
     */
    static async isMemberAny(userIds: string[], roomId: string): Promise<boolean> {
        const realIds = userIds.filter(isRealUserId);
        if (realIds.length === 0 || !roomId) return false;
        const db = await getDatabase();
        const placeholders = realIds.map(() => '?').join(', ');
        const row = await db.get(
            `SELECT 1 FROM room_members WHERE room_id = ? AND user_id IN (${placeholders}) LIMIT 1`,
            roomId, ...realIds
        );
        return !!row;
    }

    /**
     * Rooms a user belongs to, ordered by most-recent activity. lastActivityAt is
     * the max of submissions.timestamp / community_scores.created_at scoped to the
     * (user, room) pair. Falls back to joined_at when the user has no scores yet
     * (e.g. backfilled admin who never submitted).
     *
     * m2 fix (S22 Phase 2 adversarial review) — excludes suspended rooms:
     * "My Rooms" must not surface a room the caller can't actually visit.
     * The membership row itself is left untouched (unsuspending restores it
     * to this list with no re-join needed).
     */
    static async listRoomsForUser(userId: string): Promise<RoomForUser[]> {
        if (!isRealUserId(userId)) return [];
        const db = await getDatabase();
        const rows = await db.all(
            `SELECT
                rm.room_id     AS roomId,
                rm.joined_at   AS joinedAt,
                rm.source      AS source,
                gr.name        AS name,
                gr.slug        AS slug,
                gr.logo_url    AS logoUrl,
                -- Latest-activity across submissions + community_scores. MAX() over
                -- a UNION ALL preserves NULL when both legs are empty (so the
                -- ORDER BY fallback to joined_at still fires). Timestamps are ISO,
                -- so lex and chronological ordering agree.
                (
                    SELECT MAX(ts) FROM (
                        SELECT MAX(s.timestamp) AS ts
                          FROM submissions s
                          JOIN games g ON g.id = s.game_id
                          JOIN tournaments t ON t.id = g.tournament_id
                         WHERE t.game_room_id = rm.room_id AND s.discord_user_id = rm.user_id
                        UNION ALL
                        SELECT MAX(cs.created_at) AS ts
                          FROM community_scores cs
                         WHERE cs.game_room_id = rm.room_id AND cs.discord_user_id = rm.user_id
                    )
                ) AS lastActivityAt
             ${ROOMS_OF_USER_SQL}
             ORDER BY COALESCE(lastActivityAt, joinedAt) DESC`,
            userId
        );
        return rows as RoomForUser[];
    }

    /**
     * The same rooms as `listRoomsForUser`, without the activity that list is
     * ordered by (its two score lookups per room are most of its cost): for a
     * read that only needs WHICH rooms are the user's (B40.3).
     */
    static async roomsOfUser(userId: string): Promise<Array<{ id: string; slug: string; name: string }>> {
        if (!isRealUserId(userId)) return [];
        const db = await getDatabase();
        return db.all(
            `SELECT gr.id, gr.slug, gr.name ${ROOMS_OF_USER_SQL} ORDER BY gr.name COLLATE NOCASE`,
            userId,
        );
    }
}
