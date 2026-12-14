import { randomBytes, createHash } from 'crypto';
import { getDatabase } from '../database/database.js';
import { logInfo, logWarn, logError } from '../utils/logger.js';
import { tournamentFinishedSql } from '../utils/openCard.js';
import { cabinetText } from '../utils/witnessCabinetText.js';
import { ActivityLogService } from './ActivityLogService.js';
import { HEARTBEAT_STALE_SEC } from './EventLobbyService.js';
import { IdentityLinkService, LOGINS_OF_SQL } from './IdentityLinkService.js';
import { PLAYER_GONE_TEXT } from './WitnessPlaySessionService.js';

/** W29 — a device target in words, for the audit row (ids, not names: the log outlives renames). */
function targetLabel(t: { roomId: string | null; tournamentId: string | null; globalOnly: boolean; nowhere: boolean }): string {
    if (t.nowhere) return 'Nowhere';
    if (t.tournamentId) return `tournament ${t.tournamentId} (room ${t.roomId})`;
    if (t.roomId) return `room ${t.roomId}`;
    return t.globalOnly ? 'Global Scoreboard only' : 'All my rooms';
}

/**
 * P8 — Arcaid Witness ingest.
 *
 * The Witness is an opt-in on-device app that reports the one fact neither the
 * AtGames API nor a phone submission can give: the moment a player LAUNCHED a
 * table (not just when they exited it). That closes the gear-up gap — play
 * before the window, exit inside it — which AtGames' exit-only timestamp
 * cannot see (confirmed on hardware: AtGames does not filter gear-up).
 *
 * ## The shape is dictated by the device, not chosen
 *
 * The AtGames External Applications SDK exposes a **synchronous GET only**
 * (`AtGames::httpGet`) — no POST. So every device call is a GET, the device
 * token rides in a query string, and the auth model is built around that
 * constraint rather than fighting it:
 *
 *   - The token is **device-scoped** (one cabinet, keyed on the stable
 *     `ATGAMES_UNIQUE_ID`), **long and random**, **revocable**, and **stored
 *     only as a SHA-256 hash** — the plaintext lives on the device. A token in
 *     a URL will be logged by proxies, so it must be worthless without also
 *     being the right device, and cheap to rotate.
 *   - Reports are **rate-limited by device id** (at the route) and **idempotent**
 *     (the UNIQUE index on (device, table, launch)), because a synchronous GET
 *     with no retry semantics will be retried.
 *
 * ## Blast radius, on purpose
 *
 * An observation is inert data — "table X launched at T on device D, owned by
 * user U." The verify-join that matches it to AtGames scores lives in
 * `WitnessVerifyService`, and produces a BADGE, never a gate. So even a stolen
 * token only lets an attacker pollute their OWN witness trail. This service
 * deliberately does the smallest correct thing and no scoring.
 *
 * ## Two things the device reports (ADR 0021)
 *
 *   - **Observations** — a table session (`launch_ts`/`exit_ts`, device clock),
 *     tagged `via` = `live` (the resident beacon saw it) or `retro` (derived
 *     from on-disk traces afterwards).
 *   - **Check-ins** — "the Witness app is open right now", stamped with the
 *     SERVER's clock. On a cabinet that runs one thing at a time, that is proof
 *     no table was mid-session at that instant.
 */

/**
 * Unambiguous when read off a cabinet screen — no 0/O/1/I/L (Throwdown charset).
 * The cabinet app has the same pair (`AppConfig.h` `kPairingAlphabet` /
 * `kPairingCodeLen`); the public pair-frames route validates against these.
 */
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const PAIRING_CODE_LEN = 6;
const PAIRING_TTL_MS = 10 * 60 * 1000;
/**
 * Caps on pairing a device id this account has never held (W97, v2.243.0). The Castcade match relay gives every
 * paired device its own budget of wrong match codes (ADR 0039), so the number of devices one account can hold
 * is part of that protection. Both caps test NEW pairings only: a device already on the account re-pairs
 * (token rotation) whatever the counts are, and existing rows are never touched, so an account that is already
 * over a cap keeps every device it has.
 */
export const MAX_ACTIVE_DEVICES_PER_USER = 10;
export const MAX_NEW_DEVICES_PER_DAY = 5;

function makeCode(): string {
    const bytes = randomBytes(PAIRING_CODE_LEN);
    let out = '';
    for (let i = 0; i < PAIRING_CODE_LEN; i++) out += CODE_ALPHABET[bytes[i]! % CODE_ALPHABET.length];
    return out;
}

/** SHA-256 hex. The device token is never stored in the clear. */
function hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
}

/**
 * What kind of machine a paired witness device is (v2.163.0). `atgames` is a
 * cabinet running the Arcaid Witness app, keyed on its ATGAMES_UNIQUE_ID;
 * `desktop` is the Castcade companion on a Windows VPX rig
 * (https://github.com/mekelburgj20/castcade, its ADR 0003), keyed on a UUID it
 * generates once per install. Informational — nothing gates on it. The column
 * stays `atgames_unique_id` for both: renaming it would touch every table and
 * query in the witness family for no behavioural gain.
 */
export type WitnessDeviceType = 'atgames' | 'desktop';
export const WITNESS_DEVICE_TYPES: readonly WitnessDeviceType[] = ['atgames', 'desktop'];
export function isWitnessDeviceType(value: unknown): value is WitnessDeviceType {
    return typeof value === 'string' && (WITNESS_DEVICE_TYPES as readonly string[]).includes(value);
}

export interface WitnessDevice {
    atgamesUniqueId: string;
    atgamesUsername: string | null;
    deviceType: WitnessDeviceType;
    pairedAt: string;
    lastSeenAt: string | null;
    /**
     * Score routing. v2.175.0 (W37): a null room means ALL MY ROOMS unless
     * `globalOnly` is set ("Global Scoreboard only", ADR 0032). A room narrows
     * to that room, a tournament to that tournament (optional, never needed).
     */
    targetRoomId: string | null;
    targetRoomName: string | null;
    targetTournamentId: string | null;
    targetTournamentName: string | null;
    globalOnly: boolean;
    globalFallback: boolean;
    /** W136 (ADR 0048) - "Nowhere": nothing is recorded; every target field above then reads as unset. */
    nowhere: boolean;
    /** W60 - the Witness build the device last reported (`v=`), null = it never said. */
    appVersion: string | null;
    appVersionAt: string | null;
    /** W134 - the build number beside it (`b=`); null = the app does not report one. */
    appBuild: number | null;
    /** W73 - cabinet model code (`HA9920`) and family name (`Legends Ultimate`); null = never said. */
    deviceModel: string | null;
    deviceModelName: string | null;
    /** W100 - the player's switch: install offered builds automatically (default on). */
    autoUpdate: boolean;
    /** W100 - also take `beta` builds (default off). */
    testBuilds: boolean;
    /** W100 - a build the cabinet has installed on its stick but is not running yet (heartbeat `staged=`). */
    stagedVersion: string | null;
    /** W134 - its build number (`stagedBuild=`), or null. */
    stagedBuild: number | null;
    /** W100 - the build the offer rule gives this device now (`WitnessReleaseService.offeredRelease`), or null. */
    offeredVersion: string | null;
    /** W134 - its build number (0 = uploaded before releases had builds), or null with no offer. */
    offeredBuild: number | null;
    /** W99 - can it send its logs: a cabinet that last reported 1.1.0 or later. */
    logsSupported: boolean;
    /** W103 - the last heartbeat (SQLite UTC text); null = a build that never heartbeats. */
    heartbeatAt: string | null;
    /**
     * W103 - is the Witness running and watching right now: `yes` when the
     * last heartbeat is within `HEARTBEAT_STALE_SEC` (the lobby's one rule),
     * `no` when older, `unknown` when the device never heartbeated.
     */
    watching: WitnessWatching;
    /** W103 - a staged build newer than the one running waits for the tile to be opened. */
    updatePending: boolean;
    /** W103 - the newest `witness_evidence` row of this device on this account (any outcome): when (SQLite UTC text) and which table. */
    lastScoreAt: string | null;
    lastScoreTable: string | null;
    /** W131.1 (ADR 0045) - the viewer's role on the device: `owner` manages it, `player` only plays. */
    role: 'owner' | 'player';
    /** W131.1 - the viewer is the account that paired it. */
    pairedByYou: boolean;
    /** W131.2 - how many people are on the device (1 = not shared). */
    playerCount: number;
    /** W131.2 - who is playing now (the open session, else the default player); a label, never a raw id. */
    playingAs: { userId: string; label: string | null; isDefault: boolean; isYou: boolean } | null;
    /** W131.2 (ruling 5) - the device's build sends a clock offset, so it can take more players. */
    householdReady: boolean;
}

/** W103 - see `WitnessDevice.watching`. */
export type WitnessWatching = 'yes' | 'no' | 'unknown';

/**
 * W60 - the only shape of build string the check-in / heartbeat will store:
 * `1.0.8`, `1.0.8.2`, `1.0.8-rc2`. Anything else (absent, array, too long,
 * odd characters) is IGNORED, never refused: the cabinet never retries a 200
 * and must not be turned away over a display field.
 */
export function parseAppVersion(raw: unknown): string | null {
    if (typeof raw !== 'string') return null;
    const v = raw.trim();
    if (v.length === 0 || v.length > 32) return null;
    return /^[0-9]+(\.[0-9]+){1,3}(-[A-Za-z0-9.]+)?$/.test(v) ? v : null;
}

/**
 * W73 - the cabinet model strings (`model=`, `model_name=`). Trimmed, capped
 * (32 / 64 chars) and limited to `[A-Za-z0-9 _.-]`; anything else (absent,
 * array, oversize, odd characters) is IGNORED, never refused.
 */
export function parseDeviceModel(raw: unknown, maxLen: number): string | null {
    if (typeof raw !== 'string') return null;
    const v = raw.trim();
    if (v.length === 0 || v.length > maxLen) return null;
    return /^[A-Za-z0-9 _.-]+$/.test(v) ? v : null;
}

export interface DeviceModelInput { model?: unknown; modelName?: unknown }

/** W103 - how long a pair-by-phone request lives (the cabinet polls every 3 s for this long). */
export const PAIR_REQUEST_TTL_SEC = 600;
/** The cabinet's poll secret: 32 lowercase hex. Only its SHA-256 is stored. */
const POLL_SECRET_RE = /^[0-9a-f]{32}$/;
/** The longest `account` the cabinet prints (`PAIRED TO <account>`). */
const CABINET_ACCOUNT_MAX = 24;

/** W103 - the cabinet's poll answer (the route maps it to the wire). */
export type PairPollResult =
    | { status: 'pending' }
    | { status: 'approved'; token: string; account?: string }
    | { status: 'expired' }
    | { status: 'refused'; code: 'DEVICE_CONFLICT' | 'DEVICE_LIMIT' };

/** W103 - what the player's confirm page shows (`GET /me/witness/pair-requests/:code`). */
export interface PairRequestView {
    code: string;
    deviceType: WitnessDeviceType;
    deviceModel: string | null;
    deviceModelName: string | null;
    /** The last 4 characters of the device id. */
    deviceTail: string;
    atgamesUsername: string | null;
    /** ISO 8601 UTC. */
    expiresAt: string;
    status: 'pending' | 'approved';
    /** This device id is already on the caller's account (live or unpaired). */
    alreadyYours: boolean;
}

interface PairRequestRow {
    user_code: string;
    poll_hash: string;
    device_id: string;
    atgames_username: string | null;
    device_type: string;
    device_model: string | null;
    device_model_name: string | null;
    created_at: string;
    expires_at: string;
    approved_by: string | null;
    approved_at: string | null;
    consumed_at: string | null;
}

/**
 * W103 - the approving player's label as the cabinet may print it. The cabinet
 * reads answers with a naive `"key":"value"` extractor, so the label is reduced
 * to `[A-Za-z0-9 _.-]` (quotes, backslashes, emoji and the rest removed),
 * spaces collapsed, at most 24 characters. Null when nothing is left: the
 * route then omits the field, and never sends a raw id instead. W105: the
 * collapse / trim / cut is the one cabinet sanitizer, `cabinetText`.
 */
export function cabinetAccountLabel(label: string | null | undefined): string | null {
    if (typeof label !== 'string') return null;
    return cabinetText(label.replace(/[^A-Za-z0-9 _.-]/g, ''), CABINET_ACCOUNT_MAX);
}

/** SQLite UTC text (`YYYY-MM-DD HH:MM:SS`) as ISO 8601 UTC. */
function sqliteUtcToIso(value: string): string {
    const ms = Date.parse(`${value.replace(' ', 'T')}Z`);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : value;
}

export class WitnessTargetError extends Error {
    readonly code: 'NOT_FOUND' | 'NOT_A_MEMBER' | 'TOURNAMENT_NOT_IN_ROOM';
    constructor(code: WitnessTargetError['code'], message: string) {
        super(message);
        this.code = code;
        this.name = 'WitnessTargetError';
    }
}

export class WitnessPairError extends Error {
    readonly code: 'CODE_INVALID' | 'CODE_EXPIRED' | 'CODE_USED' | 'DEVICE_CONFLICT' | 'DEVICE_TYPE_INVALID' | 'DEVICE_LIMIT';
    constructor(code: WitnessPairError['code'], message: string) {
        super(message);
        this.name = 'WitnessPairError';
        this.code = code;
    }
}

