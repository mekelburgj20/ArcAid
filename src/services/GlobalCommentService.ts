import { getDatabase } from '../database/database.js';
import { COMMENT_STANDS_SQL, visibleCommentSql } from '../utils/commentVisibility.js';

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
}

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
     * Enriches with avatar_hash from user_mappings for display.
     */
    static async getComments(
        globalGameId: string,
        type?: 'comment' | 'tip',
        page = 1,
        limit = 50
    ): Promise<GlobalComment[]> {
        const db = await getDatabase();
        const offset = (page - 1) * limit;
        const typeFilter = type ? 'AND gc.type = ?' : '';
        const params = type
            ? [globalGameId, type, limit, offset]
            : [globalGameId, limit, offset];
        return db.all(`
            SELECT gc.id, gc.global_game_id, gc.discord_user_id, gc.display_name,
                   gc.type, gc.body, gc.created_at, gc.edited_at,
                   um.avatar_hash
            FROM global_game_comments gc
            LEFT JOIN user_mappings um ON um.discord_user_id = gc.discord_user_id
            WHERE gc.global_game_id = ?
              AND ${visibleCommentSql('gc')}
            ${typeFilter}
            GROUP BY gc.id
            ORDER BY gc.created_at DESC
            LIMIT ? OFFSET ?
        `, ...params);
    }

    /**
     * Change a comment's text (author only, never an admin: the caller must
     * verify it). False when the comment is no longer shown.
     */
    static async editComment(commentId: number, body: string): Promise<boolean> {
        const db = await getDatabase();
        const result = await db.run(
            `UPDATE global_game_comments SET body = ?, edited_at = datetime('now') WHERE id = ? AND ${visibleCommentSql()}`,
            body, commentId,
        );
        return (result.changes ?? 0) > 0;
    }

    /** The author's own delete; see `CommentService.softDeleteComment`. */
    static async softDeleteComment(commentId: number, deletedBy: string): Promise<void> {
        const db = await getDatabase();
        await db.run(
            `UPDATE global_game_comments SET deleted_at = datetime('now'), deleted_by = ? WHERE id = ? AND ${COMMENT_STANDS_SQL}`,
            deletedBy, commentId,
        );
    }

    /**
     * An admin's delete: the row goes for good (caller must verify
     * authorization). The author's own is `softDeleteComment`.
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
