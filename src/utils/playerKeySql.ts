/**
 * THE player key of a `score_history` row (A52, owner ruling 2026-12-14):
 * who a board, a recap or a stats page counts a score as.
 *
 *   - a row with an account (`submitted_by_user_id`) is that account;
 *   - an UNLINKED AtGames row (`source = 'atgames'`, no account, the synthetic
 *     `atgames:<id>` in `discord_user_id`) is its AtGames account: the account
 *     it is linked to in `user_identity_links` if a link exists now, else
 *     `atgames:<id>` itself. Never its name: an AtGames name can equal a room
 *     player's name, and identity is a link, never a name match;
 *   - anything else is the legacy name key: the account its name is linked to
 *     in `user_mappings` (only when the caller joins it), else
 *     `'iscored:' || LOWER(name)`.
 *
 * An unlinked AtGames player therefore shows apart from a room player of the
 * same name until they link the account (accepted, owner 2026-12-14); once
 * linked, their AtGames scores and their other scores are one player.
 *
 * `alias` is the `score_history` alias ('' for bare columns). `mappingAlias` is
 * the alias of a `LEFT JOIN user_mappings` the query already has (omit it for
 * the two-leg key). The key is never rendered and never stored in
 * `submitted_by_user_id` (`normalizeSubmitterUserId`).
 */
export function playerKeySql(alias = 'sh', mappingAlias?: string): string {
    const c = alias ? `${alias}.` : '';
    const mapped = mappingAlias ? `${mappingAlias}.discord_user_id, ` : '';
    return `(CASE WHEN ${unlinkedAtGamesRowSql(alias)}
                 THEN COALESCE((SELECT agl.canonical_user_id FROM user_identity_links agl
                                 WHERE agl.provider_user_id = ${c}discord_user_id), ${c}discord_user_id)
                 ELSE COALESCE(${c}submitted_by_user_id, ${mapped}'iscored:' || LOWER(${c}iscored_username)) END)`;
}

/**
 * A row `playerKeySql` keys on its AtGames account rather than on a name: an
 * AtGames score with no account on the row and the synthetic `atgames:<id>`.
 */
export function unlinkedAtGamesRowSql(alias = 'sh'): string {
    const c = alias ? `${alias}.` : '';
    return `(${c}source = 'atgames' AND ${c}submitted_by_user_id IS NULL AND ${c}discord_user_id LIKE 'atgames:%')`;
}
