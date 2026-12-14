/**
 * W136 (ADR 0048) - "Send scores to: Nowhere": a player's plays on one Witness
 * device are not posted while it is on. W140 (ADR 0052): a finished game is
 * kept for that player alone (`WitnessPrivatePlayService`).
 *
 * `witness_nowhere_periods` (migration 231) holds one row per stretch, per
 * (device, player): `started_ts` / `ended_ts` are the SERVER's clock at the
 * switch, never backdated and never edited; at most one is open.
 *
 * **The rule: a play is not posted when its game STARTED inside a period.**
 * Never "what is the setting when the report arrives":
 *
 * - a cabinet that was offline or restarted re-sends up to seven days of games,
 *   so games played while this was on would all be posted the moment it was
 *   switched off again;
 * - a player could switch it on to drop a game that is going badly, or off to
 *   keep one that is going well (the hole ADR 0043 closed for Practice mode).
 *
 * Nowhere sits ON TOP of the saved target and never overwrites it, so a game
 * that started before the switch still goes where it was going.
 *
 * The device's start time is moved onto the server's clock with its
 * `clock_offset` when it sends one (as for whose a play is, ADR 0045).
 */
import { getDatabase } from '../database/database.js';
import { LOGINS_OF_SQL } from './IdentityLinkService.js';
import { parseClockOffset } from './WitnessPlaySessionService.js';

/** What a device is told about a play or a game start that was not posted. */
export const SENDS_NOWHERE_TEXT = 'this device was set to send scores nowhere when this game started, so it was not posted';

/** The server-clock second a game started, or null when the report has no usable time. */
export function playStartOnServer(startedTs: unknown, rawClockOffset: unknown): number | null {
    const started = Math.floor(Number(startedTs));
    if (!Number.isFinite(started) || started <= 0) return null;
    return started + (parseClockOffset(rawClockOffset) ?? 0);
}

export class WitnessNowhereService {
    /**
     * Is this player's Nowhere on for this device? `atSec` (server clock) asks
     * about that moment; omitted or null asks about now.
     */
    static async isOn(deviceId: string, userId: string, atSec?: number | null): Promise<boolean> {
        const db = await getDatabase();
        const row = atSec == null
            ? await db.get(
                `SELECT 1 FROM witness_nowhere_periods
                  WHERE device_id = ? AND canonical_user_id IN ${LOGINS_OF_SQL} AND ended_ts IS NULL`,
                deviceId, userId, userId,
            )
            : await db.get(
                `SELECT 1 FROM witness_nowhere_periods
                  WHERE device_id = ? AND canonical_user_id IN ${LOGINS_OF_SQL}
                    AND started_ts <= ? AND (ended_ts IS NULL OR ended_ts > ?) LIMIT 1`,
                deviceId, userId, userId, atSec, atSec,
            );
        return !!row;
    }

    /** Was it on at any point in this span? (The "no score arrived" sweep.) */
    static async wasOnBetween(deviceId: string, userId: string, fromSec: number, toSec: number): Promise<boolean> {
        const db = await getDatabase();
        return !!(await db.get(
            `SELECT 1 FROM witness_nowhere_periods
              WHERE device_id = ? AND canonical_user_id IN ${LOGINS_OF_SQL}
                AND started_ts <= ? AND (ended_ts IS NULL OR ended_ts > ?) LIMIT 1`,
            deviceId, userId, userId, toSec, fromSec,
        ));
    }

    /** Switch it on from now. Already on = no change (the first time is kept). */
    static async start(deviceId: string, userId: string): Promise<void> {
        const db = await getDatabase();
        await db.run(
            `INSERT OR IGNORE INTO witness_nowhere_periods (device_id, canonical_user_id, started_ts) VALUES (?, ?, ?)`,
            deviceId, userId, Math.floor(Date.now() / 1000),
        );
    }

    /** Switch it off from now. The period stays: it is what keeps its games unrecorded. */
    static async end(deviceId: string, userId: string): Promise<void> {
        const db = await getDatabase();
        await db.run(
            `UPDATE witness_nowhere_periods SET ended_ts = ?
              WHERE device_id = ? AND canonical_user_id = ? AND ended_ts IS NULL`,
            Math.floor(Date.now() / 1000), deviceId, userId,
        );
    }
}
