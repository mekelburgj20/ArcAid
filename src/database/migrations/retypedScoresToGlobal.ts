import crypto from 'crypto';
import type { Database } from 'sqlite';
import { isProviderUserId } from '../../utils/identityProvider.js';
import { normalizeGameName } from '../../utils/catalogueUtils.js';
import { logInfo } from '../../utils/logger.js';

/** v2.324.5 (B49) reached production at about 10:00 UTC; a score typed since cannot have the fault. */
const FIXED_AT = '2026-12-14 12:00:00';
/** "Deleted and posted again within minutes" (B53). A later one is logged, never put back. */
const WITHIN_MINUTES = 30;

interface Retyped {
    id: number; game_room_id: string; game_id: string | null; game_name: string; name: string; user_id: string;
    score: number; created_at: string; global_game_id: string | null; tournament_id: string | null;
    game_link: string | null;
}
interface Copy { id: string; global_game_id: string; exclude_from_global: number; deleted_at: string | null; since: number; minutes: number }

/**
 * Migration 275 (B53, owner 2026-12-26): scores typed again within minutes of
 * being deleted, before v2.324.5. The fan-out then took the DELETED Global copy
 * for the new score's own and wrote none (B49).
 *
 * The sign of that fault, all of it on one row: a typed room score with an
 * account, still there, whose Global copies (same room, name, account, number
 * and catalogue game) are all deleted, the last one at most
 * `WITHIN_MINUTES` BEFORE the score was typed. A copy deleted after it means the score's own copy
 * was taken down, so nothing is put back.
 *
 * Writes the `global_scores` row alone, dated when the score was typed: no
 * socket event, Discord post or feed line. A second run finds the live copy.
 */