export class WitnessService {
    /**
     * Mint a short-lived pairing code for a logged-in player. They type it into
     * the Witness app on the cabinet, which redeems it.
     *
     * A player may only have one live code at a time — minting a new one
     * expires any earlier unconsumed codes, so a screen full of stale codes
     * can't accumulate.
     */
    static async createPairingCode(canonicalUserId: string): Promise<{ code: string; expiresAt: string }> {
        const db = await getDatabase();
        await db.run(
            `UPDATE witness_pairing_codes SET expires_at = datetime('now')
              WHERE canonical_user_id = ? AND consumed_at IS NULL AND expires_at > datetime('now')`,
            canonicalUserId,
        );

        // Expiry is stored and compared in SQLite's own datetime format
        // throughout — a JS ISO string ('…Z') and `datetime('now')` (space,
        // no zone) do NOT string-compare, and `Date.parse` mishandles the
        // latter, so the JS side never touches the comparison.
        const ttlMinutes = Math.round(PAIRING_TTL_MS / 60000);
        for (let attempt = 0; attempt < 6; attempt++) {
            const code = makeCode();
            try {
                await db.run(
                    `INSERT INTO witness_pairing_codes (code, canonical_user_id, expires_at)
                     VALUES (?, ?, datetime('now', ?))`,
                    code, canonicalUserId, `+${ttlMinutes} minutes`,
                );
                const stored = await db.get<{ expires_at: string }>(
                    'SELECT expires_at FROM witness_pairing_codes WHERE code = ?', code,
                );
                logInfo(`Witness: pairing code minted for ${canonicalUserId}`);
                return { code, expiresAt: stored?.expires_at ?? '' };
            } catch {
                // PK clash — try another code.
            }
        }
        throw new Error('Witness: could not mint a unique pairing code');
    }

    /**
     * Redeem a pairing code from the device (GET). Binds the code's owner to
     * this device id and returns a fresh device token (plaintext, once — only
     * the hash is stored). Re-pairing the SAME device rotates its token (and
     * takes the type it now declares); pairing a device already owned by
     * someone else is refused.
     *
     * The device id is opaque here: an ATGAMES_UNIQUE_ID from a cabinet or a
     * UUID from the Castcade companion. It is trimmed and must be non-empty;
     * no shape is enforced, so a desktop id needs no special case.
     * `deviceType` defaults to 'atgames' because every cabinet build omits it;
     * an unknown value is refused BEFORE the code is looked up, so a typo in
     * the companion does not burn a single-use code.
     */
    static async redeemPairingCode(
        rawCode: string, atgamesUniqueId: string, atgamesUsername: string | null,
        deviceType: string = 'atgames',
        modelInput: DeviceModelInput = {},
    ): Promise<{ token: string; account?: string }> {
        const code = (rawCode || '').trim().toUpperCase();
        const deviceId = (atgamesUniqueId || '').trim();
        if (!code || !deviceId) throw new WitnessPairError('CODE_INVALID', 'A pairing code and device id are required');
        if (!isWitnessDeviceType(deviceType)) {
            throw new WitnessPairError('DEVICE_TYPE_INVALID', `Unknown device type; expected one of ${WITNESS_DEVICE_TYPES.join(', ')}`);
        }

        const db = await getDatabase();
        const row = await db.get<{ canonical_user_id: string; consumed_at: string | null; is_expired: number }>(
            `SELECT canonical_user_id, consumed_at,
                    (expires_at <= datetime('now')) AS is_expired
             FROM witness_pairing_codes WHERE code = ?`,
            code,
        );
        if (!row) throw new WitnessPairError('CODE_INVALID', 'That pairing code is not valid');
        if (row.consumed_at) throw new WitnessPairError('CODE_USED', 'That pairing code has already been used');
        if (row.is_expired) throw new WitnessPairError('CODE_EXPIRED', 'That pairing code has expired');

        // Refused before the code is consumed, so the player can unpair a
        // device and use the same code.
        await WitnessService.assertPairingAllowed(deviceId, row.canonical_user_id);

        const token = await WitnessService.writePairedDevice({
            deviceId, canonicalUserId: row.canonical_user_id, atgamesUsername, deviceType, modelInput,
            inTransaction: async (tx) => {
                await tx.run(
                    `UPDATE witness_pairing_codes SET consumed_at = datetime('now'), consumed_device_id = ? WHERE code = ?`,
                    deviceId, code,
                );
            },
        });
        // W105 E4 (v2.250.0): the cabinet's welcome line, as the pair-by-phone poll sends it.
        const account = await WitnessService.cabinetAccountFor(row.canonical_user_id);
        return account ? { token, account } : { token };
    }

    /**
     * The paired player's label as a cabinet may print it (`cabinetAccountLabel`
     * over `resolveUserLabels`), or null when there is none or the lookup
     * failed. The ONE source of `account` on the typed pairing, the
     * pair-by-phone poll and `/witness/tile`; never a raw id.
     */
    static async cabinetAccountFor(canonicalUserId: string): Promise<string | null> {
        try {
            const { resolveUserLabels } = await import('./PlayerProfileResolver.js');
            return cabinetAccountLabel((await resolveUserLabels([canonicalUserId]))[canonicalUserId]);
        } catch (err) {
            logWarn(`Witness: the cabinet account label lookup failed (${err instanceof Error ? err.message : String(err)})`);
            return null;
        }
    }

    /**
     * THE pairing rules, shared by the typed code (`redeemPairingCode`) and
     * pair by phone (`approvePairRequest` and `pollPairRequest`, W103): the
     * same checks, messages and caps for both. Throws `DEVICE_CONFLICT` or
     * `DEVICE_LIMIT`; returns when this account may take this device id now.
     */
    private static async assertPairingAllowed(deviceId: string, canonicalUserId: string): Promise<void> {
        const db = await getDatabase();
        // A paired device belongs to its owners. Re-pairing by one of them is a
        // token rotation (fine); anyone else is refused, or one player could
        // hijack another's cabinet trail. W131.1 (ADR 0045): co-owners count,
        // and their rotation is never a new pairing for the caps below.
        const existing = await db.get<{ canonical_user_id: string }>(
            `SELECT canonical_user_id FROM witness_devices WHERE atgames_unique_id = ? AND revoked_at IS NULL`,
            deviceId,
        );
        if (existing && existing.canonical_user_id !== canonicalUserId) {
            const { WitnessDevicePlayersService } = await import('./WitnessDevicePlayersService.js');
            if (await WitnessDevicePlayersService.isOwner(deviceId, canonicalUserId, db)) return;
            throw new WitnessPairError('DEVICE_CONFLICT', 'This device is already linked to a different Arcaid account');
        }

        // W97 - a device id this account has never held is a NEW pairing and is
        // capped; a re-pair of one of the account's own devices (live or
        // unpaired) is not.
        const own = await db.get<{ n: number }>(
            `SELECT COUNT(*) AS n FROM witness_devices WHERE atgames_unique_id = ? AND canonical_user_id = ?`,
            deviceId, canonicalUserId,
        );
        if (!own || own.n === 0) {
            const counts = await db.get<{ active: number; recent: number }>(
                `SELECT COALESCE(SUM(revoked_at IS NULL), 0) AS active,
                        COALESCE(SUM(paired_at > datetime('now', '-1 day')), 0) AS recent
                   FROM witness_devices WHERE canonical_user_id = ?`,
                canonicalUserId,
            );
            if ((counts?.active ?? 0) >= MAX_ACTIVE_DEVICES_PER_USER) {
                throw new WitnessPairError(
                    'DEVICE_LIMIT',
                    `This Arcaid account already has ${MAX_ACTIVE_DEVICES_PER_USER} paired devices. Unpair one in Account Settings, then pair again.`,
                );
            }
            if ((counts?.recent ?? 0) >= MAX_NEW_DEVICES_PER_DAY) {
                throw new WitnessPairError(
                    'DEVICE_LIMIT',
                    `This Arcaid account has paired ${MAX_NEW_DEVICES_PER_DAY} new devices in the last 24 hours. Try again tomorrow.`,
                );
            }
        }
    }

    /**
     * THE device-row write, shared by both pairing flows: mints the token
     * (returned once; only its hash is stored), upserts the device row in one
     * transaction with the caller's own consume step (`inTransaction`), then
     * stamps the model and writes the pairing's log line and activity row.
     * The caller has already run `assertPairingAllowed`.
     */
    private static async writePairedDevice(input: {
        deviceId: string;
        canonicalUserId: string;
        atgamesUsername: string | null;
        deviceType: WitnessDeviceType;
        modelInput: DeviceModelInput;
        inTransaction?: (db: Awaited<ReturnType<typeof getDatabase>>) => Promise<void>;
    }): Promise<string> {
        const { deviceId, canonicalUserId, deviceType } = input;
        const db = await getDatabase();
        const token = randomBytes(32).toString('base64url');
        const tokenHash = hashToken(token);
        const { WitnessDevicePlayersService } = await import('./WitnessDevicePlayersService.js');

        await db.exec('BEGIN');
        try {
            const live = await db.get<{ canonical_user_id: string }>(
                `SELECT canonical_user_id FROM witness_devices WHERE atgames_unique_id = ? AND revoked_at IS NULL`,
                deviceId,
            );
            if (live && live.canonical_user_id !== canonicalUserId) {
                // W131.1 - a CO-OWNER re-pairing a live device (assertPairingAllowed
                // let them through) rotates the token only: the device keeps the
                // account that paired it, its paired date and its update switches.
                await db.run(
                    `UPDATE witness_devices SET token_hash = ?, atgames_username = ?, device_type = ?
                      WHERE atgames_unique_id = ?`,
                    tokenHash, input.atgamesUsername || null, deviceType, deviceId,
                );
            } else await db.run(
                // D27: a first pairing is a takeover when somebody who deleted their
                // account was on the device days ago (their place is all that is left).
                `INSERT INTO witness_devices (atgames_unique_id, canonical_user_id, atgames_username, device_type, token_hash, revoked_at, taken_over_at)
                 VALUES (?, ?, ?, ?, ?, NULL,
                         CASE WHEN EXISTS (SELECT 1 FROM witness_device_players WHERE device_id = ? AND canonical_user_id <> ?) THEN datetime('now') END)
                 ON CONFLICT(atgames_unique_id) DO UPDATE SET
                    canonical_user_id = excluded.canonical_user_id,
                    atgames_username = excluded.atgames_username,
                    device_type = excluded.device_type,
                    token_hash = excluded.token_hash,
                    -- W97: an unpaired device taken by ANOTHER account is a new
                    -- pairing for that account, so it dates from now; the same
                    -- owner's re-pair keeps its date.
                    paired_at = CASE WHEN witness_devices.canonical_user_id <> excluded.canonical_user_id
                                     THEN datetime('now') ELSE witness_devices.paired_at END,
                    -- D27: no game from before this moment is the new account's.
                    taken_over_at = CASE WHEN witness_devices.canonical_user_id <> excluded.canonical_user_id
                                         THEN datetime('now') ELSE witness_devices.taken_over_at END,
                    -- W100: the update switches are the PLAYER's choice, so a
                    -- device taken by another account starts from the defaults.
                    auto_update = CASE WHEN witness_devices.canonical_user_id <> excluded.canonical_user_id
                                       THEN 1 ELSE witness_devices.auto_update END,
                    test_builds = CASE WHEN witness_devices.canonical_user_id <> excluded.canonical_user_id
                                       THEN 0 ELSE witness_devices.test_builds END,
                    revoked_at = NULL`,
                deviceId, canonicalUserId, input.atgamesUsername || null, deviceType, tokenHash, deviceId, canonicalUserId,
            );
            await WitnessDevicePlayersService.onPaired(db, { deviceId, pairerId: canonicalUserId, wasLive: !!live });
            if (input.inTransaction) await input.inTransaction(db);
            await db.exec('COMMIT');
        } catch (err) {
            await db.exec('ROLLBACK').catch(() => {});
            throw err;
        }

        await WitnessService.stampDeviceModel(deviceId, input.modelInput);
        logInfo(`Witness: ${deviceType} device ${deviceId} paired to ${canonicalUserId}`);
        void ActivityLogService.recordForDevice(deviceId, canonicalUserId, {
            category: 'device', eventType: 'device_paired',
            summary: `${deviceType === 'desktop' ? 'Castcade PC' : 'Witness cabinet'} paired`,
        });
        return token;
    }

    /**
     * W103 (v2.248.0, ADR 0040 addendum) - pair by phone, step 1. The cabinet
     * asks for a short user code (shown as a QR code for
     * `https://arcaid.app/pair/<code>`) and a poll secret it keeps. Only the
     * secret's SHA-256 is stored. A new start for the same device id expires
     * that device's earlier unconsumed requests. Same input rules as the typed
     * flow: a trimmed non-empty device id (`CODE_INVALID`), a known type
     * (`DEVICE_TYPE_INVALID`).
     */
    static async startPairRequest(
        rawDeviceId: string, atgamesUsername: string | null,
        deviceType: string = 'atgames',
        modelInput: DeviceModelInput = {},
    ): Promise<{ code: string; poll: string }> {
        const deviceId = (rawDeviceId || '').trim();
        if (!deviceId) throw new WitnessPairError('CODE_INVALID', 'A device id is required');
        if (!isWitnessDeviceType(deviceType)) {
            throw new WitnessPairError('DEVICE_TYPE_INVALID', `Unknown device type; expected one of ${WITNESS_DEVICE_TYPES.join(', ')}`);
        }
        await WitnessService.pruneExpiredCodes();

        const db = await getDatabase();
        await db.run(
            `UPDATE witness_pair_requests SET expires_at = datetime('now')
              WHERE device_id = ? AND consumed_at IS NULL AND expires_at > datetime('now')`,
            deviceId,
        );

        const poll = randomBytes(16).toString('hex');
        const pollHash = hashToken(poll);
        const model = parseDeviceModel(modelInput.model, 32);
        const modelName = parseDeviceModel(modelInput.modelName, 64);
        // Expiry in SQLite's own datetime text, like `createPairingCode`.
        for (let attempt = 0; attempt < 6; attempt++) {
            const code = makeCode();
            try {
                await db.run(
                    `INSERT INTO witness_pair_requests
                        (user_code, poll_hash, device_id, atgames_username, device_type, device_model, device_model_name, expires_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now', ?))`,
                    code, pollHash, deviceId, atgamesUsername || null, deviceType, model, modelName,
                    `+${PAIR_REQUEST_TTL_SEC} seconds`,
                );
                logInfo(`Witness: ${deviceType} device ${deviceId} started a phone pairing`);
                return { code, poll };
            } catch {
                // PK clash - try another code.
            }
        }
        throw new Error('Witness: could not mint a unique pair request code');
    }

