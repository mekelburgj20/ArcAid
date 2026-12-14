import { randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import { getDatabase } from '../database/database.js';
import { logError, logInfo, logWarn } from '../utils/logger.js';
import { logsSupported } from '../utils/witnessVersion.js';
import { resolveUserLabels } from './PlayerProfileResolver.js';
import { trackBackground } from '../utils/backgroundTasks.js';

/**
 * W99 (v2.246.0, ADR 0040) - a cabinet sends its logs when its player asks.
 *
 * The server can never reach a cabinet; it can only answer one. So a player's
 * request is a row (`witness_log_requests`), its id rides back on the
 * cabinet's next heartbeat as `logs`, and the cabinet answers with ONE POST of
 * an uncompressed tar it packed from a fixed allow-list compiled into the app
 * (the server only ever sends an id, never a path). The tar is stored as
 * `data/witness-logs/<id>.tar` and downloaded by the player through gzip.
 *
 * The bundle is the player's private data:
 *   - only its owner can list, download or delete it, until the owner sends a
 *     ready bundle to Arcaid support (`share`); from then the super-admin can
 *     list and download it too. A request id alone authorizes nothing (every
 *     player read is keyed on id AND owner, and a device upload on id AND
 *     device AND that device's current owner);
 *   - a `ready` bundle is deleted (row and file) 7 days after it arrived (30
 *     days after it was sent to support), and unpairing the device deletes its
 *     requests and files at once.
 *
 * Lifecycle: `pending` -> `ready` (upload) | `failed` (the cabinet said it
 * could not build the archive) | `expired` (15 minutes with no answer). Expiry
 * is decided LAZILY by `sweep()`, which every read and write here runs first;
 * there is no timer.
 *
 * Every id is validated as 32 lowercase hex before it is used to build a path.
 */

/** A pending request gives up after this long with no answer. */
export const LOG_REQUEST_PENDING_MINUTES = 15;
/** A ready bundle is deleted this long after it arrived. */
export const LOG_BUNDLE_KEEP_DAYS = 7;
/** A bundle the player sent to Arcaid support is kept this long after it was sent. */
export const LOG_SHARED_KEEP_DAYS = 30;
/** The most shared bundles the super-admin list shows. */
export const SHARED_LOGS_LIST_LIMIT = 100;
/** The longest note a player may attach when sending a bundle. */
export const LOG_SHARE_NOTE_MAX = 500;
/** The largest tar a cabinet may upload (the contract's 16 MiB). */
export const WITNESS_LOG_MAX_BYTES = 16 * 1024 * 1024;
/** How many requests the player's list shows. */
export const LOG_REQUESTS_LIST_LIMIT = 10;
/**
 * W105 (owner, 2026-11-15) - a CABINET-started request (the tile's Send logs,
 * `share_on_receipt` rows) is accepted at most once per device per this many
 * minutes, counted from that device's newest such row's creation, whatever its
 * state. The player's own Get logs button is not limited and does not count.
 */
export const CABINET_LOG_REQUEST_WINDOW_MINUTES = 10;

export type LogRequestStatus = 'pending' | 'ready' | 'failed' | 'expired';

/** The wire shape (contract §2). Times are ISO 8601 UTC. */
export interface LogRequest {
    id: string;
    deviceId: string;
    status: LogRequestStatus;
    requestedAt: string;
    readyAt: string | null;
    sizeBytes: number | null;
    failReason: string | null;
    expiresAt: string;
    /** When the player sent the bundle to Arcaid support; null = not sent. */
    sharedAt: string | null;
}

/** The super-admin's view of a bundle a player sent (never the player's id). */
export interface SharedLog {
    id: string;
    playerName: string;
    deviceModelName: string | null;
    appVersion: string | null;
    /** The last 6 characters of the device id. */
    deviceTail: string;
    sharedAt: string;
    readyAt: string;
    sizeBytes: number;
    note: string | null;
    expiresAt: string;
}

/**
 * W131.1 (ADR 0045) - the requester (`r`) may still have the device's (`d`)
 * logs: the account it is paired to, or one of its current owners.
 */
const REQUESTER_ENTITLED_SQL = `(d.canonical_user_id = r.canonical_user_id
    OR EXISTS (SELECT 1 FROM witness_device_players p
                WHERE p.device_id = r.atgames_unique_id AND p.canonical_user_id = r.canonical_user_id
                  AND p.role = 'owner' AND p.removed_at IS NULL))`;

interface LogRequestRow {
    id: string;
    atgames_unique_id: string;
    canonical_user_id: string;
    status: string;
    requested_at: string;
    ready_at: string | null;
    size_bytes: number | null;
    fail_reason: string | null;
    shared_at: string | null;
    shared_note: string | null;
    /** W105 (migration 216) - 1 = send the bundle to Arcaid support the moment it arrives. */
    share_on_receipt?: number | null;
}

export class WitnessLogError extends Error {
    /** `LIMITED` only ever answers a cabinet-started request (`CABINET_LOG_REQUEST_WINDOW_MINUTES`). */
    readonly code: 'NOT_FOUND' | 'LOGS_UNSUPPORTED' | 'LIMITED';
    constructor(code: WitnessLogError['code'], message: string) {
        super(message);
        this.name = 'WitnessLogError';
        this.code = code;
    }
}

const REQUEST_ID_RE = /^[0-9a-f]{32}$/;
/** A device's failure reason: a short lowercase code (`no_files`, `no_space`, `tar_error`, `upload_failed`). */
const FAIL_REASON_RE = /^[a-z][a-z0-9_]{0,31}$/;

export function isLogRequestId(value: unknown): value is string {
    return typeof value === 'string' && REQUEST_ID_RE.test(value);
}

/** SQLite `datetime('now')` text (UTC, no zone) -> epoch ms. */
function sqliteMs(value: string): number {
    return Date.parse(`${value.replace(' ', 'T')}Z`);
}

function iso(ms: number): string {
    return new Date(ms).toISOString();
}

function toWire(row: LogRequestRow): LogRequest {
    const requested = sqliteMs(row.requested_at);
    const ready = row.ready_at ? sqliteMs(row.ready_at) : null;
    const status: LogRequestStatus = row.status === 'ready' || row.status === 'failed' || row.status === 'expired'
        ? row.status : 'pending';
    // `ready`: when the file is deleted. Every other status: when the pending
    // window ends (for `failed` / `expired`, the moment it ended or would have).
    const shared = row.shared_at ? sqliteMs(row.shared_at) : null;
    const expires = status === 'ready' && ready != null
        ? (shared != null ? shared + LOG_SHARED_KEEP_DAYS * 86_400_000 : ready + LOG_BUNDLE_KEEP_DAYS * 86_400_000)
        : requested + LOG_REQUEST_PENDING_MINUTES * 60_000;
    return {
        id: row.id,
        deviceId: row.atgames_unique_id,
        status,
        requestedAt: iso(requested),
        readyAt: ready != null ? iso(ready) : null,
        sizeBytes: row.size_bytes,
        failReason: row.fail_reason,
        expiresAt: iso(expires),
        sharedAt: shared != null ? iso(shared) : null,
    };
}

/**
 * Is this the start of a POSIX ustar archive? The first 512-byte header must
 * carry the `ustar` magic at offset 257 and a valid header checksum (the sum
 * of its bytes with the checksum field read as spaces) - the same test `tar`
 * itself applies before it will read an archive.
 */
export function looksLikeTar(body: Buffer): boolean {
    if (body.length < 512) return false;
    if (body.subarray(257, 262).toString('latin1') !== 'ustar') return false;
    const field = body.subarray(148, 156).toString('latin1').replace(/[\0 ]+/g, ' ').trim();
    if (!/^[0-7]{1,8}$/.test(field)) return false;
    const stored = Number.parseInt(field, 8);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += (i >= 148 && i < 156) ? 0x20 : body[i]!;
    return sum === stored;
}

/**
 * W103 - tell the operator a player sent cabinet logs to Arcaid support
 * (`OpsAlertService`, inert unless its settings are on). The player is named
 * through `resolveUserLabels` (then the cabinet's AtGames name), never by a
 * raw id. Best-effort: never fails the share, and the DM is not awaited.
 * (Moved here from the share route in W105 so `sendToSupport` owns it.)
 */
async function alertSupportOfSharedLog(userId: string, deviceId: string, rawNote: unknown): Promise<void> {
    try {
        const { OpsAlertService } = await import('./OpsAlertService.js');
        const labels = await resolveUserLabels([userId]);
        const db = await getDatabase();
        const device = await db.get<{ device_model_name: string | null; atgames_username: string | null }>(
            `SELECT device_model_name, atgames_username FROM witness_devices WHERE atgames_unique_id = ?`,
            deviceId,
        );
        const player = labels[userId] || device?.atgames_username || 'A player';
        const note = typeof rawNote === 'string' ? rawNote.trim().slice(0, 200) : '';
        const lines = [
            `Witness logs sent to Arcaid support by ${player}.`,
            ...(device?.device_model_name ? [`Cabinet: ${device.device_model_name}`] : []),
            ...(note ? [`Note: ${note}`] : []),
            'Read it at Super Admin → Witness releases and logs.',
        ];
        void trackBackground(OpsAlertService.sendOperatorAlert(lines.join('\n')));
    } catch {
        logError('Witness logs: the support alert was not sent');
    }
}

export class WitnessLogService {
    private static root = path.join(process.cwd(), 'data', 'witness-logs');

    /** Tests point the bundle directory at a temp dir (null restores the default). */
    static setRootForTests(root: string | null): void {
        WitnessLogService.root = root ?? path.join(process.cwd(), 'data', 'witness-logs');
    }

    /** `<root>/<id>.tar`, only ever for a validated id. */
    private static filePath(id: string): string {
        if (!isLogRequestId(id)) throw new Error('Witness logs: invalid request id');
        return path.join(WitnessLogService.root, `${id}.tar`);
    }

    /** Account deletion removed these requests in its own transaction: their files go after it. Never throws. */
    static async deleteFiles(ids: string[]): Promise<void> {
        for (const id of ids) if (isLogRequestId(id)) await WitnessLogService.unlinkQuiet(id);
    }

    private static async unlinkQuiet(id: string): Promise<void> {
        try {
            await fs.promises.unlink(WitnessLogService.filePath(id));
        } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
                logWarn(`Witness logs: could not delete bundle ${id} (${(err as Error)?.message ?? String(err)})`);
            }
        }
    }

    /**
     * The lazy clock. Pending requests past their 15 minutes become `expired`
     * (`no_answer`); ready bundles past 7 days (30 once sent to support) are deleted (file, then row);
     * failed / expired rows are dropped 7 days after they were made, so the
     * table cannot grow without bound. Cheap and idempotent: run by every
     * read and write in this service.
     */
    static async sweep(): Promise<void> {
        const db = await getDatabase();
        await db.run(
            `UPDATE witness_log_requests SET status = 'expired', fail_reason = 'no_answer'
              WHERE status = 'pending' AND requested_at <= datetime('now', ?)`,
            `-${LOG_REQUEST_PENDING_MINUTES} minutes`,
        );
        const old = await db.all<Array<{ id: string }>>(
            `SELECT id FROM witness_log_requests
              WHERE (status = 'ready' AND shared_at IS NULL AND ready_at <= datetime('now', ?))
                 OR (status = 'ready' AND shared_at IS NOT NULL AND shared_at <= datetime('now', ?))
                 OR (status IN ('failed', 'expired') AND requested_at <= datetime('now', ?))`,
            `-${LOG_BUNDLE_KEEP_DAYS} days`, `-${LOG_SHARED_KEEP_DAYS} days`, `-${LOG_BUNDLE_KEEP_DAYS} days`,
        );
        for (const { id } of old) {
            if (isLogRequestId(id)) await WitnessLogService.unlinkQuiet(id);
            await db.run(`DELETE FROM witness_log_requests WHERE id = ?`, id);
        }
    }

    /**
     * A player asks for a device's logs. The device must be the caller's and
     * unpaired-not (`NOT_FOUND`), and a cabinet on 1.1.0 or later or a
     * Castcade desktop (W102), else `LOGS_UNSUPPORTED`. A pending request for the device is returned as it
     * is (`created: false`), so a double click is one request. A new request
     * is audited (`witness_log_request`; best-effort). A bundle already
     * received never blocks a new request, from either side ("Get fresh
     * logs", W105): the new bundle replaces it on arrival (`upload`).
     *
     * W105: `shareOnReceipt` is the cabinet tile's press (`GET /witness/logs/request`,
     * on behalf of the device's player): the request, new or the pending one,
     * is marked so the bundle goes to Arcaid support the moment it arrives
     * (`upload` -> `sendToSupport`). With nothing pending, a cabinet press
     * inside `CABINET_LOG_REQUEST_WINDOW_MINUTES` of the device's newest
     * cabinet-started request throws `LIMITED` and creates nothing.
     */
    static async request(
        canonicalUserId: string, deviceId: string,
        opts: { shareOnReceipt?: boolean; correlationId?: string } = {},
    ): Promise<{ request: LogRequest; created: boolean }> {
        const db = await getDatabase();
        // W131.1 (ADR 0045) - a device's logs hold every player's plays, so its
        // owners ask for them; so does the account it is paired to, which is
        // who a request started ON the cabinet runs as.
        const { WitnessDevicePlayersService } = await import('./WitnessDevicePlayersService.js');
        const device = await db.get<{ device_type: string | null; app_version: string | null; canonical_user_id: string }>(
            `SELECT device_type, app_version, canonical_user_id FROM witness_devices
              WHERE atgames_unique_id = ? AND revoked_at IS NULL`,
            deviceId,
        ).then(async d => d && (d.canonical_user_id === canonicalUserId
            || await WitnessDevicePlayersService.isOwner(deviceId, canonicalUserId, db)) ? d : undefined);
        if (!device) throw new WitnessLogError('NOT_FOUND', 'No such device paired to your account');
        if (!logsSupported(device.device_type, device.app_version)) {
            throw new WitnessLogError('LOGS_UNSUPPORTED', 'This device cannot send its logs (a cabinet running Arcaid Witness 1.1.0 or later, or a PC running Castcade, can)');
        }
        await WitnessLogService.sweep();

        const pendingRow = () => db.get<LogRequestRow>(
            `SELECT * FROM witness_log_requests WHERE atgames_unique_id = ? AND status = 'pending'`, deviceId,
        );
        const shareOnReceipt = opts.shareOnReceipt === true;
        // The pending request this device already has: answered as it is, and
        // (from the cabinet) also marked share on receipt.
        const answerPending = async (row: LogRequestRow) => {
            if (shareOnReceipt) {
                await db.run(
                    `UPDATE witness_log_requests SET share_on_receipt = 1 WHERE id = ? AND status = 'pending'`, row.id,
                );
            }
            return { request: toWire(row), created: false };
        };
        const existing = await pendingRow();
        if (existing) return answerPending(existing);

        // W105 - the cabinet's limit: nothing pending, and this device made a
        // cabinet-started request inside the window -> refused, nothing created.
        if (shareOnReceipt) {
            const recent = await db.get<{ id: string }>(
                `SELECT id FROM witness_log_requests
                  WHERE atgames_unique_id = ? AND share_on_receipt = 1 AND requested_at > datetime('now', ?)
                  LIMIT 1`,
                deviceId, `-${CABINET_LOG_REQUEST_WINDOW_MINUTES} minutes`,
            );
            if (recent) {
                throw new WitnessLogError('LIMITED', `This cabinet already sent its logs in the last ${CABINET_LOG_REQUEST_WINDOW_MINUTES} minutes`);
            }
        }

        const id = randomBytes(16).toString('hex');
        try {
            await db.run(
                `INSERT INTO witness_log_requests (id, atgames_unique_id, canonical_user_id, status, share_on_receipt)
                 VALUES (?, ?, ?, 'pending', ?)`,
                id, deviceId, canonicalUserId, shareOnReceipt ? 1 : 0,
            );
        } catch (err) {
            // A concurrent request won the one-pending-per-device index: answer with it.
            const raced = await pendingRow();
            if (raced) return answerPending(raced);
            throw err;
        }
        const row = await db.get<LogRequestRow>(`SELECT * FROM witness_log_requests WHERE id = ?`, id);
        logInfo(`Witness logs: request ${id} for device ${deviceId} by ${canonicalUserId}${shareOnReceipt ? ' (from the cabinet, share on receipt)' : ''}`);
        // Who asked a cabinet for its logs, and when. Best-effort.
        try {
            const { AuditService } = await import('./AuditService.js');
            await AuditService.log({
                actor: canonicalUserId,
                action: 'witness_log_request',
                target_type: 'witness_device',
                target_id: deviceId,
                details: JSON.stringify({ requestId: id, ...(shareOnReceipt ? { shareOnReceipt: true } : {}) }),
                ip_address: '',
                correlation_id: opts.correlationId ?? '',
            });
        } catch {
            logError('Witness logs: a log request was not audited');
        }
        return { request: toWire(row!), created: true };
    }

    /**
     * The caller's latest requests, newest first. W105 (fresh logs): every
     * `ready` bundle of theirs is listed too, even past the newest
     * `LOG_REQUESTS_LIST_LIMIT`, so a device's received bundle stays
     * downloadable while newer requests (pending, failed, expired) pile up in
     * front of it. Ready rows are bounded: a new bundle replaces the device's
     * older unsent ones (`upload`), and the sweep ends the rest.
     */
    static async list(canonicalUserId: string): Promise<LogRequest[]> {
        await WitnessLogService.sweep();
        const db = await getDatabase();
        const rows = await db.all<Array<LogRequestRow & { rid: number }>>(
            `SELECT *, rowid AS rid FROM witness_log_requests
              WHERE canonical_user_id = ?
                AND (status = 'ready' OR id IN (
                        SELECT id FROM witness_log_requests WHERE canonical_user_id = ?
                         ORDER BY requested_at DESC, rowid DESC LIMIT ?))
              ORDER BY requested_at DESC, rid DESC`,
            canonicalUserId, canonicalUserId, LOG_REQUESTS_LIST_LIMIT,
        );
        return rows.map(toWire);
    }

    /**
     * The heartbeat's `logs` field: the device's pending request id, or null.
     * Only a request made by someone still entitled to the device's logs
     * counts: the account it is paired to, or (W131.1, ADR 0045) one of its
     * current owners.
     */
    static async pendingForDevice(deviceId: string): Promise<string | null> {
        await WitnessLogService.sweep();
        const db = await getDatabase();
        const row = await db.get<{ id: string }>(
            `SELECT r.id FROM witness_log_requests r
               JOIN witness_devices d ON d.atgames_unique_id = r.atgames_unique_id AND d.revoked_at IS NULL
              WHERE r.atgames_unique_id = ? AND r.status = 'pending'
                AND ${REQUESTER_ENTITLED_SQL}
              ORDER BY r.requested_at LIMIT 1`,
            deviceId,
        );
        return row && isLogRequestId(row.id) ? row.id : null;
    }

    /**
     * The pending request this device may answer: id + device + a requester
     * still entitled to its logs. The device token proves the device; WHO
     * asked is the row's own `canonical_user_id`, never the device's account
     * (a co-owner's request is answered by the same cabinet).
     */
    private static async pendingFor(deviceId: string, requestId: string): Promise<LogRequestRow | null> {
        if (!isLogRequestId(requestId)) return null;
        await WitnessLogService.sweep();
        const db = await getDatabase();
        const row = await db.get<LogRequestRow>(
            `SELECT r.* FROM witness_log_requests r
               JOIN witness_devices d ON d.atgames_unique_id = r.atgames_unique_id AND d.revoked_at IS NULL
              WHERE r.id = ? AND r.atgames_unique_id = ? AND r.status = 'pending'
                AND ${REQUESTER_ENTITLED_SQL}`,
            requestId, deviceId,
        );
        return row ?? null;
    }

    /**
     * The cabinet's upload. `no_request` = unknown id, not pending (already
     * answered, failed or expired) or another device's; `empty` / `not_a_tar`
     * = the body is not an archive. The bytes go to a uniquely named part
     * file first; the row is then CLAIMED (`pending` -> `ready`, only one
     * upload can win) and only the winner renames its part into place, so a
     * second, racing upload can never overwrite or delete the stored bundle.
     */
    static async upload(
        deviceId: string, _canonicalUserId: string, requestId: string, body: Buffer | null,
    ): Promise<'ok' | 'no_request' | 'empty' | 'not_a_tar'> {
        const pending = await WitnessLogService.pendingFor(deviceId, requestId);
        if (!pending) return 'no_request';
        // The bundle is the REQUESTER's (W131.1): replace their older ones and
        // send on their behalf, whoever the device's account is.
        const requester = pending.canonical_user_id;
        if (!body || body.length === 0) return 'empty';
        if (body.length > WITNESS_LOG_MAX_BYTES || !looksLikeTar(body)) return 'not_a_tar';

        await fs.promises.mkdir(WitnessLogService.root, { recursive: true });
        const final = WitnessLogService.filePath(requestId);
        const part = `${final}.${randomBytes(6).toString('hex')}.part`;
        try {
            await fs.promises.writeFile(part, body, { mode: 0o600 });
        } catch (err) {
            await fs.promises.rm(part, { force: true }).catch(() => {});
            throw err;
        }

        const db = await getDatabase();
        const res = await db.run(
            `UPDATE witness_log_requests SET status = 'ready', ready_at = datetime('now'), size_bytes = ?
              WHERE id = ? AND status = 'pending'`,
            body.length, requestId,
        );
        if ((res.changes ?? 0) !== 1) {
            await fs.promises.rm(part, { force: true }).catch(() => {});
            return 'no_request';
        }
        try {
            await fs.promises.rename(part, final);
        } catch (err) {
            // Give the request back to the cabinet (it may retry) rather than
            // leave a `ready` row with no file behind it.
            await db.run(
                `UPDATE witness_log_requests SET status = 'pending', ready_at = NULL, size_bytes = NULL WHERE id = ?`,
                requestId,
            ).catch(() => {});
            await fs.promises.rm(part, { force: true }).catch(() => {});
            throw err;
        }
        logInfo(`Witness logs: bundle ${requestId} received from device ${deviceId} (${body.length} bytes)`);
        // W105 (fresh logs, owner 2026-11-15) - the new bundle REPLACES this
        // device's older ones on this account (row and file), so asking again
        // never builds a pile and the player never has to delete first. A
        // bundle already sent to Arcaid support is not touched: support may be
        // reading it, and it keeps its own 30 days. Best-effort.
        try {
            const older = await db.all<Array<{ id: string }>>(
                `SELECT id FROM witness_log_requests
                  WHERE atgames_unique_id = ? AND canonical_user_id = ? AND status = 'ready'
                    AND shared_at IS NULL AND id <> ?`,
                deviceId, requester, requestId,
            );
            for (const { id } of older) {
                // Row first, still unsent: a bundle shared this instant keeps its file.
                const gone = await db.run(`DELETE FROM witness_log_requests WHERE id = ? AND status = 'ready' AND shared_at IS NULL`, id);
                if ((gone.changes ?? 0) === 1 && isLogRequestId(id)) await WitnessLogService.unlinkQuiet(id);
            }
            if (older.length > 0) logInfo(`Witness logs: bundle ${requestId} replaced ${older.length} older bundle(s) of device ${deviceId}`);
        } catch (err) {
            logError(`Witness logs: older bundles of device ${deviceId} were not replaced`, err);
        }
        // W105 - a request the cabinet's tile started goes to Arcaid support
        // now, exactly as the player's Send to Arcaid support would send it.
        // Once: only the upload that won the claim above gets here.
        // Best-effort: the cabinet's upload already succeeded.
        try {
            const mark = await db.get<{ share_on_receipt: number | null }>(
                `SELECT share_on_receipt FROM witness_log_requests WHERE id = ?`, requestId,
            );
            if (mark?.share_on_receipt === 1) {
                await WitnessLogService.sendToSupport(requester, requestId, null, { onReceipt: true });
            }
        } catch (err) {
            logError(`Witness logs: bundle ${requestId} was not sent to Arcaid support on receipt`, err);
        }
        return 'ok';
    }

    /** The cabinet could not build the archive. False = no such pending request for this device. */
    static async fail(deviceId: string, _canonicalUserId: string, requestId: string, rawReason: unknown): Promise<boolean> {
        const pending = await WitnessLogService.pendingFor(deviceId, requestId);
        if (!pending) return false;
        const reason = typeof rawReason === 'string' && FAIL_REASON_RE.test(rawReason) ? rawReason : 'unknown';
        const db = await getDatabase();
        const res = await db.run(
            `UPDATE witness_log_requests SET status = 'failed', fail_reason = ?
              WHERE id = ? AND status = 'pending'`,
            reason, requestId,
        );
        if ((res.changes ?? 0) !== 1) return false;
        logInfo(`Witness logs: request ${requestId} failed on device ${deviceId} (${reason})`);
        return true;
    }

    /**
     * The owner's download: the stored tar as a read stream, with the file
     * name the response should carry (`arcaid-witness-logs-<YYYYMMDD-HHmm>.tar.gz`,
     * UTC of `readyAt`). Null unless the caller owns it and it is `ready` (and
     * its file is still there).
     */
    static async openDownload(canonicalUserId: string, requestId: string): Promise<{ stream: fs.ReadStream; filename: string } | null> {
        if (!isLogRequestId(requestId)) return null;
        await WitnessLogService.sweep();
        const db = await getDatabase();
        const row = await db.get<LogRequestRow>(
            `SELECT * FROM witness_log_requests WHERE id = ? AND canonical_user_id = ? AND status = 'ready'`,
            requestId, canonicalUserId,
        );
        if (!row || !row.ready_at) return null;
        return WitnessLogService.openRow(row);
    }

    /** The stored tar of a `ready` row as a read stream + its download name; null if the file is gone. */
    private static async openRow(row: LogRequestRow): Promise<{ stream: fs.ReadStream; filename: string } | null> {
        if (!row.ready_at) return null;
        const file = WitnessLogService.filePath(row.id);
        try {
            const st = await fs.promises.stat(file);
            if (!st.isFile()) return null;
        } catch {
            return null;
        }
        const d = new Date(sqliteMs(row.ready_at));
        const p = (n: number) => String(n).padStart(2, '0');
        const stamp = `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}`;
        return { stream: fs.createReadStream(file), filename: `arcaid-witness-logs-${stamp}.tar.gz` };
    }

    /**
     * The player sends a READY bundle of theirs to Arcaid support. Null = not
     * theirs / not ready. Idempotent: a repeat keeps the first `shared_at` and
     * may replace the note.
     */
    static async share(canonicalUserId: string, requestId: string, rawNote: unknown): Promise<LogRequest | null> {
        if (!isLogRequestId(requestId)) return null;
        await WitnessLogService.sweep();
        const db = await getDatabase();
        const note = typeof rawNote === 'string' ? rawNote.trim().slice(0, LOG_SHARE_NOTE_MAX) : '';
        const res = await db.run(
            `UPDATE witness_log_requests
                SET shared_at = COALESCE(shared_at, datetime('now')), shared_note = ?
              WHERE id = ? AND canonical_user_id = ? AND status = 'ready'`,
            note || null, requestId, canonicalUserId,
        );
        if ((res.changes ?? 0) !== 1) return null;
        const row = await db.get<LogRequestRow>(`SELECT * FROM witness_log_requests WHERE id = ?`, requestId);
        return row ? toWire(row) : null;
    }

    /**
     * "Send to Arcaid support": `share`, the `witness_log_share` audit row and
     * the operator alert. The ONE path for the player's button
     * (`POST /me/witness/log-requests/:id/share`) and for a bundle the cabinet's
     * tile asked for, sent on receipt (W105, `onReceipt`). Null = not the
     * caller's / not ready, and then nothing is audited or alerted.
     * `alert: false` (B32.3): an appeal tells the operator itself, once, with
     * the score it is about.
     */
    static async sendToSupport(
        canonicalUserId: string, requestId: string, rawNote: unknown,
        opts: { correlationId?: string; onReceipt?: boolean; alert?: false } = {},
    ): Promise<LogRequest | null> {
        const request = await WitnessLogService.share(canonicalUserId, requestId, rawNote);
        if (!request) return null;
        try {
            const { AuditService } = await import('./AuditService.js');
            await AuditService.log({
                actor: canonicalUserId,
                action: 'witness_log_share',
                target_type: 'witness_device',
                target_id: request.deviceId,
                details: JSON.stringify({ requestId: request.id, ...(opts.onReceipt ? { onReceipt: true } : {}) }),
                ip_address: '',
                correlation_id: opts.correlationId ?? '',
            });
        } catch {
            logError('Witness logs: a log share was not audited');
        }
        if (opts.alert !== false) await alertSupportOfSharedLog(canonicalUserId, request.deviceId, rawNote);
        return request;
    }

    /** The super-admin's list: bundles players sent, newest sent first. `only` (B32.3) = these ids, however many. */
    static async listShared(only?: string[]): Promise<SharedLog[]> {
        await WitnessLogService.sweep();
        const db = await getDatabase();
        const rows = await db.all<Array<LogRequestRow & { device_model_name: string | null; app_version: string | null; atgames_username: string | null }>>(
            `SELECT r.*, d.device_model_name, d.app_version, d.atgames_username
               FROM witness_log_requests r
               LEFT JOIN witness_devices d ON d.atgames_unique_id = r.atgames_unique_id
              WHERE r.status = 'ready' AND r.shared_at IS NOT NULL
                ${only ? 'AND r.id IN (SELECT value FROM json_each(?))' : ''}
              ORDER BY r.shared_at DESC, r.rowid DESC LIMIT ?`,
            ...(only ? [JSON.stringify(only), only.length] : [SHARED_LOGS_LIST_LIMIT]),
        );
        const labels = await resolveUserLabels(rows.map(r => r.canonical_user_id));
        return rows.map((r) => {
            const wire = toWire(r);
            return {
                id: r.id,
                playerName: labels[r.canonical_user_id] || r.atgames_username || 'Unknown player',
                deviceModelName: r.device_model_name ?? null,
                appVersion: r.app_version ?? null,
                deviceTail: r.atgames_unique_id.slice(-6),
                sharedAt: wire.sharedAt!,
                readyAt: wire.readyAt!,
                sizeBytes: r.size_bytes ?? 0,
                note: r.shared_note ?? null,
                expiresAt: wire.expiresAt,
            };
        });
    }

    /** The super-admin's download: only a `ready` bundle its player SENT. An unshared one is never readable here. */
    static async openSharedDownload(requestId: string): Promise<{ stream: fs.ReadStream; filename: string } | null> {
        if (!isLogRequestId(requestId)) return null;
        await WitnessLogService.sweep();
        const db = await getDatabase();
        const row = await db.get<LogRequestRow>(
            `SELECT * FROM witness_log_requests WHERE id = ? AND status = 'ready' AND shared_at IS NOT NULL`,
            requestId,
        );
        return row ? WitnessLogService.openRow(row) : null;
    }

    /** The owner deletes a request (any status): row and file. False = not theirs / no such id. */
    static async remove(canonicalUserId: string, requestId: string): Promise<boolean> {
        if (!isLogRequestId(requestId)) return false;
        const db = await getDatabase();
        const row = await db.get<{ id: string }>(
            `SELECT id FROM witness_log_requests WHERE id = ? AND canonical_user_id = ?`,
            requestId, canonicalUserId,
        );
        if (!row) return false;
        await WitnessLogService.unlinkQuiet(requestId);
        await db.run(`DELETE FROM witness_log_requests WHERE id = ? AND canonical_user_id = ?`, requestId, canonicalUserId);
        return true;
    }

    /** Unpairing a device deletes every request it had, and their files. Never throws. */
    static async purgeForDevice(deviceId: string): Promise<void> {
        try {
            const db = await getDatabase();
            const rows = await db.all<Array<{ id: string }>>(
                `SELECT id FROM witness_log_requests WHERE atgames_unique_id = ?`, deviceId,
            );
            for (const { id } of rows) {
                if (isLogRequestId(id)) await WitnessLogService.unlinkQuiet(id);
            }
            await db.run(`DELETE FROM witness_log_requests WHERE atgames_unique_id = ?`, deviceId);
        } catch (err) {
            logError(`Witness logs: purge for unpaired device ${deviceId} failed`, err);
        }
    }
}
