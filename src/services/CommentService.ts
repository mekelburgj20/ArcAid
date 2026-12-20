import { getDatabase } from '../database/database.js';
import { COMMENT_STANDS_SQL, visibleCommentSql } from '../utils/commentVisibility.js';
import { isProviderUserId } from '../utils/identityProvider.js';
import { looksLikeUserId, NEUTRAL_PLAYER_LABEL, resolveUserLabels } from './PlayerProfileResolver.js';

/**
 * C3 - which tips a room game page lists: the room's own (shared or not),
 * the Global page's (written there or shared from another room), or both.
 */
export type CommentScope = 'room' | 'global' | 'both';

/**
 * Where a tip on a room game page came from. `room`: written here, room only.
 * `shared`: written here and also on the Global page (one row shown, the
 * room's). `global`: written on the Global page or shared from another room.
 */
export type CommentOrigin = 'room' | 'shared' | 'global';

export interface RoomViewComment {
    id: number;
    origin: CommentOrigin;
    /** The author's id, for the route to mask (never sent as it is). */
    user_id: string;
    display_name: string;
    type: 'comment' | 'tip';
    body: string;
    created_at: string;
    edited_at: string | null;
    /** For `global` rows: the catalogue game, so the page can address the Global route. */
    global_game_id?: string;
}

export function normalizeCommentScope(raw: unknown): CommentScope {
    return raw === 'global' || raw === 'both' ? raw : 'room';
}

/**
 * The name a comment shows: its author's label (`resolveUserLabels`, the one
 * chain), else the name typed with it when that is not an id, else a neutral
 * label. Read time only; the row keeps what was typed.
 */
export async function withCommentLabels<T extends { display_name: string }>(
    rows: T[], authorOf: (row: T) => string | null | undefined,
): Promise<T[]> {
    const labels = await resolveUserLabels(rows.map(r => authorOf(r) ?? '').filter(Boolean));
    return rows.map(r => {
        const author = authorOf(r);
        const typed = (r.display_name ?? '').trim();
        const label = (author && labels[author])
            || (typed && !looksLikeUserId(typed) ? typed : NEUTRAL_PLAYER_LABEL);
        return { ...r, display_name: label };
    });
}

export class CommentService {
    /**
     * C3 - the catalogue game a new room tip by `userId` may be shared to, or
     * null (room only): a signed-in player's (never a guest's), on a room game
     * LINKED to a catalogue game (`linkedCatalogueGame`, the game page's rule).
     */
    static async shareTarget(gameRoomId: string, gameName: string, userId: string): Promise<string | null> {
        if (!isProviderUserId(userId)) return null;
        const { GameStatsScopeService } = await import('./GameStatsScopeService.js');
        return GameStatsScopeService.linkedCatalogueGame(gameRoomId, gameName);
    }

    /**
     * Add a comment or tip for a game. `shareGlobally` (C3) also writes it to
     * the Global page of the catalogue game the room game is linked to, linked
     * to this row (`global_game_comments.origin_comment_id`); a guest's, or one
     * on a game with no link, stays in the room (`global_comment_id` null).
     */
    static async addComment(
        gameRoomId: string,
        gameName: string,
        userId: string,
        displayName: string,
        type: 'comment' | 'tip',
        body: string,
        opts: { shareGlobally?: boolean } = {},
    ) {
        if (body.length > 500) throw new Error('Comment too long (max 500 characters)');
        const db = await getDatabase();
        const result = await db.run(
            `INSERT INTO game_comments (game_name, game_room_id, user_id, display_name, type, body)
             VALUES (?, ?, ?, ?, ?, ?)`,
            gameName, gameRoomId, userId, displayName, type, body
        );
        const id = result.lastID as number;
        let globalCommentId: number | null = null;
        if (opts.shareGlobally) {
            const globalGameId = await CommentService.shareTarget(gameRoomId, gameName, userId);
            if (globalGameId) {
                // The copy carries the room row's own time, so both read as one tip.
                const copy = await db.run(
                    `INSERT INTO global_game_comments
                        (global_game_id, discord_user_id, display_name, type, body, created_at, origin_comment_id)
                     SELECT ?, user_id, display_name, type, body, created_at, id FROM game_comments WHERE id = ?`,
                    globalGameId, id,
                );
                globalCommentId = (copy.lastID as number) ?? null;
            }
        }
        return {
            id,
            game_name: gameName,
            game_room_id: gameRoomId,
            user_id: userId,
            display_name: displayName,
            type,
            body,
            created_at: new Date().toISOString(),
            global_comment_id: globalCommentId,
        };
    }

    /**
     * Get comments/tips for a game, newest first.
     */
    static async getComments(
        gameRoomId: string,
        gameName: string,
        type?: 'comment' | 'tip',
        page = 1,
        limit = 50
    ) {
        const db = await getDatabase();
        const offset = (page - 1) * limit;
        const typeFilter = type ? 'AND type = ?' : '';
        const params = type
            ? [gameRoomId, gameName, type, limit, offset]
            : [gameRoomId, gameName, limit, offset];
        return db.all(`
            SELECT id, user_id, display_name, type, body, created_at, edited_at
            FROM game_comments
            WHERE game_room_id = ? AND LOWER(game_name) = LOWER(?)
              AND ${visibleCommentSql()}
            ${typeFilter}
            ORDER BY created_at DESC
            LIMIT ? OFFSET ?
        `, ...params);
    }