    /**
     * W103 - pair by phone, the cabinet's poll. The pairing is PERFORMED here,
     * once a player approved: the request is claimed (consumed), the pairing
     * rules run again, and the device row is written through the same core as
     * the typed flow, so the plaintext token is returned once and never
     * stored. Unknown / expired / consumed / wrong device or secret all answer
     * `expired`; a refusal by the pairing rules consumes the request.
     */
    static async pollPairRequest(rawDeviceId: string, rawPoll: string): Promise<PairPollResult> {
        const deviceId = (rawDeviceId || '').trim();
        const poll = (rawPoll || '').trim().toLowerCase();
        if (!deviceId || !POLL_SECRET_RE.test(poll)) return { status: 'expired' };

        const db = await getDatabase();
        const row = await db.get<PairRequestRow & { is_expired: number }>(
            `SELECT *, (expires_at <= datetime('now')) AS is_expired
               FROM witness_pair_requests WHERE device_id = ? AND poll_hash = ?`,
            deviceId, hashToken(poll),
        );
        if (!row || row.consumed_at || row.is_expired) return { status: 'expired' };
        if (!row.approved_by) return { status: 'pending' };

        // Claim first, so two polls in flight can never both pair.
        const claim = await db.run(
            `UPDATE witness_pair_requests SET consumed_at = datetime('now')
              WHERE user_code = ? AND consumed_at IS NULL AND approved_by IS NOT NULL AND expires_at > datetime('now')`,
            row.user_code,
        );
        if ((claim.changes ?? 0) !== 1) return { status: 'expired' };
        const canonicalUserId = row.approved_by;
        const unclaim = () => db.run(
            `UPDATE witness_pair_requests SET consumed_at = NULL WHERE user_code = ?`, row.user_code,
        ).catch(() => {});

        try {
            await WitnessService.assertPairingAllowed(deviceId, canonicalUserId);
        } catch (err) {
            if (err instanceof WitnessPairError && (err.code === 'DEVICE_CONFLICT' || err.code === 'DEVICE_LIMIT')) {
                logInfo(`Witness: phone pairing of device ${deviceId} refused at poll (${err.code})`);
                return { status: 'refused', code: err.code };
            }
            await unclaim();
            throw err;
        }

        let token: string;
        try {
            token = await WitnessService.writePairedDevice({
                deviceId, canonicalUserId,
                atgamesUsername: row.atgames_username,
                deviceType: row.device_type === 'desktop' ? 'desktop' : 'atgames',
                modelInput: { model: row.device_model ?? undefined, modelName: row.device_model_name ?? undefined },
            });
        } catch (err) {
            // Nothing was written; let the cabinet's next poll try again.
            await unclaim();
            throw err;
        }

        const account = await WitnessService.cabinetAccountFor(canonicalUserId);
        return account ? { status: 'approved', token, account } : { status: 'approved', token };
    }

    /**
     * W103 - what the player's confirm page shows for a code. Null for
     * unknown / expired / consumed, and for a request another player already
     * approved. `status` is `approved` only when the CALLER approved it.
     */
    static async getPairRequest(canonicalUserId: string, rawCode: string): Promise<PairRequestView | null> {
        const row = await WitnessService.livePairRequest(rawCode);
        if (!row) return null;
        if (row.approved_by && row.approved_by !== canonicalUserId) return null;
        const db = await getDatabase();
        // W131.1 - a co-owner's live device is theirs too.
        const mine = await db.get(
            `SELECT 1 FROM witness_devices d
              WHERE d.atgames_unique_id = ?
                AND (d.canonical_user_id = ?
                  OR (d.revoked_at IS NULL AND EXISTS (
                        SELECT 1 FROM witness_device_players p
                         WHERE p.device_id = d.atgames_unique_id AND p.canonical_user_id = ?
                           AND p.role = 'owner' AND p.removed_at IS NULL)))`,
            row.device_id, canonicalUserId, canonicalUserId,
        );
        return {
            code: row.user_code,
            deviceType: row.device_type === 'desktop' ? 'desktop' : 'atgames',
            deviceModel: row.device_model,
            deviceModelName: row.device_model_name,
            deviceTail: row.device_id.slice(-4),
            atgamesUsername: row.atgames_username,
            expiresAt: sqliteUtcToIso(row.expires_at),
            status: row.approved_by === canonicalUserId ? 'approved' : 'pending',
            alreadyYours: !!mine,
        };
    }

    /**
     * W103 - the player approves a code. True = approved by the caller (a
     * repeat is fine); false = unknown / expired / consumed / approved by
     * someone else. The pairing rules run here too (`DEVICE_CONFLICT` /
     * `DEVICE_LIMIT` thrown, the request left pending) and again when the
     * cabinet polls, which is when the pairing happens.
     */
    static async approvePairRequest(canonicalUserId: string, rawCode: string): Promise<boolean> {
        const row = await WitnessService.livePairRequest(rawCode);
        if (!row) return false;
        if (row.approved_by) return row.approved_by === canonicalUserId;

        await WitnessService.assertPairingAllowed(row.device_id, canonicalUserId);

        const db = await getDatabase();
        const res = await db.run(
            `UPDATE witness_pair_requests SET approved_by = ?, approved_at = datetime('now')
              WHERE user_code = ? AND approved_by IS NULL AND consumed_at IS NULL AND expires_at > datetime('now')`,
            canonicalUserId, row.user_code,
        );
        if ((res.changes ?? 0) === 1) {
            logInfo(`Witness: phone pairing of device ${row.device_id} approved by ${canonicalUserId}`);
            return true;
        }
        const now = await db.get<{ approved_by: string | null }>(
            `SELECT approved_by FROM witness_pair_requests WHERE user_code = ? AND consumed_at IS NULL`, row.user_code,
        );
        return now?.approved_by === canonicalUserId;
    }

    /** An unconsumed, unexpired pair request by its user code (upper-cased, trimmed), or null. */
    private static async livePairRequest(rawCode: string): Promise<PairRequestRow | null> {
        const code = (rawCode || '').trim().toUpperCase();
        if (!code || code.length > 16) return null;
        const db = await getDatabase();
        const row = await db.get<PairRequestRow>(
            `SELECT * FROM witness_pair_requests
              WHERE user_code = ? AND consumed_at IS NULL AND expires_at > datetime('now')`,
            code,
        );
        return row ?? null;
    }

    /**
     * Record one witnessed table session from the device (GET). Returns false
     * when the device/token is unknown, revoked, or mismatched — the ROUTE
     * turns that into a 401 and the rate limiter caps abuse; this method never
     * reveals which of the two was wrong.
     *
     * Idempotent: a repeated (device, table, launch) is a no-op success, so the
     * device may safely retry a GET whose response it never saw.
     */
    static async recordObservation(input: {
        atgamesUniqueId: string;
        token: string;
        tableName: string;
        launchTs: number;
        exitTs?: number | null;
        durationSec?: number | null;
        /**
         * `'retro'` = derived after the fact from on-disk traces rather than
         * seen live by the resident beacon. ANY other value (including absent)
         * is `'live'` — a tag this permissive must fail closed to the stronger
         * claim being the DEFAULT, never to a caller's typo silently marking a
         * live report as retro. Same trust either way (ADR 0021); the column
         * exists so the distinction survives for later analysis.
         */
        via?: string | null;
        /**
         * What the observation IS: the beacon's table `'session'` (default) or
         * one `'game'` inside it, filed by the VPX score ingest. The two are
         * keyed apart because the first game of a sitting starts at the same
         * second the session does — on a (device, table, launch) key alone the
         * game row collided with the session row and was swallowed, so game 1
         * of every multi-game sitting had no observation whose exit matched
         * its score and verified as `unwitnessed` (round 8, 2026-09-06).
         */
        kind?: 'session' | 'game';
        /**
         * `'exit'` (v2.158.0) — this GAME row is an EXIT SAMPLE: a no-ROM
         * table's single score reading taken when the player left, with no
         * game start of its own. Its `launch_ts` is the SESSION's launch (the
         * earliest the game could have begun), substituted by the cabinet.
         * The verify join reads it to refuse `flagged` on evidence that
         * cannot tell a geared-up game from a clean one (ADR 0022 addendum).
         * NULL = a fully observed game or session.
         */
        sample?: 'exit' | null;
        /**
         * v2.160.0 — the launcher's ball-1 restart tally for this GAME
         * (`restarts=N` on the wire since rc8), and whether the score sent was
         * a ball-sum FLOOR because the launcher wrote 0 for one ball. Game
         * rows only; informational, surfaced on the verdict, never a gate.
         */
        restarts?: number | null;
        partial?: boolean | null;
        /** W131.2 - `player=<slot>` the device held at the launch (raw). */
        player?: unknown;
        /** W131.2 - `clock_offset` (raw): device clock + offset = server clock. */
        clockOffset?: unknown;
    }): Promise<boolean> {
        const deviceId = (input.atgamesUniqueId || '').trim();
        const table = (input.tableName || '').trim();
        if (!deviceId || !input.token || !table || !Number.isFinite(input.launchTs)) return false;

        const auth = await WitnessService.authenticateDevice(deviceId, input.token);
        if (!auth) return false;
        // W131.2 (ADR 0045) - the observation is filed under the PLAY's player.
        // The verify join matches by device as well (a session is a fact about
        // the cabinet), so this only decides whose history it reads as.
        const attribution = await WitnessService.attribute(deviceId, auth, {
            slot: input.player, startedTs: input.launchTs, clockOffset: input.clockOffset,
        });
        const device = { ...auth, canonical_user_id: attribution.userId };

        // W136 (ADR 0048) - a table opened while its player sends scores nowhere
        // leaves no session and no activity rows. Judged on the LAUNCH, so the
        // exit report of the same session always gets the same answer.
        const { WitnessNowhereService, playStartOnServer } = await import('./WitnessNowhereService.js');
        // D24, D27 - nor does one that is nobody's now.
        if (attribution.kind === 'gone' || await WitnessNowhereService.isOn(
            deviceId, device.canonical_user_id, playStartOnServer(input.launchTs, input.clockOffset),
        )) {
            await WitnessService.touchDevice(deviceId);
            return true;
        }

        const launch = Math.floor(input.launchTs);
        const exit = input.exitTs != null && Number.isFinite(input.exitTs) ? Math.floor(input.exitTs) : null;
        const duration = input.durationSec != null && Number.isFinite(input.durationSec)
            ? Math.floor(input.durationSec)
            : (exit != null ? exit - launch : null);
        const via = input.via === 'retro' ? 'retro' : 'live';
        const kind = input.kind === 'game' ? 'game' : 'session';
        const sample = input.sample === 'exit' ? 'exit' : null;
        const restarts = input.restarts != null && Number.isFinite(input.restarts) && input.restarts >= 0
            ? Math.floor(input.restarts) : null;
        const partial = input.partial == null ? null : (input.partial ? 1 : 0);

        await WitnessService.upsertObservation({
            deviceId, userId: device.canonical_user_id, table, launch, exit, duration, via, kind, sample, restarts, partial,
        });
        await WitnessService.touchDevice(deviceId);
        // G14 (ADR 0037) - a table SESSION's launch and exit are device rows
        // (game rows are filed by the score ingest itself and are not shown).
        // Keyed so a retried GET writes nothing new.
        if (kind === 'session') {
            void ActivityLogService.recordForDevice(deviceId, device.canonical_user_id, exit == null ? {
                category: 'device', eventType: 'table_launched', tableName: table,
                summary: `Launched ${table}`,
                details: { launchTs: launch, via },
                dedupeKey: `launch:${deviceId}:${launch}:${table}`,
            } : {
                category: 'device', eventType: 'table_exited', tableName: table,
                summary: `Exited ${table}${duration != null ? ` after ${Math.round(duration / 60)} min` : ''}`,
                details: { launchTs: launch, exitTs: exit, durationSec: duration, via },
                dedupeKey: `exit:${deviceId}:${launch}:${table}`,
            });
        }
        return true;
    }

    /**
     * The GAME observation of a score that landed (see `recordVpxScore`), for a
     * play whose player is already decided: one sent straight away, or a
     * private play its player posted later (W140).
     */
    static async storeGameObservation(g: {
        deviceId: string; canonicalUserId: string; tableName: string;
        startedTs: number; endedTs: number; durationSec: number | null;
        reason: string | null; via: string | null; restarts: number | null; partial: boolean | null;
    }): Promise<void> {
        const table = g.tableName.trim();
        if (!table || !Number.isFinite(g.startedTs)) return;
        const launch = Math.floor(g.startedTs);
        const exit = Number.isFinite(g.endedTs) ? Math.floor(g.endedTs) : null;
        await WitnessService.upsertObservation({
            deviceId: g.deviceId, userId: g.canonicalUserId, table, launch, exit,
            duration: g.durationSec != null && Number.isFinite(g.durationSec)
                ? Math.floor(g.durationSec) : (exit != null ? exit - launch : null),
            via: g.via === 'retro' ? 'retro' : 'live',
            kind: 'game',
            // v2.158.0 — a no-ROM table's exit sample carries the SESSION
            // launch as its start (the cabinet has nothing finer). Mark the
            // row so the verify join knows this launch is a bound, not a
            // measurement; before this the server logged `reason` and
            // dropped it, and an exit sample from a table opened before
            // the round read as `flagged` (SPRINT_STATUS #144/#150).
            sample: g.reason === 'exit_sample' ? 'exit' : null,
            restarts: g.restarts != null && Number.isFinite(g.restarts) && g.restarts >= 0 ? Math.floor(g.restarts) : null,
            partial: g.partial == null ? null : (g.partial ? 1 : 0),
        });
    }

