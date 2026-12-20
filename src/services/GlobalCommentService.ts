import { getDatabase } from '../database/database.js';
import { COMMENT_STANDS_SQL, visibleCommentSql } from '../utils/commentVisibility.js';
import { withCommentLabels } from './CommentService.js';

export interface GlobalComment {
    id: number;
    global_game_id: string;
    discord_user_id: string;
    display_name: string;
    type: 'comment' | 'tip';
    body: string;
    created_at: string;
    edited_at?: string | null;
    hidden_at?: string | null;
    avatar_hash?: string | null;
    /** C3 - the room tip this is the Global copy of, or null (written on the Global page). */
    origin_comment_id?: number | null;
}

/**
 * C3 - where a Global tip came from, as a Global page may say it: null when
 * it was written there; `room` null when the room may not be named (an
 * `approval` room, invisible to non-members, or a suspended one).
 */
export interface GlobalCommentOrigin {
    room: { name: string; slug: string } | null;
}

export type GlobalCommentView = GlobalComment & { origin: GlobalCommentOrigin | null };

export class GlobalCommentService {
    /**
     * Add a comment or tip for a global game.
     */
    static async addComment(
        globalGameId: string,
        discordUserId: string,
        displayName: string,
        type: 'comment' | 'tip',
        body: string
    ): Promise<GlobalComment> {
        if (body.length > 500) throw new Error('Comment too long (max 500 characters)');
        const db = await getDatabase();
        const result = await db.run(
            `INSERT INTO global_game_comments (global_game_id, discord_user_id, display_name, type, body)
             VALUES (?, ?, ?, ?, ?)`,
            globalGameId, discordUserId, displayName, type, body
        );
        return {
            id: result.lastID!,
            global_game_id: globalGameId,
            discord_user_id: discordUserId,
            display_name: displayName,
            type,
            body,
            created_at: new Date().toISOString(),
        };
    }

    /**
     * Get comments/tips for a global game, newest first.
     * Enriches with avatar_hash from user_mappings for display. Names through
     * `withCommentLabels` (the label chain). C3: a tip shared from a room says
     * which (`origin`), never naming an `approval` or suspended room.
     */
    static async getComments(
        globalGameId: string,
        type?: 'comment' | 'tip',
        page = 1,
        limit = 50
    ): Promise<GlobalCommentView[]> {
        const db = await getDatabase();
        const offset = (page - 1) * limit;
        const typeFilter = type ? 'AND gc.type = ?' : '';
        const params = type
            ? [globalGameId, type, limit, offset]
            : [globalGameId, limit, offset];
        const rows = await db.all<Array<GlobalComment & {
            origin_room_id: string | null; origin_room_name: string | null; origin_room_slug: string | null;
            origin_room_suspended: string | null;
        }>>(`
            SELECT gc.id, gc.global_game_id, gc.discord_user_id, gc.display_name,
                   gc.type, gc.body, gc.created_at, gc.edited_at, gc.origin_comment_id,
                   MAX(um.avatar_hash) AS avatar_hash,
                   gr.id AS origin_room_id, gr.name AS origin_room_name, gr.slug AS origin_room_slug,
                   gr.suspended_at AS origin_room_suspended
            FROM global_game_comments gc
            LEFT JOIN user_mappings um ON um.discord_user_id = gc.discord_user_id
            LEFT JOIN game_comments oc ON oc.id = gc.origin_comment_id
            LEFT JOIN game_rooms gr ON gr.id = oc.game_room_id
            WHERE gc.global_game_id = ?
              AND ${visibleCommentSql('gc')}
            ${typeFilter}
            GROUP BY gc.id
            ORDER BY gc.created_at DESC
            LIMIT ? OFFSET ?
        `, ...params);

        const roomIds = [...new Set(rows.map(r => r.origin_room_id).filter((id): id is string => !!id))];
        const { GameRoomSettingsService } = await import('./GameRoomSettingsService.js');
        const settings = await GameRoomSettingsService.getManyForRooms(roomIds, ['JOIN_POLICY']);
        const named = (r: typeof rows[number]): boolean =>
            !!r.origin_room_id && !r.origin_room_suspended
            && settings.get(r.origin_room_id)?.JOIN_POLICY !== 'approval';

        // Only what the page shows: never the room's id or its comment's id.
        const views: GlobalCommentView[] = rows.map(r => ({
            id: r.id,
            global_game_id: r.global_game_id,
            discord_user_id: r.discord_user_id,
            display_name: r.display_name,
            type: r.type,
            body: r.body,
            created_at: r.created_at,
            edited_at: r.edited_at,
            avatar_hash: r.avatar_hash,
            origin: r.origin_comment_id == null ? null
                : { room: named(r) ? { name: r.origin_room_name ?? '', slug: r.origin_room_slug ?? '' } : null },
        }));
        return withCommentLabels(views, r => r.discord_user_id);
    }

    /**
     * Change a comment's text (author only, never an admin: the caller must
     * verify it). False when the comment is no longer shown. A copy of a room
     * tip (C3) changes the room's too: the author edits one tip.
     */
    static async editComment(commentId: number, body: string): Promise<boolean> {
        const db = await getDatabase();
        const result = await db.run(
            `UPDATE global_game_comments SET body = ?, edited_at = datetime('now') WHERE id = ? AND ${visibleCommentSql()}`,
            body, commentId,
        );
        if ((result.changes ?? 0) === 0) return false;
        await db.run(
            `UPDATE game_comments SET body = ?, edited_at = datetime('now')
              WHERE id = (SELECT origin_comment_id FROM global_game_comments WHERE id = ?) AND ${COMMENT_STANDS_SQL}`,
            body, commentId,
        );
        return true;
    }

    /**
     * The author's own delete; see `CommentService.softDeleteComment`. A copy
     * of a room tip (C3) takes the room's with it: the author deletes one tip.
     */
    static async softDeleteComment(commentId: number, deletedBy: string): Promise<void> {
        const db = await getDatabase();
        await db.run(
            `UPDATE global_game_comments SET deleted_at = datetime('now'), deleted_by = ? WHERE id = ? AND ${COMMENT_STANDS_SQL}`,
            deletedBy, commentId,
        );
        await db.run(
            `UPDATE game_comments SET deleted_at = datetime('now'), deleted_by = ?
              WHERE id = (SELECT origin_comment_id FROM global_game_comments WHERE id = ?) AND ${COMMENT_STANDS_SQL}`,
            deletedBy, commentId,
        );
    }

    /**
     * An admin's delete: the row goes for good (caller must verify
     * authorization). The author's own is `softDeleteComment`. A super admin
     * removing a copy of a room tip (C3) leaves the room's own: that is the
     * room's to moderate.
     */
    static async deleteComment(commentId: number): Promise<void> {
        const db = await getDatabase();
        await db.run('DELETE FROM global_game_comments WHERE id = ?', commentId);
    }

    /**
     * Get a single comment by ID (for authorization checks). One its author
     * deleted is not found.
     */
    static async getCommentById(commentId: number): Promise<GlobalComment | undefined> {
        const db = await getDatabase();
        return db.get(`SELECT * FROM global_game_comments WHERE id = ? AND ${COMMENT_STANDS_SQL}`, commentId);
    }
}
