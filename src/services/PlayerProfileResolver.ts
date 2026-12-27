import { getDatabase } from '../database/database.js';
import { logError } from '../utils/logger.js';
import { isDeletedUserId } from '../utils/identityProvider.js';

/**
 * Read-time display resolution for leaderboard rows — v2.74.0 (S24.1).
 *
 * ## Why this exists
 *
 * `leaderboard_cache` and `global_leaderboard_cache` used to bake
 * `display_name` / `avatar_hash` straight into their cached JSON, which made a
 * profile edit a CACHE-CORRECTNESS problem: renaming yourself or changing your
 * avatar had to `invalidateAll()` (a whole-table DELETE of every room's
 * leaderboard), and the very next page load serially recalculated every game in
 * the room. Worse, the avatar path only nuked `LeaderboardService` — the Global
 * Scoreboard kept serving the OLD avatar forever, because nothing ever
 * invalidated `global_leaderboard_cache` on an avatar change.
 *
 * The fix is structural rather than "add one more invalidate call": the caches
 * now store IDENTITY-STABLE rows only (`submitted_by_user_id`, the raw per-row
 * discord id, `iscored_username`, score, provenance) and names/avatars are
 * joined on at READ time. A rename is then visible on the next read with no
 * invalidation at all, and it cannot go stale on one surface but not another,
 * because every surface resolves through this one helper.
 *
 * ## Why two batched queries rather than a SQL JOIN
 *
 * The read paths that consume the caches read JSON blobs, not rows, so there is
 * nothing to LEFT JOIN against without materialising a temp table. Two `IN (...)`
 * lookups over de-duplicated key sets reproduce the documented join EXACTLY
 * (see CLAUDE.md, "Display-name resolution in BE leaderboard queries") while
 * costing two round-trips for a WHOLE PAGE — where the pre-S24 code paid a join
 * per recalculated game.
 *
 * The resolution rule mirrored here, leg for leg:
 *   1. `user_mappings` resolves an `iscored:*` synthetic id to a real Discord
 *      user via `iscored_username` (case-insensitive). Only consulted when the
 *      row's raw id IS a synthetic — a real Discord id on the row is never
 *      re-resolved through someone's alias.
 *   2. `user_profiles` is keyed on `COALESCE(submitted_by_user_id,
 *      um.discord_user_id)`. Deliberately NOT on the raw per-row discord id: an
 *      unattributed row carrying a bare Discord id has never picked up a
 *      profile, and starting now would change what renders.
 *   3. The DISPLAYED id is `COALESCE(submitted_by_user_id, um.discord_user_id,
 *      raw)` — one leg wider than the profile key, exactly as before.
 */

/** The identity columns a cached/queried score row must carry. */
export interface ProfileIdentityKey {
    /** `score_history.submitted_by_user_id` / `global_scores.submitted_by_user_id`. */
    submitted_by_user_id?: string | null;
    /** The row's own discord id — may be an `iscored:*` synthetic or a sentinel. */
    discord_user_id?: string | null;
    iscored_username?: string | null;
}

/** What a resolved identity renders as. */
export interface ResolvedProfile {
    /** `COALESCE(submitted_by_user_id, user_mappings.discord_user_id, raw)`. */
    discord_user_id: string;
    display_name: string | null;
    /**
     * v2.162.2 — the account's login username (`user_profiles.username`).
     * Score-row surfaces keep rendering `display_name ?? iscored_username`;
     * id-keyed surfaces use it as the second leg of `labelForProfile`.
     */
    username: string | null;
    avatar_hash: string | null;
    /**
     * v2.74.0 — full avatar URL (Google-linked users). `PlayerAvatar` prefers
     * it over `avatar_hash`; closes the ROADMAP "Google avatars never render on
     * leaderboards" line.
     */
    avatar_url: string | null;
}

/** A raw user id or synthetic identity that must never be drawn as a name. */
export function looksLikeUserId(value: string | null | undefined): boolean {
    const v = (value ?? '').trim();
    return /^\d{15,22}$/.test(v) || /^(iscored|atgames|anon|google|system|discord):/i.test(v);
}

/** The name of an id account deletion left behind (D23). */
export const DELETED_PLAYER_LABEL = 'Deleted player';

/** The handle inside an `iscored:<handle>` key (what a deleted player's event entry becomes, D23), else null. */
export function handleOfKey(id: string): string | null {
    return id.startsWith('iscored:') ? id.slice('iscored:'.length) || null : null;
}

/** What a player with no usable name renders as (owner ruling 2026-10-18: never a raw id). */
export const NEUTRAL_PLAYER_LABEL = 'A player';

/**
 * The name a score row renders when `display_name` is empty and the stored
 * `iscored_username` may itself be an id (a Witness play by a linked account
 * with no profile name stored the id as the alias, B33). Returns the first
 * usable candidate, else `A player`. Read-time only; the row keeps its alias
 * because it is a key.
 */
export function presentableName(...candidates: Array<string | null | undefined>): string {
    for (const c of candidates) {
        const name = (c ?? '').trim();
        if (name && !looksLikeUserId(name)) return name;
    }
    return NEUTRAL_PLAYER_LABEL;
}