    /** The one write of `witness_observations`. */
    private static async upsertObservation(o: {
        deviceId: string; userId: string; table: string; launch: number; exit: number | null; duration: number | null;
        via: 'live' | 'retro'; kind: 'session' | 'game'; sample: 'exit' | null; restarts: number | null; partial: number | null;
    }): Promise<void> {
        const db = await getDatabase();
        await db.run(
            `INSERT INTO witness_observations
                (atgames_unique_id, canonical_user_id, table_name, launch_ts, exit_ts, duration_sec, via, kind, sample, restarts, partial)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(atgames_unique_id, table_name, launch_ts, kind) DO UPDATE SET
                exit_ts = COALESCE(excluded.exit_ts, witness_observations.exit_ts),
                duration_sec = COALESCE(excluded.duration_sec, witness_observations.duration_sec),
                sample = COALESCE(witness_observations.sample, excluded.sample),
                restarts = COALESCE(witness_observations.restarts, excluded.restarts),
                partial = COALESCE(witness_observations.partial, excluded.partial)`,
            // `via` is deliberately absent from the DO UPDATE: first writer
            // wins. A retro sweep that re-reports a session the beacon already
            // saw live must not downgrade it, and a live report arriving after
            // a retro row must not overstate what was actually observed.
            // `sample` follows the same first-writer rule: once a row is known
            // to be an exit sample a re-send cannot promote it to a full game.
            o.deviceId, o.userId, o.table, o.launch, o.exit, o.duration, o.via, o.kind, o.sample, o.restarts, o.partial,
        );
    }

    /**
     * Record one round-start CHECK-IN from the device (GET) — tier 2 of the
     * three-tier trust model (ADR 0021).
     *
     * These cabinets run one thing at a time: the Witness app being in the
     * FOREGROUND at time T proves no table was mid-session at T. So a score
     * exited after a check-in that happened at/after the round opened was
     * necessarily launched inside the window, even when the beacon produced no
     * session observation to join.
     *
     * The timestamp is the SERVER's and only ever the server's — that is the
     * entire point. A device-supplied time would make the attestation a
     * self-report, and tier 2 would prove nothing.
     *
     * Returns false for unknown / revoked / wrong-token, exactly like
     * `recordObservation`, so the ROUTE can answer with one undifferentiated
     * 401. Repeated check-ins are expected and are NOT deduped: each one is
     * another attestation point, and more of them can only ever help.
     */
    static async recordCheckin(
        atgamesUniqueId: string, token: string, appVersion?: unknown, modelInput: DeviceModelInput = {},
        opts: { clockOffset?: unknown; appBuild?: unknown } = {},
    ): Promise<{ ts: string; canonicalUserId: string } | null> {
        const deviceId = (atgamesUniqueId || '').trim();
        if (!deviceId || !token) return null;

        const auth = await WitnessService.authenticateDevice(deviceId, token);
        if (!auth) return null;
        // W131.2 - a check-in is filed under who is playing NOW on the server's
        // session (it proves the cabinet idle, which the verify join credits
        // to everyone on it), so a switch made on the web shows here at once.
        const device = {
            ...auth,
            canonical_user_id: (await WitnessService.attribute(deviceId, auth, { clockOffset: opts.clockOffset })).userId,
        };

        const db = await getDatabase();
        const res = await db.run(
            `INSERT INTO witness_checkins (atgames_unique_id, canonical_user_id, server_ts)
             VALUES (?, ?, datetime('now'))`,
            deviceId, device.canonical_user_id,
        ) as { lastID?: number };
        await WitnessService.touchDevice(deviceId);
        await WitnessService.stampAppVersion(deviceId, appVersion, opts.appBuild);
        await WitnessService.stampDeviceModel(deviceId, modelInput);

        const stored = await db.get<{ server_ts: string }>(
            'SELECT server_ts FROM witness_checkins WHERE id = ?', res.lastID,
        );
        // G14 (ADR 0037) - at most one check-in row per device per 10 minutes:
        // the app checks in on every foreground, and the log is for people.
        void ActivityLogService.recordForDevice(deviceId, device.canonical_user_id, {
            category: 'device', eventType: 'device_checkin',
            summary: 'Device checked in',
            dedupeKey: `checkin:${deviceId}:${Math.floor(Date.now() / 600_000)}`,
        });
        return { ts: stored?.server_ts ?? '', canonicalUserId: device.canonical_user_id };
    }

    /**
     * Record one VPXS score the Witness read off the cabinet's own stick (P9).
     *
     * Same device-token auth and same undifferentiated failure as the other two
     * device-facing writers, for the same reason. What differs is that this one
     * can succeed at AUTHENTICATION and still decline to record: a score whose
     * table matches no open game of this player is a perfectly normal event
     * (they played something that is not in a tournament), and the device must
     * be told "accepted, not matched" rather than "unauthorised", or it would
     * retry forever against a wall.
     *
     * Returns `null` ONLY for an auth failure, so the route can keep answering
     * a bare 401 for that and 200 for everything else.
     */
    static async recordVpxScore(input: {
        atgamesUniqueId: string;
        token: string;
        tableName: string;
        rom?: string | null;
        slug?: string | null;
        score: number;
        startedTs: number;
        endedTs: number;
        durationSec?: number | null;
        reason?: string | null;
        via?: string | null;
        restarts?: number | null;
        partial?: boolean | null;
        /** v2.165.0 (ADR 0027) — what the Castcade companion measured; null from a cabinet. */
        evidence?: import('../utils/sanctionedRules.js').WitnessEvidence | null;
        /** v2.166.0 — `pc` | `vr_headset` from a desktop; ignored from a cabinet. */
        playDevice?: import('./VpxScoreIngestService.js').PlayDevice | null;
        /** v2.167.0 (ADR 0029) — the game START's key from `/witness/attempt`. */
        attemptKey?: string | null;
        /** v2.180.0 (W48) — the launcher's per-ball points for this game, raw (cabinet 1.0.6+). */
        ballPoints?: number[] | null;
        /** v2.189.0 (W49) — quit before game over (Castcade companion); null = unknown. */
        quit?: import('../utils/quitEvidence.js').QuitEvidence | null;
        /** W72 (v2.205.0) - the launcher's raw scoreserver line (`record=`), signed by the LU ScoreServer; null when not sent. */
        forwardedRecord?: string | null;
        /** W131.2 - `player=<slot>` the device held at game start (raw). */
        player?: unknown;
        /** W131.2 - `clock_offset` (raw): device clock + offset = server clock. */
        clockOffset?: unknown;
    }): Promise<(import('./VpxScoreIngestService.js').VpxIngestResult & { deviceType: WitnessDeviceType }) | null> {
        const deviceId = (input.atgamesUniqueId || '').trim();
        if (!deviceId || !input.token) return null;

        const auth = await WitnessService.authenticateDevice(deviceId, input.token);
        if (!auth) return null;
        // W131.2 (ADR 0045) - the score is the PLAY's player's: everything below
        // (routing, matching, attempts, boards, Global, the trail) is theirs.
        const attribution = await WitnessService.attribute(deviceId, auth, {
            slot: input.player, attemptKey: input.attemptKey ?? null,
            startedTs: input.startedTs, clockOffset: input.clockOffset,
        });
        const device = { ...auth, canonical_user_id: attribution.userId };
        // D24, D27 - its player deleted their account or cannot be told any more, or
        // it is from before this pairing: nobody's score now, and never the score
        // of whoever is on the device. Not filed anywhere; the log names nobody.
        if (attribution.kind === 'gone') {
            await WitnessService.touchDevice(deviceId);
            const reason = attribution.reason ?? PLAYER_GONE_TEXT;
            logInfo(`VPX ingest: a late game from device ${deviceId} is nobody's - ${reason}`);
            return { status: 'no_match', reason, deviceType: device.device_type };
        }

        // What the ingest takes, minus where the device sends. W140 keeps it
        // whole for a private play, so a later post has everything.
        const play = {
            canonicalUserId: device.canonical_user_id,
            attribution: { kind: attribution.kind, sessionId: attribution.sessionId },
            // v2.163.0 — what kind of machine this is decides the score's
            // `device`/`platform` provenance (cabinet → atgames/vpxs, desktop →
            // pc/vpx). Never inferred from the table or the name.
            deviceType: device.device_type,
            deviceId,
            evidence: input.evidence ?? null,
            playDevice: input.playDevice ?? null,
            attemptKey: input.attemptKey ?? null,
            restarts: input.restarts ?? null,
            ballPoints: input.ballPoints ?? null,
            quit: input.quit ?? null,
            forwardedRecord: input.forwardedRecord ?? null,
            tableName: (input.tableName || '').trim(),
            rom: input.rom ?? null,
            slug: input.slug ?? null,
            score: input.score,
            startedTs: input.startedTs,
            endedTs: input.endedTs,
            durationSec: input.durationSec ?? null,
            reason: input.reason ?? null,
        };

        // W136 (ADR 0048) - the game started while its player sends scores
        // nowhere: it stops HERE, before the ingest, whose every outcome writes
        // a trail row. No score, attempt, observation, activity row or log line.
        // W140 (ADR 0052): it is kept for that player alone.
        const { playStartOnServer, SENDS_NOWHERE_TEXT } = await import('./WitnessNowhereService.js');
        const target = await WitnessService.getDeviceTarget(deviceId, device.canonical_user_id, {
            atSec: playStartOnServer(input.startedTs, input.clockOffset) ?? playStartOnServer(input.endedTs, input.clockOffset),
        });
        if (target.nowhere) {
            const { WitnessPrivatePlayService } = await import('./WitnessPrivatePlayService.js');
            await WitnessPrivatePlayService.hold(play, { via: input.via ?? null, partial: input.partial ?? null });
            await WitnessService.touchDevice(deviceId);
            return { status: 'no_match', reason: SENDS_NOWHERE_TEXT, deviceType: device.device_type };
        }

        const { VpxScoreIngestService } = await import('./VpxScoreIngestService.js');
        const ingested = await VpxScoreIngestService.ingest({ ...play, target });
        const result = { ...ingested, deviceType: device.device_type };

        // A matched VPX score also files its own OBSERVATION, and that is the
        // whole reason the verify layer needs no VPX-specific rule:
        //
        // The launcher's record carries the GAME's start and end, which is
        // finer-grained than the table SESSION the resident detector sees — one
        // VPX session routinely contains several games. Verifying a VPX score
        // against the session's launch time would flag every second and third
        // game of a legitimate sitting, because the session began before the
        // round did. Filing the game itself as an observation makes the
        // existing tier-1 join answer the right question: the exit matches the
        // score's timestamp exactly, and the launch it compares against the
        // round start is the GAME's launch.
        // A `'suppressed'` play (ADR 0024 — the player deleted it) files NO
        // observation: there is no score left for it to witness.
        if (result.status === 'ingested' || result.status === 'duplicate') {
            await WitnessService.storeGameObservation({
                deviceId, canonicalUserId: device.canonical_user_id, tableName: play.tableName,
                startedTs: input.startedTs, endedTs: input.endedTs, durationSec: input.durationSec ?? null,
                reason: input.reason ?? null, via: input.via ?? null,
                restarts: input.restarts ?? null, partial: input.partial ?? null,
            });
        } else if (result.status === 'no_match' || result.status === 'invalid' || result.status === 'not_sanctioned' || result.status === 'attempt_refused') {
            // A 200 the device will never retry, so this line is the ONLY
            // trace the score leaves. Round 8 (2026-09-06) lost two of six
            // scores to a cabinet-side naming bug (`table=t2_l8`) and the
            // prod log showed nothing at all — the diagnosis had to come from
            // the cabinet's own log. Name everything the matcher was given.
            logWarn(
                `VPX ingest: ${result.status} for ${device.canonical_user_id} — ` +
                `table="${(input.tableName || '').trim()}" rom="${input.rom ?? ''}" slug="${input.slug ?? ''}" ` +
                `score=${input.score} ended=${input.endedTs}` +
                (result.reason ? ` (${result.reason})` : ''),
            );
        }

        await WitnessService.touchDevice(deviceId);
        return result;
    }

