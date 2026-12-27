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

/**
 * C23.5.1: SQL condition that row `alias` once held the name bound to its one
 * `?`. Every rename keeps the old name in `dedup_aliases`
 * (`CatalogueNameService`, `GlobalGameService.update`), as does a merge, and
 * room games and scores keep the name they were saved under. A read of a
 * room's name asks this when no row holds the name today.
 */
export function formerlyNamedSql(alias: string): string {
    const list = `${alias}.dedup_aliases`;
    return `(${list} IS NOT NULL AND ${list} NOT IN ('', '[]') AND EXISTS (
                SELECT 1 FROM json_each(CASE WHEN json_valid(${list}) THEN ${list} ELSE '[]' END) former
                 WHERE former.type = 'text' AND LOWER(TRIM(former.value)) = LOWER(TRIM(?))))`;
}

/** `dedup_aliases` after a rename: the old name in, the new name out, exact spellings (case aside). */
export function withFormerName(aliases: string | null | undefined, oldName: string, newName: string): string {
    let list: string[] = [];
    try {
        const parsed: unknown = JSON.parse(aliases || '[]');
        if (Array.isArray(parsed)) list = parsed.filter((a): a is string => typeof a === 'string');
    } catch { /* unreadable aliases are replaced */ }
    const key = (n: string) => n.trim().toLowerCase();
    const kept = list.filter(a => key(a) !== key(newName));
    if (key(oldName) && key(oldName) !== key(newName) && !kept.some(a => key(a) === key(oldName))) kept.push(oldName);
    return JSON.stringify(kept);
}
