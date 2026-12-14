import type { getDatabase } from '../database/database.js';
import { WitnessPlaySessionService } from './WitnessPlaySessionService.js';
import { playKey, type Payload } from './WitnessPrivatePlayService.js';

type Db = Awaited<ReturnType<typeof getDatabase>>;

/**
 * D30 - linking a Google login to a Discord account moves every Witness record
 * to it: the device, the places on it, and what the device reported.
 *
 * A new device table or column that holds a user id goes in one of these lists
 * (`device-records-follow-link.test.ts` reads the schema and fails until it does).
 */

/** Moved as they are: no unique key holds the person. */
const PLAIN = [
    ['witness_device_players', 'added_by'],
    ['witness_device_invites', 'created_by'], ['witness_device_invites', 'consumed_by'],
    ['witness_pairing_codes', 'canonical_user_id'],
    ['witness_pair_requests', 'approved_by'],
    ['witness_play_sessions', 'canonical_user_id'], ['witness_play_sessions', 'started_by'],
    ['witness_play_moves', 'from_user_id'], ['witness_play_moves', 'to_user_id'],
    ['witness_play_moves', 'initiated_by'], ['witness_play_moves', 'decided_by'],
    ['witness_evidence', 'canonical_user_id'],
    ['witness_observations', 'canonical_user_id'],
    ['witness_checkins', 'canonical_user_id'],
    ['witness_log_requests', 'canonical_user_id'],
    ['witness_nowhere_periods', 'canonical_user_id'],
    ['witness_private_plays', 'canonical_user_id'],
    ['witness_app_releases', 'uploaded_by'], ['witness_music_tracks', 'uploaded_by'],
    ['attempts', 'voided_by'],
    ['activity_log', 'canonical_user_id'], ['activity_log', 'actor_user_id'],
    ['auto_score_suppressions', 'deleted_by_user_id'],
] as const;

/** The person is part of a unique key: a row both logins have is one row. */
const KEYED = [
    ['auto_score_suppressions', 'owner_key'],
    ['standings_flag_alerts', 'canonical_user_id'],
] as const;

interface PlaceRow {
    canonical_user_id: string; role: string; slot: string; merged_slots: string | null;
    added_at: string; removed_at: string | null;
    target_room_id: string | null; target_tournament_id: string | null;
    global_only: number; global_fallback: number; cabinet_screens: string | null;
}