/** `iscored:<name>` — the sync poller's synthetic "nobody owns this row" id. */
function isSynthetic(id: string | null | undefined): boolean {
    return !!id && id.toLowerCase().startsWith('iscored:');
}

/**
 * The row's real owner id, or null. `submitted_by_user_id` wins, but a
 * synthetic value there (rows written before v2.125.2 stored the poller's
 * `iscored:*` id in this column; the cache still carries them) counts as
 * absent — such a row is resolved through `user_mappings` like any other
 * unowned sync row, so a player who links AFTER their scores synced still
 * gets their name + avatar.
 */
function ownerId(row: ProfileIdentityKey): string | null {
    const sub = row.submitted_by_user_id;
    return sub && !isSynthetic(sub) ? sub : null;
}

function isSyntheticRow(row: ProfileIdentityKey): boolean {
    return isSynthetic(row.discord_user_id) || isSynthetic(row.submitted_by_user_id);
}

/**
 * A55: an id `resolveProfiles` returned that is still an AtGames account is an
 * account nobody linked. The FE shows such a player as plain text, never a link.
 */
export function isUnlinkedAtGamesId(resolvedId: string | null | undefined): boolean {
    return !!resolvedId && resolvedId.toLowerCase().startsWith('atgames:');
}

/**
 * Resolve display identity for a batch of score rows. The returned array is
 * INDEX-ALIGNED with `rows`.
 *
 * Costs at most three queries regardless of batch size (the third only when a
 * row is an AtGames score with no account on it), and zero when the batch
 * needs no lookup.
 */
export async function resolveProfiles(
    rows: ReadonlyArray<ProfileIdentityKey>,
): Promise<ResolvedProfile[]> {
    if (rows.length === 0) return [];

    const db = await getDatabase();

    // Leg 1 — user_mappings, only for rows whose raw id is an `iscored:*`
    // synthetic. Matches the LEFT JOIN's `discord_user_id LIKE 'iscored:%'`
    // guard; without it a COMMUNITY/ANON row could borrow a real user's profile
    // just because the typed name collides with someone's alias.
    const aliasNeedles = new Set<string>();
    for (const row of rows) {
        const uname = row.iscored_username;
        if (isSyntheticRow(row) && uname) aliasNeedles.add(uname.toLowerCase());
    }
    const mappedIdByAlias = new Map<string, string>();
    if (aliasNeedles.size > 0) {
        const list = [...aliasNeedles];
        const ph = list.map(() => '?').join(',');
        const mappingRows = await db.all(
            `SELECT iscored_username, discord_user_id FROM user_mappings
             WHERE LOWER(iscored_username) IN (${ph})`,
            ...list,
        );
        for (const m of mappingRows) {
            mappedIdByAlias.set(String(m.iscored_username).toLowerCase(), m.discord_user_id);
        }
    }

    // Leg 1b (A52) — an AtGames row with no account on it belongs to the
    // account its `atgames:<id>` is linked to NOW, if any (a score of a
    // concluded event, which the link's claim leaves alone, still shows as its
    // player once they link). Unlinked, it stays its AtGames name.
    const linkedAtGames = new Map<string, string>();
    const atgamesIds = [...new Set(rows
        .filter(row => !ownerId(row) && (row.discord_user_id ?? '').toLowerCase().startsWith('atgames:'))
        .map(row => row.discord_user_id!))];
    if (atgamesIds.length > 0) {
        const links = await db.all(
            `SELECT provider_user_id, canonical_user_id FROM user_identity_links
              WHERE provider_user_id IN (${atgamesIds.map(() => '?').join(',')})`,
            ...atgamesIds,
        );
        for (const l of links) linkedAtGames.set(l.provider_user_id, l.canonical_user_id);
    }

    // Leg 2 — user_profiles, keyed on the profile key computed above.
    const profileKeys = new Set<string>();
    const perRow: Array<{ displayedId: string; profileKey: string | null }> = [];
    for (const row of rows) {
        const raw = row.discord_user_id ?? '';
        const uname = row.iscored_username;
        const mapped = (isSyntheticRow(row) && uname)
            ? mappedIdByAlias.get(uname.toLowerCase()) ?? null
            : null;
        const owner = ownerId(row) ?? linkedAtGames.get(raw) ?? null;
        const profileKey = owner ?? mapped ?? null;
        if (profileKey) profileKeys.add(profileKey);
        perRow.push({
            displayedId: owner ?? mapped ?? raw,
            profileKey,
        });
    }

    const profileById = new Map<string, { display_name: string | null; username: string | null; avatar_hash: string | null; avatar_url: string | null }>();
    if (profileKeys.size > 0) {
        const list = [...profileKeys];
        const ph = list.map(() => '?').join(',');
        const profileRows = await db.all(
            `SELECT discord_user_id, display_name, username, avatar_hash, avatar_url
             FROM user_profiles WHERE discord_user_id IN (${ph})`,
            ...list,
        );
        for (const p of profileRows) {
            profileById.set(p.discord_user_id, {
                display_name: p.display_name ?? null,
                username: p.username ?? null,
                avatar_hash: p.avatar_hash ?? null,
                avatar_url: p.avatar_url ?? null,
            });
        }
    }

    return perRow.map(({ displayedId, profileKey }, idx) => {
        const profile = profileKey ? profileById.get(profileKey) : undefined;
        const rowName = rows[idx]?.iscored_username;
        // B33: a row whose alias is itself an id and whose profile has no
        // display name gets the account's login name, else a neutral label.
        const displayName = profile?.display_name
            || (looksLikeUserId(rowName) ? presentableName(profile?.username) : null);
        return {
            discord_user_id: displayedId,
            display_name: displayName || null,
            username: profile?.username || null,
            avatar_hash: profile?.avatar_hash || null,
            avatar_url: profile?.avatar_url || null,
        };
    });
}

