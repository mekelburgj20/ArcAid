/**
 * D6 - the ONE answer to "may anyone still see this comment or tip?", for
 * `game_comments` and `global_game_comments` alike. Every reader of either
 * table uses one of these; a query without one shows a deleted comment.
 *
 * `hidden_at` is a ban's hide (a lifted ban takes it back); `deleted_at` is
 * its author's own delete, which nothing takes back.
 */

/** SQL: not deleted by its author. For counts of rows that still stand. */
export const COMMENT_STANDS_SQL = 'deleted_at IS NULL';

/** SQL: shown on a page. `alias` is the comments table's alias in the query. */
export function visibleCommentSql(alias = ''): string {
    const p = alias ? `${alias}.` : '';
    return `(${p}hidden_at IS NULL AND ${p}deleted_at IS NULL)`;
}