    /**
     * Limited attempts (v2.167.0, ADR 0029): the companion reports a game
     * START the moment it happens. Same device-token auth as the score call
     * and the same `null` = bare 401 contract. The game is decided by the
     * score call's own matching (`VpxScoreIngestService.match`), so an attempt
     * and its score cannot land on different games; the window is tested
     * against the START.
     *
     * Answers `counted` / `over_limit` (AttemptService), `unlimited` when
     * the matched game's tournament has no limit (nothing recorded), or
     * `no_match` (no open game, or two — never a guess).
     */
    static async recordAttempt(input: {
        atgamesUniqueId: string;
        token: string;
        tableName: string;
        rom?: string | null;
        slug?: string | null;
        startedTs: number;
        key: string;
        players?: number | null;
        evidence?: import('../utils/sanctionedRules.js').WitnessEvidence | null;
        playDevice?: import('./VpxScoreIngestService.js').PlayDevice | null;
        /** Cabinet only (1.0.4): the end of a game it detected but cannot score. */
        endedTs?: number | null;
        /** Cabinet only: `no_score` | `short_game` — stored as the row's note. */
        reason?: string | null;
        /** W131.2 - `player=<slot>` the device held at game start (raw). */
        player?: unknown;
        /** W131.2 - `clock_offset` (raw): device clock + offset = server clock. */
        clockOffset?: unknown;
    }): Promise<{
        status: 'counted' | 'over_limit' | 'unlimited' | 'no_match' | 'invalid';
        game: string | null;
        attempt: number | null;
        of: number | null;
        remaining: number | null;
        late: boolean;
        reason?: string;
        /** W126 — set when the start was filed as a practice game (status `no_match`, no attempt used). */
        practice?: import('./AttemptService.js').PracticeCount;
    } | null> {
        const deviceId = (input.atgamesUniqueId || '').trim();
        if (!deviceId || !input.token) return null;

        const auth = await WitnessService.authenticateDevice(deviceId, input.token);
        if (!auth) return null;

        const empty = { game: null, attempt: null, of: null, remaining: null, late: false };
        const startedTs = Math.floor(Number(input.startedTs));
        const key = (input.key || '').trim();
        if (!Number.isFinite(startedTs) || startedTs <= 0 || !key) {
            await WitnessService.touchDevice(deviceId);
            return { status: 'invalid', ...empty, reason: !key ? 'key missing' : 'start timestamp missing' };
        }
        // W131.2 (ADR 0045) - the START is the play's player's; a resend of the
        // same key keeps the player it was first credited to.
        const attribution = await WitnessService.attribute(deviceId, auth, {
            slot: input.player, attemptKey: key, startedTs, clockOffset: input.clockOffset,
        });
        const device = { ...auth, canonical_user_id: attribution.userId };
        if (attribution.kind === 'gone') { // D24, D27, as for the score
            await WitnessService.touchDevice(deviceId);
            return { status: 'no_match', ...empty, reason: attribution.reason ?? PLAYER_GONE_TEXT };
        }

        // W136 (ADR 0048) - the same test as the score call, so a game start and
        // its score cannot disagree. Not a new wire status.
        const { playStartOnServer, SENDS_NOWHERE_TEXT } = await import('./WitnessNowhereService.js');
        const target = await WitnessService.getDeviceTarget(deviceId, device.canonical_user_id, {
            atSec: playStartOnServer(startedTs, input.clockOffset),
        });
        if (target.nowhere) {
            await WitnessService.touchDevice(deviceId);
            return { status: 'no_match', ...empty, reason: SENDS_NOWHERE_TEXT };
        }

        const { VpxScoreIngestService } = await import('./VpxScoreIngestService.js');
        const tableName = (input.tableName || '').trim();
        const matched = await VpxScoreIngestService.match({
            canonicalUserId: device.canonical_user_id,
            deviceType: device.device_type,
            target,
            deviceId,
            evidence: input.evidence ?? null,
            playDevice: input.playDevice ?? null,
            tableName,
            rom: input.rom ?? null,
            slug: input.slug ?? null,
            score: 0,
            startedTs,
            // The window is tested against the START: an attempt is a start.
            endedTs: startedTs,
        });
        await WitnessService.touchDevice(deviceId);
        if (matched.kind !== 'target') {
            return {
                status: 'no_match', ...empty,
                reason: matched.kind === 'ambiguous'
                    ? `"${tableName}" matches ${matched.count} open games — not guessing which`
                    : `no open game matched "${tableName}"`,
            };
        }
        // v2.175.0 (W37, ADR 0033): the play counts in every tournament it
        // matches, so its START uses an attempt in EACH limited one (the
        // attempt key is unique per game since migration 192). The answer is
        // the first limited tournament's, which is all the companion shows.
        const limited = matched.targets.filter(g => g.max_attempts != null && g.max_attempts >= 1 && g.tournament_id);
        if (limited.length === 0) {
            return { status: 'unlimited', ...empty, game: matched.target.name };
        }
        const { AttemptService, ATTEMPT_REFUSAL_TEXT, playIsStarted } = await import('./AttemptService.js');
        // W38 (ADR 0033 §4) — a table that needs "Start attempts" counts a game
        // only when it began at or after the player's press; before that the
        // start uses nothing (its score will go to Global, `not_started`).
        const needsStart = limited.filter(g => g.require_attempt_start === 1).map(g => g.id);
        const starts = needsStart.length > 0
            ? await AttemptService.startsFor(device.canonical_user_id, needsStart)
            : {};
        const counting = limited.filter(g => g.require_attempt_start !== 1 || playIsStarted(starts[g.id], startedTs));
        if (counting.length === 0) {
            // Not a new wire status: a pre-W38 companion already shows
            // `no_match` with its reason.
            return { status: 'no_match', ...empty, game: limited[0]!.name, reason: ATTEMPT_REFUSAL_TEXT.not_started };
        }
        let first: { status: 'counted' | 'over_limit'; game: string; attempt: number; of: number; remaining: number; late: boolean } | null = null;
        // W126 — a start inside the player's pause on a table is a practice
        // game there (decided inside `recordStart`, with the allowance). The
        // answer names an ATTEMPT when the start used one anywhere (the same
        // table in another tournament the player did not pause); only a start
        // that was practice everywhere is answered as practice.
        let firstPractice: { game: string; practice: import('./AttemptService.js').PracticeCount } | null = null;
        let noAttempt: { game: string; reason: string } | null = null;
        for (const game of counting) {
            const started = await AttemptService.recordStart({
                tournamentId: game.tournament_id!, gameId: game.id, gameRoomId: game.game_room_id,
                canonicalUserId: device.canonical_user_id, deviceId, key, limit: game.max_attempts!,
                startedTs, players: input.players ?? null, tableName, rom: input.rom ?? null,
                // A cabinet reports after the fact by design (an abandoned or short
                // game it could not score), so it is never late; its reason and
                // end ride on the row.
                cabinet: device.device_type !== 'desktop',
                endedTs: device.device_type !== 'desktop' ? (input.endedTs ?? null) : null,
                note: device.device_type !== 'desktop' ? (input.reason ?? null) : null,
            });
            if (!started) return { status: 'invalid', ...empty, reason: 'key missing' };
            if (started.status === 'unreported') {
                // W135.2 — its score is here already and was filed without a
                // start: no attempt is used and the score stays off the board.
                noAttempt ??= { game: game.name, reason: ATTEMPT_REFUSAL_TEXT.unreported };
                continue;
            }
            if (started.status === 'practice') {
                logInfo(
                    `Witness attempt: ${device.canonical_user_id} PRACTICE ${started.practice.n}` +
                    `${started.practice.of > 0 ? ` of ${started.practice.of}` : ''} on "${game.name}" ` +
                    `(tournament ${game.tournament_id}${started.resent ? ', resend' : ''})`,
                );
                firstPractice ??= { game: game.name, practice: started.practice };
                continue;
            }
            logInfo(
                `Witness attempt: ${device.canonical_user_id} ${started.status} ${started.attempt} of ${started.of} ` +
                `on "${game.name}" (tournament ${game.tournament_id}${started.late ? ', LATE' : ''}${started.resent ? ', resend' : ''})`,
            );
            first ??= {
                status: started.status, game: game.name,
                attempt: started.attempt, of: started.of, remaining: started.remaining, late: started.late,
            };
        }
        if (first) return first;
        // Not a new wire status (same reasoning as `not_started` above).
        if (!firstPractice) return { status: 'no_match', ...empty, ...noAttempt! };
        return {
            status: 'no_match', ...empty, game: firstPractice!.game,
            reason: ATTEMPT_REFUSAL_TEXT.practice, practice: firstPractice!.practice,
        };
    }

    /**
     * v2.188.0 (W45, ADR 0033 §4) — the device presses "Start attempts": the
     * device-token twin of the web button (`AttemptService.startForPlayer`).
     * Same auth and the same `null` = bare 401 contract as `recordAttempt`.
     *
     * The tables pressed are never re-derived here: they are the
     * `requireStart` games of `VpxScoreIngestService.openLimitedGames` — the
     * SAME candidates, routing, entry, window and device-exclusion filters the
     * ingest applies, and exactly what the heartbeat's attempts line lists as
     * NOT STARTED — so the press can never start a table a play from this
     * device would not land on. Naming a table (`table`/`rom`/`slug`/
     * `vps_game`) narrows the press to the games that table's play would land
     * on, decided by the score call's own `match` (one row per tournament it
     * matches, ADR 0033). The write is `AttemptService.startAttempts` with
     * `source: 'device'`: idempotent, the FIRST press wins.
     *
     * Answers `started` (at least one game in `started`, even if every one was
     * already started), `nothing_to_start` (no open start-required limited
     * game routes from this device), or `no_match` (a table was named and it
     * is not one of them). Never an error for a bad query: a cabinet never
     * retries a 200, and a desktop just shows the answer.
     */
    static async startAttemptsFromDevice(input: {
        atgamesUniqueId: string;
        token: string;
        tableName?: string | null;
        rom?: string | null;
        slug?: string | null;
        evidence?: import('../utils/sanctionedRules.js').WitnessEvidence | null;
        playDevice?: import('./VpxScoreIngestService.js').PlayDevice | null;
        nowSec?: number;
        /** W131.2 - `player=<slot>` the device holds (raw). */
        player?: unknown;
        /** W131.2 - `clock_offset` (raw). */
        clockOffset?: unknown;
        /** W126.3 - one table by its game id (the tile's per-table menu); beats a table name. */
        gameId?: string | null;
    }): Promise<{
        canonicalUserId: string;
        status: 'started' | 'nothing_to_start' | 'no_match';
        started: Array<{ game: string; gameId: string; tournamentId: string; startedTs: number; alreadyStarted: boolean }>;
        reason?: string;
    } | null> {
        const deviceId = (input.atgamesUniqueId || '').trim();
        if (!deviceId || !input.token) return null;

        const auth = await WitnessService.authenticateDevice(deviceId, input.token);
        if (!auth) return null;
        // W131.2 (ADR 0045) - the press is for whoever is playing now.
        const device = {
            ...auth,
            canonical_user_id: (await WitnessService.attribute(deviceId, auth, { slot: input.player, clockOffset: input.clockOffset })).userId,
        };

        const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
        const canonicalUserId = device.canonical_user_id;
        const { VpxScoreIngestService } = await import('./VpxScoreIngestService.js');
        const { AttemptService } = await import('./AttemptService.js');
        const target = await WitnessService.getDeviceTarget(deviceId, canonicalUserId);

        const open = (await VpxScoreIngestService.openLimitedGames({
            canonicalUserId, target, deviceType: device.device_type, playDevice: input.playDevice, nowTs: nowSec,
        })).filter(g => g.requireStart);
        await WitnessService.touchDevice(deviceId);
        if (open.length === 0) {
            return {
                canonicalUserId, status: 'nothing_to_start', started: [],
                reason: 'no limited-attempts table needing Start attempts is open for this device',
            };
        }

        const tableName = (input.tableName || '').trim();
        const named = !!(tableName || (input.rom || '').trim() || (input.slug || '').trim() || input.evidence?.vpsGame);
        let chosen = open;
        if (input.gameId) {
            // W126.3 - the tile names the table it showed: only that one, and only
            // while it is still one this device may start.
            chosen = open.filter(g => g.gameId === input.gameId);
            if (chosen.length === 0) {
                return {
                    canonicalUserId, status: 'no_match', started: [],
                    reason: 'that table does not need Start attempts now',
                };
            }
        } else if (named) {
            const label = tableName || input.rom || input.slug || input.evidence?.vpsGame || '';
            // The score call's own matching, at the press moment (a play
            // started now is what this press is for).
            const matched = await VpxScoreIngestService.match({
                canonicalUserId,
                deviceType: device.device_type,
                target,
                deviceId,
                evidence: input.evidence ?? null,
                playDevice: input.playDevice ?? null,
                tableName,
                rom: input.rom ?? null,
                slug: input.slug ?? null,
                score: 0,
                startedTs: nowSec,
                endedTs: nowSec,
            });
            const ids = new Set(matched.kind === 'target' ? matched.targets.map(t => t.id) : []);
            chosen = open.filter(g => ids.has(g.gameId));
            if (chosen.length === 0) {
                return {
                    canonicalUserId, status: 'no_match', started: [],
                    reason: matched.kind === 'ambiguous'
                        ? `"${label}" matches ${matched.count} open games — not guessing which`
                        : `"${label}" is not an open limited-attempts table needing Start attempts for this device`,
                };
            }
        }

        const before = await AttemptService.startsFor(canonicalUserId, chosen.map(g => g.gameId));
        const started = [];
        for (const game of chosen) {
            const startedTs = await AttemptService.startAttempts({
                tournamentId: game.tournamentId, gameId: game.gameId, canonicalUserId,
                source: 'device', nowSec,
            });
            started.push({
                game: game.gameName, gameId: game.gameId, tournamentId: game.tournamentId,
                startedTs, alreadyStarted: before[game.gameId] != null,
            });
            logInfo(
                `Witness attempt-start: ${canonicalUserId} ${before[game.gameId] != null ? 'already started' : 'started'} ` +
                `"${game.gameName}" (tournament ${game.tournamentId}) from device`,
            );
        }
        return { canonicalUserId, status: 'started', started };
    }