/**
 * The label an id-keyed surface renders for a profile: `display_name`, else
 * the login `username`, else null (the caller then tries an alias, and only
 * as the LAST resort the raw id). v2.162.2.
 */
export function labelForProfile(
    p: { display_name?: string | null; username?: string | null } | null | undefined,
): string | null {
    if (!p) return null;
    return p.display_name || p.username || null;
}

/**
 * THE label rule for anything that renders a player from a bare user id
 * (voters, participants, members, pickers, reporters, rotation-log actors) —
 * as opposed to a score row, which already carries `iscored_username`.
 * v2.162.2, extracted from `RotationAuditService.resolveNames`.
 *
 *   `user_profiles.display_name` → `user_profiles.username` → the EARLIEST
 *   `user_mappings.iscored_username` (`ORDER BY created_at ASC`).
 *
 * Ids with none of the three are ABSENT from the map — the caller falls back
 * to the raw id, and only then. Empty ids and `system:`/`iscored:` sentinels
 * are skipped. Two batched queries at most. Never throws: a lookup failure is
 * logged and whatever resolved so far is returned, because a raw id is
 * strictly better than a 500.
 */
export async function resolveUserLabels(ids: Iterable<string>): Promise<Record<string, string>> {
    const set = new Set<string>();
    const names: Record<string, string> = {};
    for (const v of ids) {
        if (typeof v !== 'string' || !v.trim()) continue;
        // D23 - what account deletion leaves behind has a name on every surface.
        if (isDeletedUserId(v)) { names[v] = DELETED_PLAYER_LABEL; continue; }
        const lower = v.toLowerCase();
        if (lower.startsWith('system:') || lower.startsWith('iscored:')) continue;
        set.add(v);
    }
    if (set.size === 0) return names;

    try {
        const db = await getDatabase();
        const list = [...set];
        const placeholders = list.map(() => '?').join(',');
        const profiles = await db.all(
            `SELECT discord_user_id, display_name, username FROM user_profiles
              WHERE discord_user_id IN (${placeholders})`,
            ...list,
        ) as Array<{ discord_user_id: string; display_name: string | null; username: string | null }>;
        for (const p of profiles) {
            const label = labelForProfile(p);
            if (label) names[p.discord_user_id] = label;
        }
        const unresolved = list.filter((id) => !names[id]);
        if (unresolved.length) {
            const ph = unresolved.map(() => '?').join(',');
            // Earliest alias wins (TournamentEngine.labelForPlayer's ORDER BY).
            const aliases = await db.all(
                `SELECT discord_user_id, iscored_username FROM user_mappings
                  WHERE discord_user_id IN (${ph})
                  ORDER BY created_at ASC`,
                ...unresolved,
            ) as Array<{ discord_user_id: string; iscored_username: string }>;
            for (const a of aliases) {
                if (!names[a.discord_user_id] && a.iscored_username) names[a.discord_user_id] = a.iscored_username;
            }
        }
        // A Google login that was linked has no profile of its own any more; a
        // row that still holds it belongs to the linked account (A53).
        const logins = unresolved.filter(id => !names[id] && id.startsWith('google:'));
        if (logins.length) {
            const links = await db.all(
                `SELECT provider_user_id, canonical_user_id FROM user_identity_links
                  WHERE provider_user_id IN (${logins.map(() => '?').join(',')})`,
                ...logins,
            ) as Array<{ provider_user_id: string; canonical_user_id: string }>;
            const accounts = links.length ? await resolveUserLabels(links.map(l => l.canonical_user_id)) : {};
            for (const l of links) {
                const label = accounts[l.canonical_user_id];
                if (label) names[l.provider_user_id] = label;
            }
        }
    } catch (err) {
        logError('resolveUserLabels failed (rendering raw ids):', err);
    }
    return names;
}

/** B46: report rows with the name of the admin who resolved each (null when nothing names them). */
export async function withResolverNames<T extends { resolved_by: string | null }>(
    rows: T[],
): Promise<Array<T & { resolved_by_name: string | null }>> {
    const names = await resolveUserLabels(rows.map(r => r.resolved_by ?? ''));
    return rows.map(r => ({ ...r, resolved_by_name: (r.resolved_by && names[r.resolved_by]) || null }));
}
