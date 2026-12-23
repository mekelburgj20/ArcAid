/**
 * B1 (ADR 0054) - one play that counts in several tournaments is stored as one
 * `score_history` row per tournament, linked: every row but the first holds
 * `same_play_of` = the first row's id. That set of rows is the play's FAMILY.
 *
 * Each row is rightly on its own tournament's board. A reader that counts a
 * player's plays across tournaments (times played, number of scores, an average,
 * a list of plays, a feed) must count a family ONCE, through these fragments.
 * Never `same_play_of IS NULL` alone: when the first row has gone (a card's
 * "wipe player from game"), the rows left would vanish from the count with it.
 */

/** How close a hand double-submit into another tournament must be to link as one play (`ScoreHistoryService.log`). */
export const SAME_PLAY_AUTO_LINK_SEC = 10 * 60;

/** SQL: the family key of the `score_history` row under `sh` (the same for every row of one play). */
export function samePlayKeySql(sh = 'sh'): string {
    return `COALESCE(${sh}.same_play_of, ${sh}.id)`;
}

/** SQL: count plays, a family once (`COUNT(DISTINCT key)`). */
export function countPlaysSql(sh = 'sh'): string {
    return `COUNT(DISTINCT ${samePlayKeySql(sh)})`;
}

/**
 * SQL predicate: the row under `sh` is the family's first row still there (the
 * lowest id that is not hidden). Every row of no family passes. For a list, a
 * SUM or an AVG over plays.
 */
export function firstOfPlaySql(sh = 'sh'): string {
    return `(${sh}.same_play_of IS NULL OR NOT EXISTS (
        SELECT 1 FROM score_history same_play
        WHERE (same_play.id = ${sh}.same_play_of OR same_play.same_play_of = ${sh}.same_play_of)
          AND same_play.id < ${sh}.id AND same_play.orphaned_at IS NULL))`;
}