    /**
     * W126.3 (ADR 0043 amendment, owner 2026-11-29) - the cabinet tile's PAUSE
     * FOR PRACTICE / RESUME ATTEMPTS on one table, for whoever is playing now.
     * The press is the web's own (`AttemptService.pauseForPlayer` /
     * `resumeForPlayer`): the SERVER's clock at the press, never a device
     * time, and every refusal the web gives. Pause takes only a table among
     * this device's open limited games for that player (the ingest's filters);
     * Resume is never refused for a table that has closed (it only ends the
     * player's own open pause). Null for a bad token (bare 401).
     */
    static async practicePressFromDevice(input: {
        atgamesUniqueId: string;
        token: string;
        action: 'pause' | 'resume';
        gameId: string;
        player?: unknown;
        clockOffset?: unknown;
        playDevice?: import('./VpxScoreIngestService.js').PlayDevice | null;
        nowSec?: number;
    }): Promise<{
        canonicalUserId: string;
        status: 'paused' | 'resumed' | 'refused';
        code?: string;
        reason?: string;
        practiceLeft?: number | null;
    } | null> {
        const deviceId = (input.atgamesUniqueId || '').trim();
        if (!deviceId || !input.token) return null;
        const auth = await WitnessService.authenticateDevice(deviceId, input.token);
        if (!auth) return null;
        const canonicalUserId = (await WitnessService.attribute(deviceId, auth, { slot: input.player, clockOffset: input.clockOffset })).userId;
        const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
        await WitnessService.touchDevice(deviceId);

        const { AttemptService } = await import('./AttemptService.js');
        const db = await getDatabase();
        const row = await db.get<{ tournament_id: string; game_room_id: string | null }>(
            `SELECT g.tournament_id, t.game_room_id FROM games g JOIN tournaments t ON t.id = g.tournament_id WHERE g.id = ?`,
            input.gameId,
        );
        const refused = (code: string, reason: string) => ({ canonicalUserId, status: 'refused' as const, code, reason });
        if (!row || !row.game_room_id) return refused('NOT_FOUND', 'That table is not one you can pause here');

        if (input.action === 'resume') {
            const r = await AttemptService.resumeForPlayer({
                roomId: row.game_room_id, tournamentId: row.tournament_id, gameId: input.gameId, userId: canonicalUserId, nowSec,
            });
            if (!r.ok) return refused(r.code, r.message);
            return { canonicalUserId, status: 'resumed' };
        }

        const { VpxScoreIngestService } = await import('./VpxScoreIngestService.js');
        const target = await WitnessService.getDeviceTarget(deviceId, canonicalUserId);
        const open = await VpxScoreIngestService.openLimitedGames({
            canonicalUserId, target, deviceType: auth.device_type, playDevice: input.playDevice, nowTs: nowSec,
        });
        if (!open.some(g => g.gameId === input.gameId)) {
            return refused('NOT_OPEN', 'That table is not open for this cabinet now');
        }
        const r = await AttemptService.pauseForPlayer({
            roomId: row.game_room_id, tournamentId: row.tournament_id, gameId: input.gameId,
            userId: canonicalUserId, nowSec, source: 'device',
        });
        if (!r.ok) return refused(r.code, r.message);
        logInfo(`Witness attempt-pause: ${canonicalUserId} paused game ${input.gameId} from device`);
        return { canonicalUserId, status: 'paused', practiceLeft: r.practice.left };
    }

    /**
     * W131.2 (ADR 0045) - whose play a device report is. Called once per
     * report right after `authenticateDevice`; every path then uses the
     * returned account in place of the device's pairing account. A device
     * with one person on it gets that person (`only`), as before. Also stamps
     * the device as sending a clock offset (ruling 5). Never throws.
     *
     * D28 - a device paired by a Google login keeps naming that login after it is
     * linked to Discord, when its profile, rooms and settings are the linked
     * account's: so is the play.
     */
    private static async attribute(
        deviceId: string,
        auth: { canonical_user_id: string },
        hints: { slot?: unknown; attemptKey?: string | null; startedTs?: number | null; clockOffset?: unknown } = {},
    ): Promise<import('./WitnessPlaySessionService.js').PlayAttribution> {
        try {
            const { WitnessPlaySessionService, parseClockOffset, parsePlayerSlot } = await import('./WitnessPlaySessionService.js');
            const clockOffset = parseClockOffset(hints.clockOffset);
            await WitnessPlaySessionService.noteClockOffset(deviceId, clockOffset);
            const resolved = await WitnessPlaySessionService.resolve(deviceId, {
                slot: parsePlayerSlot(hints.slot),
                attemptKey: hints.attemptKey ?? null,
                startedTs: hints.startedTs ?? null,
                clockOffset,
            });
            if (resolved) return { ...resolved, userId: await IdentityLinkService.resolveCanonical(resolved.userId) };
        } catch (err) {
            logWarn(`Witness: attribution failed for ${deviceId} (${err instanceof Error ? err.message : String(err)})`);
        }
        return { userId: auth.canonical_user_id, kind: 'only', sessionId: null };
    }

    /**
     * The ONE device-token check. Both device-facing writers go through it so
     * they cannot drift on what "authenticated" means, and so neither can ever
     * reveal WHICH of device/token/revocation was wrong.
     */
    private static async authenticateDevice(
        deviceId: string, token: string,
    ): Promise<{ canonical_user_id: string; device_type: WitnessDeviceType } | null> {
        const db = await getDatabase();
        const device = await db.get<{
            canonical_user_id: string; token_hash: string; revoked_at: string | null; device_type: string | null;
        }>(
            `SELECT canonical_user_id, token_hash, revoked_at, device_type FROM witness_devices WHERE atgames_unique_id = ?`,
            deviceId,
        );
        if (!device || device.revoked_at || device.token_hash !== hashToken(token)) return null;
        // The type rides with the auth result because it is PROVENANCE: a
        // score's `device` column is decided by what kind of machine posted it
        // (v2.163.0), and the ingest must not have to look the row up again.
        return {
            canonical_user_id: device.canonical_user_id,
            device_type: device.device_type === 'desktop' ? 'desktop' : 'atgames',
        };
    }

    /**
     * The same device-token check for a caller outside this service that needs
     * only "is this a paired, unrevoked device, and whose": the Castcade match
     * relay (W8.4, `src/api/matchRelay.ts`). Trims the id like every other
     * entry point; null for unknown / revoked / wrong token, undifferentiated.
     * Read-only: it does not touch `last_seen_at`. Also the auth of the W99 /
     * W100 device routes (log upload, release fetch), which need the type.
     */
    static async verifyDevice(
        rawDeviceId: string, token: string,
    ): Promise<{ deviceId: string; canonicalUserId: string; deviceType: WitnessDeviceType } | null> {
        const deviceId = (rawDeviceId || '').trim();
        if (!deviceId || !token) return null;
        const device = await WitnessService.authenticateDevice(deviceId, token);
        return device ? { deviceId, canonicalUserId: device.canonical_user_id, deviceType: device.device_type } : null;
    }

    private static async touchDevice(deviceId: string): Promise<void> {
        const db = await getDatabase();
        await db.run(
            `UPDATE witness_devices SET last_seen_at = datetime('now') WHERE atgames_unique_id = ?`,
            deviceId,
        );
    }

    /**
     * The 1.0.4 cabinet's "still here" (v2.160.0). Stamps `heartbeat_at` and
     * `last_seen_at`; writes nothing else and attests nothing. Its only reader
     * is the event check-in lobby, which shows a cabinet that has gone quiet
     * since its check-in as "not responding" — and ONLY for cabinets that have
     * ever sent one, so a pre-1.0.4 cabinet is never read as offline.
     *
     * W100: `stagedVersion` is the heartbeat's `staged=` (a build the cabinet
     * has installed on its stick and will run when the tile is next opened);
     * see `stampStagedVersion`.
     */
    static async recordHeartbeat(
        atgamesUniqueId: string, token: string, appVersion?: unknown, modelInput: DeviceModelInput = {},
        stagedVersion?: unknown,
        opts: { clockOffset?: unknown; appBuild?: unknown; stagedBuild?: unknown } = {},
    ): Promise<{ canonicalUserId: string } | null> {
        const deviceId = (atgamesUniqueId || '').trim();
        if (!deviceId || !token) return null;
        const auth = await WitnessService.authenticateDevice(deviceId, token);
        if (!auth) return null;
        // W131.2 - the heartbeat speaks for whoever is playing now on the
        // server's session (how a switch made on the web reaches the device).
        const device = {
            ...auth,
            canonical_user_id: (await WitnessService.attribute(deviceId, auth, { clockOffset: opts.clockOffset })).userId,
        };
        const db = await getDatabase();
        // G14 (ADR 0037) - an online TRANSITION only: a heartbeat after none, or
        // after the stale window (HEARTBEAT_STALE_SEC, the lobby's own rule).
        // Never a row per heartbeat. The offline half is the per-minute sweep.
        const before = await db.get<{ stale: number | null }>(
            `SELECT CASE WHEN heartbeat_at IS NULL THEN 1
                         ELSE (strftime('%s', 'now') - strftime('%s', heartbeat_at)) > ? END AS stale
               FROM witness_devices WHERE atgames_unique_id = ?`,
            HEARTBEAT_STALE_SEC, deviceId,
        );
        await db.run(
            `UPDATE witness_devices SET heartbeat_at = datetime('now'), last_seen_at = datetime('now')
              WHERE atgames_unique_id = ?`,
            deviceId,
        );
        if (before?.stale) {
            void ActivityLogService.recordForDevice(deviceId, device.canonical_user_id, {
                category: 'device', eventType: 'device_online', summary: 'Device came online',
            });
        }
        await WitnessService.stampAppVersion(deviceId, appVersion, opts.appBuild);
        await WitnessService.stampDeviceModel(deviceId, modelInput);
        await WitnessService.stampStagedVersion(deviceId, stagedVersion, appVersion, opts.stagedBuild, opts.appBuild);
        return { canonicalUserId: device.canonical_user_id };
    }

    /**
     * W100 - remember the build the cabinet has staged (`staged=` on the
     * heartbeat). The cabinet sends it only while the build it RUNS is older,
     * so a heartbeat without it (or with one no newer than its own `v`) clears
     * the column: the staged build is running now, or there never was one. The
     * row is written only when the value changes. Best-effort: never fails the
     * heartbeat. W134: version and build together (`isNewerRelease`).
     */
    private static async stampStagedVersion(
        deviceId: string, rawStaged: unknown, rawRunning: unknown, rawStagedBuild: unknown, rawRunningBuild: unknown,
    ): Promise<void> {
        try {
            const staged = parseAppVersion(rawStaged);
            const running = parseAppVersion(rawRunning);
            const { isNewerRelease, parseReleaseBuild } = await import('../utils/witnessVersion.js');
            const stagedBuild = parseReleaseBuild(rawStagedBuild);
            const value = staged && (!running || isNewerRelease(
                { version: staged, build: stagedBuild }, { version: running, build: parseReleaseBuild(rawRunningBuild) },
            )) ? staged : null;
            const build = value ? stagedBuild : null;
            const db = await getDatabase();
            await db.run(
                `UPDATE witness_devices SET staged_version = ?, staged_build = ?
                  WHERE atgames_unique_id = ? AND (staged_version IS NOT ? OR staged_build IS NOT ?)`,
                value, build, deviceId, value, build,
            );
        } catch (err) {
            logError('Witness: staged version stamp failed (the heartbeat itself succeeded)', err);
        }
    }

    /**
     * W100 - the player's update switches for one of their devices: automatic
     * updates (`autoUpdate`) and the beta channel (`testBuilds`). An omitted
     * field is left as it is. Null = not the caller's (unrevoked) device.
     */
    static async setUpdatePreferences(
        canonicalUserId: string, deviceId: string, prefs: { autoUpdate?: boolean; testBuilds?: boolean },
    ): Promise<WitnessDevice | null> {
        const db = await getDatabase();
        // W131.1 - the update switches are the device's, set by any of its owners.
        const { WitnessDevicePlayersService } = await import('./WitnessDevicePlayersService.js');
        if (!(await WitnessDevicePlayersService.isOwner(deviceId, canonicalUserId, db))) return null;
        const device = await db.get<{ auto_update: number; test_builds: number }>(
            `SELECT auto_update, test_builds FROM witness_devices
              WHERE atgames_unique_id = ? AND revoked_at IS NULL`,
            deviceId,
        );
        if (!device) return null;
        const autoUpdate = prefs.autoUpdate === undefined ? (device.auto_update !== 0 ? 1 : 0) : (prefs.autoUpdate ? 1 : 0);
        const testBuilds = prefs.testBuilds === undefined ? (device.test_builds === 1 ? 1 : 0) : (prefs.testBuilds ? 1 : 0);
        await db.run(
            `UPDATE witness_devices SET auto_update = ?, test_builds = ?
              WHERE atgames_unique_id = ? AND revoked_at IS NULL`,
            autoUpdate, testBuilds, deviceId,
        );
        if (autoUpdate !== (device.auto_update !== 0 ? 1 : 0) || testBuilds !== (device.test_builds === 1 ? 1 : 0)) {
            logInfo(`Witness: update preferences for ${deviceId} set by ${canonicalUserId} (auto=${autoUpdate}, test=${testBuilds})`);
        }
        const devices = await WitnessService.listDevices(canonicalUserId);
        return devices.find(d => d.atgamesUniqueId === deviceId) ?? null;
    }