export async function retypedScoresToGlobal(db: Database): Promise<{ restored: number[]; skipped: Record<string, number[]> }> {
    const { catalogueLinkFor } = await import('../../services/CatalogueEntryResolver.js');

    const COPY = `gs.origin_game_room_id = sh.game_room_id AND gs.score = sh.score
                  AND LOWER(gs.iscored_username) = LOWER(sh.iscored_username)
                  AND COALESCE(gs.submitted_by_user_id, gs.player_id) = sh.submitted_by_user_id`;
    // `sync` never reaches Global, and a machine-reported play that is sent again must stay deleted.
    const rows = await db.all<Retyped[]>(
        `SELECT sh.id, sh.game_room_id, sh.game_id, sh.game_name, sh.iscored_username AS name, sh.submitted_by_user_id AS user_id,
                sh.score, sh.created_at, sh.global_game_id, sh.submitted_during_tournament_id AS tournament_id,
                g.global_game_id AS game_link
           FROM score_history sh
           JOIN game_rooms r ON r.id = sh.game_room_id
           LEFT JOIN games g ON g.id = sh.game_id
          WHERE sh.source IN ('tournament', 'community') AND sh.submitted_by_user_id IS NOT NULL
            AND sh.orphaned_at IS NULL AND datetime(sh.created_at) < datetime(?)
            AND EXISTS (SELECT 1 FROM global_scores gs WHERE ${COPY} AND gs.deleted_at IS NOT NULL
                          AND datetime(gs.deleted_at) <= datetime(sh.created_at))
          ORDER BY sh.id`,
        FIXED_AT,
    );

    const restored: number[] = [];
    const skipped: Record<string, number[]> = {};
    const why = async (sh: Retyped): Promise<string | null> => {
        if (!isProviderUserId(sh.user_id)) return 'guest';
        // The score's own link, its game's, then the chain the fan-out uses. A tie is no answer.
        const found = sh.global_game_id ?? sh.game_link
            ?? await catalogueLinkFor({ name: sh.game_name, tournamentId: sh.tournament_id, roomId: sh.game_room_id, past: true }, db);
        const link = typeof found === 'string' ? found : found?.id;
        const game = link && link !== 'tie'
            ? await db.get<{ id: string; name: string }>('SELECT id, name FROM global_games WHERE id = ?', link) : null;
        if (!game) return 'no catalogue game';
        sh.global_game_id = game.id;

        const copies = await db.all<Copy[]>(
            `SELECT gs.id, gs.global_game_id, gs.exclude_from_global, gs.deleted_at,
                    datetime(gs.deleted_at) > datetime(sh.created_at) AS since,
                    (julianday(sh.created_at) - julianday(gs.deleted_at)) * 1440 AS minutes
               FROM score_history sh JOIN global_scores gs ON ${COPY}
              WHERE sh.id = ? AND gs.global_game_id = ?`,
            sh.id, game.id,
        );
        // Any live copy of the number on the table, in another room or under a linked login too: a linked play has one copy.
        // (Not through IdentityLinkService: it asks for the database, which is not open to others until this is done.)
        const ids = (await db.all<Array<{ id: string }>>(
            `WITH me AS (SELECT COALESCE((SELECT canonical_user_id FROM user_identity_links WHERE provider_user_id = ?), ?) AS id)
             SELECT ? AS id UNION SELECT id FROM me
             UNION SELECT provider_user_id FROM user_identity_links WHERE canonical_user_id = (SELECT id FROM me)`,
            sh.user_id, sh.user_id, sh.user_id,
        )).map(r => r.id);
        const marks = ids.map(() => '?').join(', ');
        if (await db.get(
            `SELECT 1 FROM global_scores WHERE global_game_id = ? AND score = ? AND deleted_at IS NULL
                AND (player_id IN (${marks}) OR submitted_by_user_id IN (${marks})
                     OR (origin_game_room_id = ? AND LOWER(iscored_username) = LOWER(?)))`,
            game.id, sh.score, ...ids, ...ids, sh.game_room_id, sh.name,
        )) return 'already on Global';
        if (copies.length === 0) return 'the deleted copy is of another game';
        if (copies.some(c => c.since)) return 'deleted since';
        const last = copies.reduce((a, b) => (b.minutes < a.minutes ? b : a));
        if (last.minutes > WITHIN_MINUTES + 0.01) return `typed more than ${WITHIN_MINUTES} minutes later`;
        if (last.exclude_from_global) return 'kept private';
        if (await db.get(
            `SELECT 1 FROM score_reports WHERE resolved_at IS NOT NULL AND COALESCE(resolution, '') <> 'dismissed'
                AND score_source = 'global' AND score_id IN (${copies.map(() => '?').join(', ')})`,
            ...copies.map(c => c.id),
        )) return 'removed after a report';

        if (await db.get(
            `SELECT 1 FROM user_preferences WHERE share_to_global = 0 AND discord_user_id IN (${marks})`, ...ids,
        )) return 'sharing is off';
        if (await db.get(
            `SELECT 1 FROM game_room_settings WHERE game_room_id = ? AND key = 'GLOBAL_SCOREBOARD_ENABLED' AND value = 'false'`, sh.game_room_id,
        )) return 'the room is not on Global';
        // The first delete wrote a tombstone of its own, so only one written after the score counts.
        if (sh.game_id && await db.get(
            `SELECT 1 FROM deleted_score_suppressions WHERE game_id = ? AND iscored_username_lower = LOWER(?)
                AND suppressed_score >= ? AND datetime(deleted_at) > datetime(?)`,
            sh.game_id, sh.name, sh.score, sh.created_at,
        )) return 'deleted since';
        if (await db.get(
            `SELECT 1 FROM auto_score_suppressions WHERE score = ? AND game_key IN (?, ?) AND owner_key IN (${marks})`,
            sh.score, normalizeGameName(sh.game_name), normalizeGameName(game.name), ...ids,
        )) return 'deleted since';
        return null;
    };

    await db.exec('BEGIN');
    try {
        for (const sh of rows) {
            const reason = await why(sh);
            if (reason) { (skipped[reason] ??= []).push(sh.id); continue; }
            await db.run(
                `INSERT INTO global_scores (
                    id, global_game_id, player_id, iscored_username, score, photo_url, origin_type, origin_game_room_id, origin_game_id,
                    exclude_from_global, submitted_at, submitted_from_room_id, submitted_during_tournament_id, submitted_by_user_id,
                    platform, engine, device, source)
                 SELECT ?, ?, submitted_by_user_id, iscored_username, score, photo_url, 'game_room', game_room_id, game_id,
                        0, strftime('%Y-%m-%dT%H:%M:%fZ', created_at), COALESCE(submitted_from_room_id, game_room_id),
                        submitted_during_tournament_id, submitted_by_user_id, platform, engine, device, source
                   FROM score_history WHERE id = ?`,
                crypto.randomUUID(), sh.global_game_id, sh.id,
            );
            await db.run('DELETE FROM global_leaderboard_cache WHERE global_game_id = ?', sh.global_game_id);
            restored.push(sh.id);
        }
        await db.exec('COMMIT');
    } catch (err) {
        await db.exec('ROLLBACK');
        throw err;
    }
    const list = (ids: number[]) => ids.map(id => `#${id}`).join(', ');
    logInfo(`[migration] 275: ${restored.length} scores typed again after a delete put back on the Global Scoreboard, of ${rows.length} looked at`
        + `${restored.length ? `; score_history ${list(restored)}` : ''}.`
        + Object.entries(skipped).map(([reason, ids]) => ` Left, ${reason}: ${ids.length} (${list(ids)}).`).join(''));
    return { restored, skipped };
}