    /**
     * C3 - a room game page's tips: the room's own and the Global page's, each
     * tip once. A room tip that was shared is listed as the room's row
     * (`shared`); its Global copy is left out, also when a room ban hid the
     * room row. The rest of the Global page's tips (written there, or shared
     * from another room) are `global`. Global rows only when the room game is
     * linked to a catalogue game. Names through `withCommentLabels`.
     */
    static async getRoomView(
        gameRoomId: string,
        gameName: string,
        opts: { type?: 'comment' | 'tip'; scope?: CommentScope; limit?: number } = {},
    ): Promise<RoomViewComment[]> {
        const db = await getDatabase();
        const scope = opts.scope ?? 'room';
        const limit = opts.limit ?? 50;
        const typeSql = opts.type ? 'AND c.type = ?' : '';
        const typeArg = opts.type ? [opts.type] : [];

        const room = await db.all<Array<Omit<RoomViewComment, 'origin'> & { shared: number }>>(
            `SELECT c.id, c.user_id, c.display_name, c.type, c.body, c.created_at, c.edited_at,
                    EXISTS (SELECT 1 FROM global_game_comments g
                             WHERE g.origin_comment_id = c.id AND ${visibleCommentSql('g')}) AS shared
               FROM game_comments c
              WHERE c.game_room_id = ? AND LOWER(c.game_name) = LOWER(?)
                AND ${visibleCommentSql('c')} ${typeSql}
              ORDER BY c.created_at DESC, c.id DESC
              LIMIT ?`,
            gameRoomId, gameName, ...typeArg, limit,
        );
        const rows: RoomViewComment[] = room
            .map(({ shared, ...r }) => ({ ...r, origin: (shared ? 'shared' : 'room') as CommentOrigin }))
            .filter(r => scope !== 'global' || r.origin === 'shared');

        if (scope !== 'room') {
            const { GameStatsScopeService } = await import('./GameStatsScopeService.js');
            const globalGameId = await GameStatsScopeService.linkedCatalogueGame(gameRoomId, gameName);
            if (globalGameId) {
                const global = await db.all<Array<Omit<RoomViewComment, 'origin'>>>(
                    `SELECT c.id, c.discord_user_id AS user_id, c.display_name, c.type, c.body,
                            c.created_at, c.edited_at, c.global_game_id
                       FROM global_game_comments c
                      WHERE c.global_game_id = ? AND ${visibleCommentSql('c')} ${typeSql}
                        AND NOT EXISTS (SELECT 1 FROM game_comments oc
                                         WHERE oc.id = c.origin_comment_id
                                           AND oc.game_room_id = ? AND LOWER(oc.game_name) = LOWER(?))
                      ORDER BY c.created_at DESC, c.id DESC
                      LIMIT ?`,
                    globalGameId, ...typeArg, gameRoomId, gameName, limit,
                );
                rows.push(...global.map(r => ({ ...r, origin: 'global' as CommentOrigin })));
            }
        }
        rows.sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : b.id - a.id));
        return withCommentLabels(rows, r => r.user_id);
    }

    /**
     * Change a comment's text (author only, never an admin: the caller must
     * verify it). False when the comment is no longer shown. Its Global copy
     * (C3) takes the same words.
     */
    static async editComment(commentId: number, body: string): Promise<boolean> {
        const db = await getDatabase();
        const result = await db.run(
            `UPDATE game_comments SET body = ?, edited_at = datetime('now') WHERE id = ? AND ${visibleCommentSql()}`,
            body, commentId,
        );
        if ((result.changes ?? 0) === 0) return false;
        await db.run(
            `UPDATE global_game_comments SET body = ?, edited_at = datetime('now') WHERE origin_comment_id = ? AND ${COMMENT_STANDS_SQL}`,
            body, commentId,
        );
        return true;
    }

    /**
     * The author's own delete: nobody sees the comment again, the row stays
     * until its account is deleted (caller must verify authorization). Its
     * Global copy (C3) goes the same way.
     */
    static async softDeleteComment(commentId: number, deletedBy: string): Promise<void> {
        const db = await getDatabase();
        await db.run(
            `UPDATE game_comments SET deleted_at = datetime('now'), deleted_by = ? WHERE id = ? AND ${COMMENT_STANDS_SQL}`,
            deletedBy, commentId,
        );
        await db.run(
            `UPDATE global_game_comments SET deleted_at = datetime('now'), deleted_by = ? WHERE origin_comment_id = ? AND ${COMMENT_STANDS_SQL}`,
            deletedBy, commentId,
        );
    }

    /**
     * An admin's delete: the row goes for good (caller must verify
     * authorization). The author's own is `softDeleteComment`. Its Global copy
     * (C3) goes too: a room's admins moderate what came from their room.
     */
    static async deleteComment(commentId: number) {
        const db = await getDatabase();
        await db.run('DELETE FROM global_game_comments WHERE origin_comment_id = ?', commentId);
        await db.run('DELETE FROM game_comments WHERE id = ?', commentId);
    }

    /**
     * Get a single comment by ID (for authorization checks). One its author
     * deleted is not found.
     */
    static async getCommentById(commentId: number) {
        const db = await getDatabase();
        return db.get(`SELECT * FROM game_comments WHERE id = ? AND ${COMMENT_STANDS_SQL}`, commentId);
    }
}