    /**
     * W60 - remember which Witness build the device says it is running. The ONE
     * write path for both the check-in and the heartbeat. These calls arrive
     * every minute per cabinet, so the UPDATE only touches the row when the value
     * CHANGED or the stored stamp is over an hour old; a call with no (or an
     * unusable) `v` keeps whatever is stored. Best-effort: it can never fail the
     * call it rides on.
     *
     * W134 (ADR 0049): `b` (the build number) is stored with `v`, in the same
     * statement. A `v` with no usable `b` clears it: the cabinet went back to an
     * app that reports none, and a kept number would judge it by a build it is
     * not running.
     */
    private static async stampAppVersion(deviceId: string, raw: unknown, rawBuild: unknown): Promise<void> {
        const version = parseAppVersion(raw);
        if (!version) return;
        try {
            const { parseReleaseBuild } = await import('../utils/witnessVersion.js');
            const build = parseReleaseBuild(rawBuild);
            const db = await getDatabase();
            await db.run(
                `UPDATE witness_devices SET app_version = ?, app_build = ?, app_version_at = datetime('now')
                  WHERE atgames_unique_id = ?
                    AND (app_version IS NOT ? OR app_build IS NOT ?
                         OR app_version_at IS NULL OR app_version_at < datetime('now', '-1 hour'))`,
                version, build, deviceId, version, build,
            );
        } catch (err) {
            logError('Witness: app version stamp failed (the call itself succeeded)', err);
        }
    }

    /**
     * W73 - remember which cabinet model the device says it is. Same rules as
     * `stampAppVersion`: shared by pair / check-in / heartbeat, an unusable
     * value keeps what is stored, and the row is only touched when a non-empty
     * value DIFFERS from the stored one (a heartbeat flood must not churn it).
     * Best-effort: never fails the call it rides on.
     */
    static async stampDeviceModel(deviceId: string, input: DeviceModelInput): Promise<void> {
        const model = parseDeviceModel(input.model, 32);
        const name = parseDeviceModel(input.modelName, 64);
        if (!model && !name) return;
        try {
            const db = await getDatabase();
            await db.run(
                `UPDATE witness_devices
                    SET device_model = COALESCE(?, device_model),
                        device_model_name = COALESCE(?, device_model_name)
                  WHERE atgames_unique_id = ?
                    AND ((? IS NOT NULL AND device_model IS NOT ?)
                      OR (? IS NOT NULL AND device_model_name IS NOT ?))`,
                model, name, deviceId, model, model, name, name,
            );
        } catch (err) {
            logError('Witness: device model stamp failed (the call itself succeeded)', err);
        }
    }

    /**
     * Point a cabinet at a room (and optionally one tournament in it), or clear
     * the designation by passing nulls.
     *
     * The validation is the whole value of this method: a designation the
     * player could not legitimately score into would send their scores
     * somewhere they cannot see, which is worse than having no designation at
     * all. So the room must be one they belong to, and the tournament must
     * belong to that room.
     */
    static async setDeviceTarget(canonicalUserId: string, deviceId: string, target: {
        roomId?: string | null;
        tournamentId?: string | null;
        /** v2.175.0 (W37) — "Global Scoreboard only"; ignored when a room is set. */
        globalOnly?: boolean;
        globalFallback?: boolean;
        /**
         * W136 (ADR 0048) - "Nowhere". It goes on top of the saved target, which
         * is left as it is (a game already running still goes there); every other
         * field is ignored. Any call without it switches Nowhere off.
         */
        nowhere?: boolean;
    }): Promise<WitnessDevice> {
        const db = await getDatabase();
        // W131.1 (ADR 0045) - routing is each PLAYER's own, on their row.
        const device = await db.get<{
            atgames_unique_id: string; target_room_id: string | null; target_tournament_id: string | null;
            global_only: number | null; global_fallback: number | null;
        }>(
            `SELECT p.device_id AS atgames_unique_id, p.target_room_id, p.target_tournament_id, p.global_only, p.global_fallback
               FROM witness_device_players p
               JOIN witness_devices d ON d.atgames_unique_id = p.device_id AND d.revoked_at IS NULL
              WHERE p.device_id = ? AND p.canonical_user_id = ? AND p.removed_at IS NULL`,
            deviceId, canonicalUserId,
        );
        if (!device) throw new WitnessTargetError('NOT_FOUND', 'No such cabinet paired to your account');

        const { WitnessNowhereService } = await import('./WitnessNowhereService.js');
        const wasNowhere = await WitnessNowhereService.isOn(deviceId, canonicalUserId);
        const nowhere = target.nowhere === true;
        // The rooms whose runners see the switch: where the device was sending
        // when it goes off, where it sends again when it comes back on.
        const roomsBefore = nowhere && !wasNowhere
            ? await ActivityLogService.roomsForDevice(deviceId, canonicalUserId)
            : [];

        const roomId = nowhere ? device.target_room_id : (target.roomId ?? null);
        // Clearing the room clears the tournament with it: a tournament
        // designation without its room is a dangling pointer that would outlive
        // the choice the player actually made.
        const tournamentId = nowhere ? device.target_tournament_id
            : roomId ? (target.tournamentId ?? null) : null;

        if (roomId && !nowhere) {
            const member = await db.get<{ user_id: string }>(
                `SELECT user_id FROM room_members WHERE room_id = ? AND user_id = ?`,
                roomId, canonicalUserId,
            );
            if (!member) {
                throw new WitnessTargetError('NOT_A_MEMBER', 'You are not a member of that room');
            }
        }
        if (tournamentId && !nowhere) {
            const tournament = await db.get<{ id: string }>(
                `SELECT id FROM tournaments WHERE id = ? AND game_room_id = ?`,
                tournamentId, roomId,
            );
            if (!tournament) {
                throw new WitnessTargetError('TOURNAMENT_NOT_IN_ROOM', 'That tournament is not in that room');
            }
        }

        // A room (or tournament) narrows; with no room the device is either
        // All my rooms (default) or Global Scoreboard only.
        const globalOnly = nowhere ? (device.global_only ?? 0) : !roomId && target.globalOnly === true ? 1 : 0;
        const globalFallback = nowhere ? device.global_fallback !== 0 : target.globalFallback !== false;
        if (nowhere) {
            await WitnessNowhereService.start(deviceId, canonicalUserId);
        } else {
            // The new target first: if this stops half way, nothing is recorded
            // rather than something recorded in the wrong place.
            await db.run(
                `UPDATE witness_device_players
                    SET target_room_id = ?, target_tournament_id = ?, global_only = ?, global_fallback = ?
                  WHERE device_id = ? AND canonical_user_id = ? AND removed_at IS NULL`,
                roomId, tournamentId, globalOnly, globalFallback ? 1 : 0,
                deviceId, canonicalUserId,
            );
            await WitnessNowhereService.end(deviceId, canonicalUserId);
        }

        // The SWITCH is logged (ADR 0037), never a play made while it is on: a
        // Limited-attempts runner can see when a player's games stopped counting.
        if (nowhere !== wasNowhere) {
            const rooms = nowhere ? roomsBefore : await ActivityLogService.roomsForDevice(deviceId, canonicalUserId);
            for (const room of rooms.length > 0 ? rooms : [null]) {
                void ActivityLogService.record({
                    roomId: room, category: 'device', deviceId, userId: canonicalUserId,
                    eventType: nowhere ? 'device_scores_off' : 'device_scores_on',
                    summary: nowhere
                        ? 'Set the device to send scores nowhere: games started from now on are not posted'
                        : 'Device sends scores again: games started from now on are posted',
                });
            }
        }

        // W29 (v2.181.0) — record the change (who, from, to) so a play that
        // went somewhere unexpected can be lined up against what the device was
        // pointed at when it arrived. Only a real change is written; a save of
        // the same choice is not. Best-effort: never costs the change itself.
        const from = {
            roomId: device.target_room_id, tournamentId: device.target_tournament_id,
            globalOnly: device.global_only === 1, globalFallback: device.global_fallback !== 0,
            nowhere: wasNowhere,
        };
        const to = { roomId, tournamentId, globalOnly: globalOnly === 1, globalFallback, nowhere };
        if (JSON.stringify(from) !== JSON.stringify(to)) {
            try {
                const { AuditService } = await import('./AuditService.js');
                await AuditService.log({
                    actor: canonicalUserId,
                    action: 'witness_target_change',
                    target_type: 'witness_device',
                    target_id: deviceId,
                    details: JSON.stringify({ from: { ...from, label: targetLabel(from) }, to: { ...to, label: targetLabel(to) } }),
                    ip_address: '',
                    correlation_id: '',
                });
            } catch (err) {
                logWarn(`Witness: target change not audited for ${deviceId} (${err instanceof Error ? err.message : String(err)})`);
            }
        }

        const devices = await WitnessService.listDevices(canonicalUserId);
        return devices.find(d => d.atgamesUniqueId === deviceId)!;
    }

    /**
     * The routing a score from this cabinet should follow.
     *
     * A designated tournament that has FINISHED is treated as absent rather
     * than cleared: a stale pointer must not quietly swallow scores weeks after
     * the event, and read-time expiry needs no cleanup job to stay correct.
     * "Finished" is the W33 open-card rule (`utils/openCard.ts`): a PAUSED
     * rotation is not finished, so a designation pointing at one holds.
     *
     * W131.1 (ADR 0045): routing is each PLAYER's own, on their
     * `witness_device_players` row. `playerId` names whose; omitted, it is
     * whoever is playing on the device NOW (W131.2: the open session, else the
     * default player). Somebody who left keeps theirs, for a game that arrives
     * late (D27); a person never on the device gets the defaults.
     *
     * W136 (ADR 0048): `nowhere` means nothing is recorded, and every other
     * field then reads as unset. For a PLAY, pass `atSec` (the game's start on
     * the server's clock, `playStartOnServer`): Nowhere is judged at that
     * moment, so a game that began before the switch gets the saved target.
     * Without it, the answer is for now.
     */
    static async getDeviceTarget(
        deviceId: string, playerId?: string | null, opts: { atSec?: number | null } = {},
    ): Promise<{
        roomId: string | null; tournamentId: string | null; globalOnly: boolean; globalFallback: boolean; nowhere: boolean;
    }> {
        const db = await getDatabase();
        if (!playerId) {
            const { WitnessPlaySessionService } = await import('./WitnessPlaySessionService.js');
            playerId = (await WitnessPlaySessionService.openSession(deviceId, db))?.userId
                ?? await WitnessPlaySessionService.defaultPlayer(deviceId, db);
        }
        const row = await db.get<{
            target_room_id: string | null; target_tournament_id: string | null;
            global_only: number; global_fallback: number; tournament_finished: number | null; player_id: string;
        }>(
            `SELECT p.target_room_id, p.target_tournament_id, p.global_only, p.global_fallback,
                    p.canonical_user_id AS player_id,
                    ${tournamentFinishedSql('t')} AS tournament_finished
               FROM witness_devices d
               JOIN witness_device_players p
                 ON p.device_id = d.atgames_unique_id
                AND p.canonical_user_id IN ${LOGINS_OF_SQL}
               LEFT JOIN tournaments t ON t.id = p.target_tournament_id
              WHERE d.atgames_unique_id = ?
              ORDER BY p.removed_at IS NOT NULL, p.canonical_user_id = ? DESC LIMIT 1`,
            playerId, playerId, deviceId, playerId,
        );
        if (!row) return { roomId: null, tournamentId: null, globalOnly: false, globalFallback: true, nowhere: false };
        const { WitnessNowhereService } = await import('./WitnessNowhereService.js');
        if (await WitnessNowhereService.isOn(deviceId, row.player_id, opts.atSec)) {
            return { roomId: null, tournamentId: null, globalOnly: false, globalFallback: false, nowhere: true };
        }
        const tournamentId = row.target_tournament_id && row.tournament_finished === 1
            ? null
            : row.target_tournament_id;
        return {
            roomId: row.target_room_id,
            tournamentId,
            globalOnly: !row.target_room_id && row.global_only === 1,
            globalFallback: row.global_fallback !== 0,
            nowhere: false,
        };
    }

    /**
     * W27.3 (ADR 0033 §5) — for each of the player's paired devices: do its
     * scores reach THIS room? Answers the "Your scores go to" line on a room
     * page through `deviceRoutesTo`, the ONE routing rule the ingest and the
     * lobby use, with the device's EFFECTIVE target (a finished pinned
     * tournament reads as absent), so the line can never disagree with where a
     * score goes. Room-level only: whether a play is then allowed into a given
     * tournament (check-in, roster) is per play, and "Where your plays went"
     * says so per play.
     *
     * - `yes` — every open tournament here the player is in.
     * - `one_tournament` — pinned to one tournament in this room.
     * - `entered_only` — "All my rooms", not a member, but entered directly
     *   into a tournament here (checked in / admin-added / on its roster).
     * - `no` + why: `nowhere`, `global_only`, `other_room`, `other_tournament`, `not_member`.
     */
    static async routingForRoom(canonicalUserId: string, roomId: string): Promise<Array<{
        deviceId: string; deviceType: WitnessDeviceType;
        sendsHere: 'yes' | 'one_tournament' | 'entered_only' | 'no';
        why: 'nowhere' | 'global_only' | 'other_room' | 'other_tournament' | 'not_member' | null;
        targetRoomName: string | null; targetTournamentName: string | null;
        /** W103 - the device's `watching` (see `WitnessDevice`). */
        watching: WitnessWatching;
        /** W131.7 (ADR 0045) - how many people are on the device (1 = not shared). */
        playerCount: number;
        /** W131.7 - who is playing now; null on a device that is not shared. */
        playingAs: WitnessDevice['playingAs'];
        /** W131.7 - everyone on a SHARED device (the room page's Playing as switch); empty otherwise. */
        people: Array<{ userId: string; label: string | null; isYou: boolean }>;
    }>> {
        const db = await getDatabase();
        const devices = await WitnessService.listDevices(canonicalUserId);
        if (devices.length === 0) return [];
        const member = !!(await db.get(
            `SELECT 1 FROM room_members WHERE room_id = ? AND user_id = ?`, roomId, canonicalUserId,
        ));
        const entered = !member && !!(await db.get(
            `SELECT 1 FROM tournaments t
              WHERE t.game_room_id = ?
                AND (EXISTS (SELECT 1 FROM tournament_participants tp WHERE tp.tournament_id = t.id AND tp.user_id = ?)
                  OR EXISTS (SELECT 1 FROM tournament_roster tr WHERE tr.tournament_id = t.id AND tr.user_id = ?))`,
            roomId, canonicalUserId, canonicalUserId,
        ));
        const { deviceRoutesTo } = await import('../utils/witnessRouting.js');
        const out = [];
        for (const d of devices) {
            const target = await WitnessService.getDeviceTarget(d.atgamesUniqueId, canonicalUserId);
            const routes = deviceRoutesTo(target, {
                roomId, tournamentId: target.tournamentId, isRound: false,
                isParticipant: entered, isMember: member,
            });
            const sendsHere = !routes ? 'no' as const
                : target.tournamentId ? 'one_tournament' as const
                : !member ? 'entered_only' as const
                : 'yes' as const;
            const why = routes ? null
                : target.nowhere ? 'nowhere' as const
                : target.tournamentId ? 'other_tournament' as const
                : target.roomId ? 'other_room' as const
                : target.globalOnly ? 'global_only' as const
                : 'not_member' as const;
            // W131.7 - a shared device's Playing as switch on the room page.
            const shared = d.playerCount > 1;
            let people: Array<{ userId: string; label: string | null; isYou: boolean }> = [];
            if (shared) {
                const { WitnessDevicePlayersService } = await import('./WitnessDevicePlayersService.js');
                const list = await WitnessDevicePlayersService.listPlayers(canonicalUserId, d.atgamesUniqueId);
                people = (list ?? []).map(p => ({ userId: p.userId, label: p.label, isYou: p.isYou }));
            }
            out.push({
                deviceId: d.atgamesUniqueId, deviceType: d.deviceType, sendsHere, why,
                targetRoomName: d.targetRoomName,
                targetTournamentName: target.tournamentId ? d.targetTournamentName : null,
                watching: d.watching,
                playerCount: d.playerCount,
                playingAs: shared ? d.playingAs : null,
                people,
            });
        }
        return out;
    }