export class WitnessAccountLinkService {
    /**
     * Move everything from `from` (a Google login) to `to` (the account it is
     * linked to). Runs on the caller's connection, inside its transaction; a
     * second run finds nothing. Answers how many rows moved.
     */
    static async moveRecords(db: Db, from: string, to: string): Promise<number> {
        let moved = 0;
        const run = async (sql: string, ...params: unknown[]) => { moved += (await db.run(sql, ...params)).changes ?? 0; };

        const devices = await db.all<Array<{ id: string }>>(
            `SELECT device_id AS id FROM witness_device_players WHERE canonical_user_id = ?
              UNION SELECT atgames_unique_id FROM witness_devices WHERE canonical_user_id = ? OR default_player = ?`,
            from, from, from,
        );
        for (const { id } of devices) {
            const played = await WitnessPlaySessionService.defaultPlayer(id, db);
            await WitnessAccountLinkService.mergePlaces(db, id, from, to);
            await run('UPDATE witness_device_players SET canonical_user_id = ? WHERE device_id = ? AND canonical_user_id = ?', to, id, from);
            // A plain column change, never the pairing write: no takeover (D27), same token and dates.
            await run('UPDATE witness_devices SET canonical_user_id = ? WHERE atgames_unique_id = ? AND canonical_user_id = ?', to, id, from);
            await run('UPDATE witness_devices SET default_player = ? WHERE atgames_unique_id = ? AND default_player = ?', to, id, from);
            // Who plays when nobody chose also follows who paired and who came
            // first, so the link could hand somebody else's games to this person.
            const plays = played === from ? to : played;
            if (plays !== await WitnessPlaySessionService.defaultPlayer(id, db)) {
                await db.run('UPDATE witness_devices SET default_player = ? WHERE atgames_unique_id = ?', plays, id);
            }
        }

        // A move waiting between the two is a move to oneself now.
        await db.run(
            `UPDATE witness_play_moves SET status = 'cancelled', decided_at = datetime('now'), reason = 'Both players are the same account now.'
              WHERE status = 'pending' AND ((from_user_id = ? AND to_user_id = ?) OR (from_user_id = ? AND to_user_id = ?))`,
            from, to, to, from,
        );
        // Nowhere on under both: one open period per person and device.
        await db.run(
            `UPDATE witness_nowhere_periods SET ended_ts = CAST(strftime('%s', 'now') AS INTEGER)
              WHERE canonical_user_id = ? AND ended_ts IS NULL
                AND device_id IN (SELECT device_id FROM witness_nowhere_periods WHERE canonical_user_id = ? AND ended_ts IS NULL)`,
            from, to,
        );
        await WitnessAccountLinkService.rekeyPrivatePlays(db, from, to);
        for (const [table, column] of PLAIN) await run(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`, to, from);
        for (const [table, column] of KEYED) {
            await run(`UPDATE OR IGNORE ${table} SET ${column} = ? WHERE ${column} = ?`, to, from);
            await db.run(`DELETE FROM ${table} WHERE ${column} = ?`, from);
        }
        return moved;
    }

    /**
     * Both logins have a place on this device: one stays, under its own id.
     *
     * A place they are ON beats one they left, whole: an old owner's role or
     * joining date must not come back on a device that is somebody else's now.
     * On it twice, it is one person who was there since the earlier date, with
     * the higher role. The routing is the linked account's unless only the other
     * login ever chose one; Nowhere stays on if either had it on (ADR 0048).
     */
    private static async mergePlaces(db: Db, deviceId: string, from: string, to: string): Promise<void> {
        const rows = await db.all<PlaceRow[]>(
            'SELECT * FROM witness_device_players WHERE device_id = ? AND canonical_user_id IN (?, ?)', deviceId, from, to);
        const theirs = rows.find(r => r.canonical_user_id === from);
        const mine = rows.find(r => r.canonical_user_id === to);
        if (!theirs || !mine) return;

        const bothOn = !theirs.removed_at && !mine.removed_at;
        const stays = !mine.removed_at ? mine
            : !theirs.removed_at || theirs.removed_at > mine.removed_at ? theirs : mine;
        const goes = stays === mine ? theirs : mine;
        const neverRouted = !stays.target_room_id && !stays.global_only && stays.global_fallback !== 0;
        const routing = bothOn && neverRouted ? goes : stays;

        if (!bothOn) {
            await db.run(
                `UPDATE witness_nowhere_periods SET ended_ts = CAST(strftime('%s', 'now') AS INTEGER)
                  WHERE device_id = ? AND canonical_user_id = ? AND ended_ts IS NULL`, deviceId, goes.canonical_user_id);
        }
        await db.run('DELETE FROM witness_device_players WHERE device_id = ? AND canonical_user_id = ?', deviceId, goes.canonical_user_id);
        await db.run(
            `UPDATE witness_device_players
                SET role = ?, added_at = ?, target_room_id = ?, target_tournament_id = ?, global_only = ?, global_fallback = ?,
                    cabinet_screens = ?, merged_slots = ?
              WHERE device_id = ? AND canonical_user_id = ?`,
            bothOn && goes.role === 'owner' ? 'owner' : stays.role,
            bothOn && goes.added_at < stays.added_at ? goes.added_at : stays.added_at,
            routing.target_room_id, routing.target_tournament_id, routing.global_only, routing.global_fallback,
            stays.cabinet_screens ?? (bothOn ? goes.cabinet_screens : null),
            [stays.merged_slots, goes.slot, goes.merged_slots].filter(Boolean).join(' '),
            deviceId, stays.canonical_user_id,
        );
        // Nobody but this person was ever on it, so what looked like another
        // account taking it over (D27) was their other login.
        await db.run(
            `UPDATE witness_devices SET taken_over_at = NULL
              WHERE atgames_unique_id = ?
                AND NOT EXISTS (SELECT 1 FROM witness_device_players WHERE device_id = ? AND canonical_user_id NOT IN (?, ?))`,
            deviceId, deviceId, from, to,
        );
    }

    /** A private play names its player inside its payload and its key too. One kept under both logins stays once. */
    private static async rekeyPrivatePlays(db: Db, from: string, to: string): Promise<void> {
        const rows = await db.all<Array<{ id: number; payload: string }>>(
            `SELECT id, payload FROM witness_private_plays WHERE canonical_user_id = ? AND status <> 'done'`, from);
        for (const { id, payload } of rows) {
            let parsed: Payload;
            try { parsed = JSON.parse(payload) as Payload; } catch { continue; }
            if (!parsed?.input) continue;
            parsed.input.canonicalUserId = to;
            const key = playKey(parsed.input);
            if (await db.get('SELECT 1 FROM witness_private_plays WHERE play_key = ?', key)) {
                await db.run('DELETE FROM witness_private_plays WHERE id = ?', id);
            } else {
                await db.run('UPDATE witness_private_plays SET play_key = ?, payload = ? WHERE id = ?', key, JSON.stringify(parsed), id);
            }
        }
    }
}
