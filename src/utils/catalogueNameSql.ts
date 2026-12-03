/**
 * C23.4 (ADR 0053 decision 5): SQL condition that row `alias` is the ONLY
 * approved catalogue row of its name. A board or art read that falls back
 * from a game's link (`games.global_game_id`) to its name joins with this, so
 * a tied name joins nothing instead of whichever row SQLite returns first
 * (the catalogue health report lists those games).
 */
export function onlyRowOfItsNameSql(alias: string): string {
    return `NOT EXISTS (SELECT 1 FROM global_games gx_${alias}
                         WHERE LOWER(gx_${alias}.name) = LOWER(${alias}.name)
                           AND gx_${alias}.status = 'approved' AND gx_${alias}.id <> ${alias}.id)`;
}