    /**
     * One short human line naming where this cabinet's scores go, for the app
     * to print on its status screen.
     *
     * This is the whole defence against a stale designation: a player who
     * pointed the cabinet at last Tuesday's event and forgot sees it at the
     * moment they open the Witness to check in, rather than discovering it when
     * their scores are missing from tonight's board.
     */
    static async describeTarget(deviceId: string, playerId?: string | null): Promise<string> {
        const target = await WitnessService.getDeviceTarget(deviceId, playerId);
        if (target.nowhere) return 'Nowhere (scores are off)';
        // v2.175.0 (W37): no room = All my rooms (the default) unless the
        // player opted out to the Global Scoreboard only.
        if (!target.roomId) return target.globalOnly ? 'Global Scoreboard only' : 'All your rooms';

        const db = await getDatabase();
        const room = await db.get<{ name: string }>(
            'SELECT name FROM game_rooms WHERE id = ?', target.roomId,
        );
        const roomName = room?.name ?? 'your room';
        if (!target.tournamentId) return roomName;

        const tournament = await db.get<{ name: string; integrity_mode: string | null }>(
            'SELECT name, integrity_mode FROM tournaments WHERE id = ?', target.tournamentId,
        );
        if (!tournament?.name) return roomName;
        // v2.165.0 — a player pointed at a Sanctioned tournament should learn it
        // where they look before playing (the Status line), not from a refusal.
        const mode = tournament.integrity_mode === 'sanctioned' ? ' (Sanctioned play)' : '';
        return `${roomName} / ${tournament.name}${mode}`;
    }

    /** The devices (cabinets and desktops) a player has paired (Account Settings). */
    static async listDevices(canonicalUserId: string): Promise<WitnessDevice[]> {
        const db = await getDatabase();
        const rows = await db.all<Array<{
            atgames_unique_id: string; atgames_username: string | null; device_type: string | null; paired_at: string;
            last_seen_at: string | null; target_room_id: string | null; room_name: string | null;
            target_tournament_id: string | null; tournament_name: string | null;
            global_only: number; global_fallback: number; app_version: string | null; app_version_at: string | null;
            device_model: string | null; device_model_name: string | null;
            auto_update: number; test_builds: number; staged_version: string | null;
            app_build: number | null; staged_build: number | null;
            heartbeat_at: string | null; heartbeat_fresh: number | null;
            role: string; paired_by_you: number; clock_offset_at: string | null; player_count: number; nowhere: number;
        }>>(
            `SELECT d.atgames_unique_id, d.atgames_username, d.device_type, d.paired_at, d.last_seen_at,
                    p.target_room_id, r.name AS room_name,
                    p.target_tournament_id, t.name AS tournament_name,
                    p.global_only, p.global_fallback, d.app_version, d.app_version_at,
                    p.role, (d.canonical_user_id = p.canonical_user_id) AS paired_by_you,
                    d.clock_offset_at,
                    EXISTS (SELECT 1 FROM witness_nowhere_periods n
                             WHERE n.device_id = p.device_id AND n.canonical_user_id = p.canonical_user_id
                               AND n.ended_ts IS NULL) AS nowhere,
                    (SELECT COUNT(*) FROM witness_device_players q
                      WHERE q.device_id = d.atgames_unique_id AND q.removed_at IS NULL) AS player_count,
                    d.device_model, d.device_model_name,
                    d.auto_update, d.test_builds, d.staged_version, d.app_build, d.staged_build,
                    d.heartbeat_at,
                    -- W103: the lobby's one staleness rule (HEARTBEAT_STALE_SEC).
                    CASE WHEN d.heartbeat_at IS NULL THEN NULL
                         ELSE (strftime('%s', 'now') - strftime('%s', d.heartbeat_at)) <= ? END AS heartbeat_fresh
               FROM witness_devices d
               -- W131.1 (ADR 0045): every device the player is ON (owner or
               -- player), with THEIR routing from their own row.
               JOIN witness_device_players p
                 ON p.device_id = d.atgames_unique_id AND p.removed_at IS NULL
               LEFT JOIN game_rooms r ON r.id = p.target_room_id
               LEFT JOIN tournaments t ON t.id = p.target_tournament_id
              WHERE p.canonical_user_id = ? AND d.revoked_at IS NULL
              ORDER BY d.paired_at DESC`,
            HEARTBEAT_STALE_SEC, canonicalUserId,
        );
        // W103 - each device's newest witness score on this account (any
        // outcome). SQLite's bare-column rule gives the row holding the MAX.
        const lastScores = new Map<string, { created_at: string; table_name: string | null }>();
        if (rows.length > 0) {
            const latest = await db.all<Array<{ device_id: string; created_at: string; table_name: string | null }>>(
                `SELECT device_id, MAX(created_at) AS created_at, table_name
                   FROM witness_evidence WHERE canonical_user_id = ? GROUP BY device_id`,
                canonicalUserId,
            );
            for (const l of latest) lastScores.set(l.device_id, l);
        }
        // W99 / W100 - the offer rule and the logs gate, judged on the build
        // each device last reported. The releases are read once, and only when
        // a cabinet is in the list (a desktop is never offered a build).
        const { offeredRelease, WitnessReleaseService } = await import('./WitnessReleaseService.js');
        const { isNewerRelease, logsSupported } = await import('../utils/witnessVersion.js');
        const releases = rows.some(r => r.device_type === 'atgames')
            ? await WitnessReleaseService.offerableReleases()
            : [];
        // W131.2 - who is playing on each device now (labels resolved at read).
        const { WitnessPlaySessionService } = await import('./WitnessPlaySessionService.js');
        const playing = new Map<string, Awaited<ReturnType<typeof WitnessPlaySessionService.playingAs>>>();
        for (const r of rows) playing.set(r.atgames_unique_id, await WitnessPlaySessionService.playingAs(r.atgames_unique_id).catch(() => null));
        // A staged build no newer than the running one has started, so it is not staged any more.
        const stagedOf = (r: (typeof rows)[number]): string | null =>
            r.staged_version && (!r.app_version || isNewerRelease(
                { version: r.staged_version, build: r.staged_build }, { version: r.app_version, build: r.app_build },
            )) ? r.staged_version : null;
        const offers = new Map(rows.map(r => [r.atgames_unique_id, offeredRelease({
            deviceType: r.device_type,
            autoUpdate: r.auto_update !== 0,
            testBuilds: r.test_builds === 1,
            reportedVersion: r.app_version,
            reportedBuild: r.app_build,
        }, releases)]));
        return rows.map(r => ({
            atgamesUniqueId: r.atgames_unique_id,
            atgamesUsername: r.atgames_username,
            deviceType: r.device_type === 'desktop' ? 'desktop' : 'atgames',
            pairedAt: r.paired_at,
            lastSeenAt: r.last_seen_at,
            // W136: the saved target is kept under Nowhere but is not where anything goes.
            targetRoomId: r.nowhere ? null : r.target_room_id,
            targetRoomName: r.nowhere ? null : r.room_name,
            targetTournamentId: r.nowhere ? null : r.target_tournament_id,
            targetTournamentName: r.nowhere ? null : r.tournament_name,
            globalOnly: !r.nowhere && !r.target_room_id && r.global_only === 1,
            globalFallback: !r.nowhere && r.global_fallback !== 0,
            nowhere: r.nowhere === 1,
            appVersion: r.app_version,
            appVersionAt: r.app_version_at,
            appBuild: r.app_version ? r.app_build : null,
            deviceModel: r.device_model,
            deviceModelName: r.device_model_name,
            autoUpdate: r.auto_update !== 0,
            testBuilds: r.test_builds === 1,
            stagedVersion: stagedOf(r),
            stagedBuild: stagedOf(r) !== null ? r.staged_build : null,
            offeredVersion: offers.get(r.atgames_unique_id)?.version ?? null,
            offeredBuild: offers.get(r.atgames_unique_id)?.build ?? null,
            logsSupported: logsSupported(r.device_type, r.app_version),
            heartbeatAt: r.heartbeat_at,
            watching: r.heartbeat_at == null ? 'unknown' : r.heartbeat_fresh === 1 ? 'yes' : 'no',
            updatePending: stagedOf(r) !== null,
            lastScoreAt: lastScores.get(r.atgames_unique_id)?.created_at ?? null,
            lastScoreTable: lastScores.get(r.atgames_unique_id)?.table_name ?? null,
            role: r.role === 'owner' ? 'owner' : 'player',
            pairedByYou: r.paired_by_you === 1,
            playerCount: r.player_count,
            playingAs: (() => {
                const p = playing.get(r.atgames_unique_id);
                return p ? { userId: p.userId, label: p.label, isDefault: p.isDefault, isYou: p.userId === canonicalUserId } : null;
            })(),
            householdReady: !!r.clock_offset_at,
        }));
    }

    /**
     * Unpair a cabinet (soft delete — revoke, so its token stops working and a
     * later re-pair is clean). Owners only (W131.1, ADR 0045: any of the
     * device's owners); unpairing takes every player off the device and voids
     * its invite links. Observations are kept; they are the players' own
     * history and harmless. Log bundles are NOT kept (W99, ADR 0040): unpairing
     * deletes the device's log requests and their files.
     */
    static async revokeDevice(canonicalUserId: string, atgamesUniqueId: string): Promise<boolean> {
        const db = await getDatabase();
        const { WitnessDevicePlayersService } = await import('./WitnessDevicePlayersService.js');
        if (!(await WitnessDevicePlayersService.isOwner(atgamesUniqueId, canonicalUserId, db))) return false;
        const pairer = await db.get<{ canonical_user_id: string }>(
            `SELECT canonical_user_id FROM witness_devices WHERE atgames_unique_id = ?`, atgamesUniqueId,
        );
        // G14 (ADR 0037) - the unpair row lands in the rooms the device was sending to.
        const rooms = await ActivityLogService.roomsForDevice(atgamesUniqueId, pairer?.canonical_user_id ?? canonicalUserId)
            .catch(() => [] as string[]);
        const res = await db.run(
            `UPDATE witness_devices SET revoked_at = datetime('now')
              WHERE atgames_unique_id = ? AND revoked_at IS NULL`,
            atgamesUniqueId,
        );
        const changed = (res.changes ?? 0) > 0;
        if (changed) {
            logInfo(`Witness: device ${atgamesUniqueId} unpaired by ${canonicalUserId}`);
            await WitnessDevicePlayersService.onUnpaired(atgamesUniqueId);
            const { WitnessLogService } = await import('./WitnessLogService.js');
            await WitnessLogService.purgeForDevice(atgamesUniqueId);
            for (const roomId of rooms.length > 0 ? rooms : [null]) {
                void ActivityLogService.record({
                    roomId, category: 'device', eventType: 'device_unpaired',
                    userId: canonicalUserId, deviceId: atgamesUniqueId,
                    summary: 'Device unpaired',
                });
            }
        }
        return changed;
    }

    /**
     * Best-effort sweep of expired, unconsumed codes. Cheap; call opportunistically.
     * W103: also drops pair-by-phone requests older than a day (their life is
     * 10 minutes, so any such row is dead). Run at every phone-pairing start.
     */
    static async pruneExpiredCodes(): Promise<void> {
        try {
            const db = await getDatabase();
            await db.run(
                `DELETE FROM witness_pairing_codes WHERE consumed_at IS NULL AND expires_at <= datetime('now', '-1 day')`,
            );
            await db.run(
                `DELETE FROM witness_pair_requests WHERE created_at <= datetime('now', '-1 day')`,
            );
        } catch (err) {
            logWarn('Witness: pruneExpiredCodes failed', err);
        }
    }
}
