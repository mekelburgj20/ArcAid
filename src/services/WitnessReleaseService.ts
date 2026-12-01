import { createHash, randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import { getDatabase } from '../database/database.js';
import { logInfo, logWarn } from '../utils/logger.js';
import {
    compareReleases, compareVersions, isNewerRelease, isReleaseVersion, parseReleaseBuild, type ReleaseId,
} from '../utils/witnessVersion.js';
import {
    isElf, parseSignatureLines, readBuildId, verifyReleaseSignature, verifyReleaseSignature2, WITNESS_RELEASE_PUBLIC_KEY_HEX,
} from '../utils/witnessReleaseSignature.js';

/**
 * W100 (v2.246.0, ADR 0040) - signed self-update for Arcaid Witness cabinets.
 *
 * A super-admin uploads a cabinet build (the ELF and its Ed25519 signature,
 * made on the owner's PC by `npm run witness-release -- sign`). The server
 * verifies the signature with the baked public key before it stores anything,
 * so a build every cabinet would reject is refused at the door. A new release
 * is a `draft`; moving it to `beta` and then `stable` is the staged rollout.
 *
 * THE OFFER RULE (`offeredRelease`, pure) is the one answer to "which build
 * should this device install" and is used by the heartbeat's `update` field,
 * `/witness/app/release`, `/witness/app/download` and the player's devices
 * list, so the four can never disagree: the HIGHEST release whose channel is
 * `stable` (or `beta` when the device has `test_builds` on) and that is
 * newer than what the device reports - and only for a cabinet (`atgames`)
 * with `auto_update` on that reported a version. `draft` is offered to nobody.
 *
 * W134 (ADR 0049): a release is a VERSION AND A BUILD. Test builds carries any
 * number of builds of a version; Everyone carries ONE, ever (the marks table
 * remembers it after a delete). The build is read out of the ELF at upload,
 * and both signatures must verify: AW1 for cabinets up to 1.3.x, which know no
 * builds, and AW2, which covers the build, for the rest. Build 0 = uploaded
 * before releases had builds.
 *
 * Files: `data/witness-releases/<version>/arcaid-witness.elf` for build 0,
 * `.../<version>-b<build>/...` otherwise. Both parts are checked first
 * (`isReleaseVersion`, `parseReleaseBuild`), so no request value can name
 * another path.
 */

export type ReleaseChannel = 'draft' | 'beta' | 'stable';
export const RELEASE_CHANNELS: readonly ReleaseChannel[] = ['draft', 'beta', 'stable'];
export function isReleaseChannel(value: unknown): value is ReleaseChannel {
    return typeof value === 'string' && (RELEASE_CHANNELS as readonly string[]).includes(value);
}

/** The largest ELF a release may carry (the contract's 16 MiB). */
export const RELEASE_MAX_BYTES = 16 * 1024 * 1024;
/** Release notes are a human paragraph or two; anything longer is cut. */
export const RELEASE_NOTES_MAX_CHARS = 4000;
const ELF_NAME = 'arcaid-witness.elf';

/** The super-admin wire shape (contract §3). */
export interface Release {
    version: string;
    /** W134 - 0 for a release uploaded before releases had builds. */
    build: number;
    channel: ReleaseChannel;
    size: number;
    sha256: string;
    notes: string | null;
    uploadedAt: string;
}

/** What the device routes need: the wire release plus its signature. */
export interface OfferedRelease extends Release {
    /** AW1: cabinets up to 1.3.x. */
    sig: string;
    /** W134 - AW2: cabinets from 1.4.0. Null on build 0. */
    sig2: string | null;
}

interface ReleaseRow {
    version: string;
    build: number;
    channel: string;
    size: number;
    sha256: string;
    sig: string;
    sig2: string | null;
    notes: string | null;
    uploaded_by: string | null;
    uploaded_at: string;
}

export class WitnessReleaseError extends Error {
    readonly code: 'VERSION_INVALID' | 'VERSION_EXISTS' | 'NOT_ELF' | 'SIGNATURE_INVALID' | 'TOO_LARGE'
        | 'CHANNEL_INVALID' | 'NOTES_INVALID'
        // W134
        | 'BUILD_ID_MISSING' | 'BUILD_ID_MULTIPLE' | 'VERSION_RELEASED' | 'BUILD_NOT_NEWER' | 'NEWER_BUILD_PUBLISHED';
    constructor(code: WitnessReleaseError['code'], message: string) {
        super(message);
        this.name = 'WitnessReleaseError';
        this.code = code;
    }
}

/** The device facts the offer rule reads. */
export interface OfferDevice {
    /** `witness_devices.device_type` as stored: only `atgames` (a cabinet) is ever offered a build. */
    deviceType: string | null;
    autoUpdate: boolean;
    testBuilds: boolean;
    /** The build the device reports running; null / empty = it never said, so nothing is offered. */
    reportedVersion: string | null;
    /** W134 - the build number beside it; null = the app does not report one (up to 1.3.x). */
    reportedBuild: number | null;
}

/**
 * THE OFFER RULE. Pure: the highest eligible release newer than what the
 * device runs, or null. Eligible = `stable`, plus `beta` when the device takes
 * test builds; never `draft`. Only a cabinet with automatic updates on that
 * reported a version is offered anything.
 *
 * W105 E2 (v2.250.0): `manual` = the player pressed CHECK FOR UPDATE on the
 * tile (`manual=1`): the rule is judged as if automatic updates were on, and
 * nothing else changes (cabinet only, channel, test builds, newer than reported).
 *
 * W134 (ADR 0049): highest `(version, build)` wins, and "newer" is
 * `isNewerRelease`: a device that reports no build is judged by version alone.
 * A device that reports one can only install a release with an AW2 signature,
 * so a build 0 release is never offered to it.
 */
export function offeredRelease(
    device: OfferDevice, releases: ReadonlyArray<{ version: string; build: number; channel: string }>,
    opts: { manual?: boolean } = {},
): ReleaseId | null {
    if (device.deviceType !== 'atgames') return null;
    if (!device.autoUpdate && opts.manual !== true) return null;
    const reported = (device.reportedVersion ?? '').trim();
    if (!reported) return null;
    const running = { version: reported, build: device.reportedBuild };
    let best: ReleaseId | null = null;
    for (const r of releases) {
        const eligible = r.channel === 'stable' || (r.channel === 'beta' && device.testBuilds);
        if (!eligible || !isReleaseVersion(r.version)) continue;
        if (device.reportedBuild != null && r.build < 1) continue;
        if (!isNewerRelease(r, running)) continue;
        if (best === null || compareReleases(r, best) > 0) best = { version: r.version, build: r.build };
    }
    return best;
}

/**
 * W134 - the offer on the wire (heartbeat and tile), flat strings: `update` =
 * the version, and `updateBuild` only for a cabinet that reported its build
 * on this call (one that did not would not know what to do with it).
 */
export function offerFields(offered: ReleaseId | null, reportedBuild: number | null): { update?: string; updateBuild?: string } {
    if (!offered || !isReleaseVersion(offered.version)) return {};
    return { update: offered.version, ...(reportedBuild != null ? { updateBuild: String(offered.build) } : {}) };
}

/** W134 - "1.4.0 build 2"; build 0 is just its version. */
export function releaseLabel(id: ReleaseId): string {
    return id.build > 0 ? `${id.version} build ${id.build}` : id.version;
}

/**
 * W134 (ADR 0049) - a cabinet that names no build (up to 1.3.x) asks for a
 * release's record (size + signature) and then for its file, naming only the
 * version. A build published between the two would give it a file its
 * signature does not match, and it then refuses that VERSION for good. So the
 * build whose record it was given is remembered here, and its download is
 * served from this memory alone. In memory on purpose: after a restart the
 * download answers 404 ("no longer offered"), and the cabinet asks again.
 */
const PIN_MS = 60 * 60 * 1000;
const pins = new Map<string, ReleaseId & { until: number }>();

function sqliteToIso(value: string): string {
    const ms = Date.parse(`${value.replace(' ', 'T')}Z`);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : value;
}

function toWire(row: ReleaseRow): Release {
    return {
        version: row.version,
        build: row.build,
        channel: isReleaseChannel(row.channel) ? row.channel : 'draft',
        size: row.size,
        sha256: row.sha256,
        notes: row.notes,
        uploadedAt: sqliteToIso(row.uploaded_at),
    };
}

/** `notes` from a request: undefined = leave as is, null/blank = clear, else trimmed and capped. */
function normalizeNotes(value: unknown): string | null | undefined {
    if (value === undefined) return undefined;
    if (value === null) return null;
    if (typeof value !== 'string') throw new WitnessReleaseError('NOTES_INVALID', 'Notes must be text');
    const t = value.trim();
    return t ? t.slice(0, RELEASE_NOTES_MAX_CHARS) : null;
}

export class WitnessReleaseService {
    private static root = path.join(process.cwd(), 'data', 'witness-releases');
    private static publicKeyHex = WITNESS_RELEASE_PUBLIC_KEY_HEX;

    /** Tests point the release directory at a temp dir (null restores the default). */
    static setRootForTests(root: string | null): void {
        WitnessReleaseService.root = root ?? path.join(process.cwd(), 'data', 'witness-releases');
        pins.clear();
    }

    /** Tests: forget every remembered record, as a server restart does. */
    static forgetPinsForTests(): void {
        pins.clear();
    }

    /**
     * Tests sign with a throwaway key (the real private key never leaves the
     * owner's PC). Refused outside vitest, so production always verifies
     * against the baked key.
     */
    static setPublicKeyForTests(hex: string | null): void {
        if (!process.env.VITEST) throw new Error('setPublicKeyForTests is for tests only');
        WitnessReleaseService.publicKeyHex = hex ?? WITNESS_RELEASE_PUBLIC_KEY_HEX;
    }

    private static dirFor(id: ReleaseId): string {
        if (!isReleaseVersion(id.version) || (id.build !== 0 && parseReleaseBuild(id.build) == null)) {
            throw new WitnessReleaseError('VERSION_INVALID', 'Invalid release');
        }
        return path.join(WitnessReleaseService.root, id.build === 0 ? id.version : `${id.version}-b${id.build}`);
    }

    private static elfPath(id: ReleaseId): string {
        return path.join(WitnessReleaseService.dirFor(id), ELF_NAME);
    }

    /** A release id from a route: the version, and a build of 0 or 1..9999. Null when either is not one. */
    static parseId(version: unknown, build: unknown): ReleaseId | null {
        const n = build === '0' || build === 0 ? 0 : parseReleaseBuild(build);
        return isReleaseVersion(version) && n != null ? { version, build: n } : null;
    }

    /**
     * Store a new release as a `draft`. The version and build come from the
     * file's own marker (`readBuildId`); `version`, when given, must agree.
     * Refusals, in order: TOO_LARGE (> 16 MiB), NOT_ELF, BUILD_ID_MISSING /
     * BUILD_ID_MULTIPLE (no valid marker, or more than one), VERSION_INVALID
     * (the typed version is another one), SIGNATURE_INVALID (either signature
     * missing, or not verifying with the baked key), VERSION_RELEASED (a build
     * of this version has been on Everyone: the next fix is the next version),
     * BUILD_NOT_NEWER (not above every build of it that has been published),
     * VERSION_EXISTS (this very build is already uploaded).
     */
    static async store(input: { version?: unknown; elf: Buffer; sig: unknown; notes?: unknown; uploadedBy: string | null }): Promise<Release> {
        if (input.elf.length > RELEASE_MAX_BYTES) {
            throw new WitnessReleaseError('TOO_LARGE', 'The build is larger than 16 MiB');
        }
        if (!isElf(input.elf)) throw new WitnessReleaseError('NOT_ELF', 'The file is not an ELF executable');
        const id = readBuildId(input.elf);
        if (id === 'none') {
            throw new WitnessReleaseError('BUILD_ID_MISSING', 'The file does not say which version and build it is (builds from 1.4.0 do)');
        }
        if (id === 'many') {
            throw new WitnessReleaseError('BUILD_ID_MULTIPLE', 'The file names its version and build more than once');
        }
        const typed = typeof input.version === 'string' ? input.version.trim() : '';
        if (typed && typed !== id.version) {
            throw new WitnessReleaseError('VERSION_INVALID', `The file is ${releaseLabel(id)}, not version ${typed.slice(0, 32)}`);
        }
        const sigs = parseSignatureLines(input.sig);
        if (!sigs
            || !verifyReleaseSignature(id.version, input.elf, sigs.sig, WitnessReleaseService.publicKeyHex)
            || !verifyReleaseSignature2(id, input.elf, sigs.sig2, WitnessReleaseService.publicKeyHex)) {
            throw new WitnessReleaseError('SIGNATURE_INVALID', 'The two signatures (AW1 and AW2) do not both verify for this file');
        }
        const notes = normalizeNotes(input.notes) ?? null;

        const db = await getDatabase();
        const mark = await db.get<{ top_build: number; released_build: number | null }>(
            'SELECT top_build, released_build FROM witness_app_version_marks WHERE version = ?', id.version,
        );
        if (mark && mark.released_build != null) {
            throw new WitnessReleaseError('VERSION_RELEASED', `Version ${id.version} has been released to everyone; use the next version`);
        }
        if (mark && id.build <= mark.top_build) {
            throw new WitnessReleaseError('BUILD_NOT_NEWER', `Build ${mark.top_build} of ${id.version} has been published; the next build must be higher`);
        }
        const exists = () => db.get('SELECT 1 FROM witness_app_releases WHERE version = ? AND build = ?', id.version, id.build);
        if (await exists()) throw new WitnessReleaseError('VERSION_EXISTS', `${releaseLabel(id)} already exists`);

        // The file goes in under a temporary name and is renamed into place
        // only after the row is in, so a lost race never overwrites another
        // upload's ELF. A draft is offered to nobody, so the moment between
        // the row and the rename serves no device.
        const dir = WitnessReleaseService.dirFor(id);
        await fs.promises.mkdir(dir, { recursive: true });
        const final = path.join(dir, ELF_NAME);
        const part = path.join(dir, `${ELF_NAME}.${randomBytes(6).toString('hex')}.part`);
        await fs.promises.writeFile(part, input.elf);
        const sha256 = createHash('sha256').update(input.elf).digest('hex');
        try {
            await db.run(
                `INSERT INTO witness_app_releases (version, build, channel, size, sha256, sig, sig2, notes, uploaded_by)
                 VALUES (?, ?, 'draft', ?, ?, ?, ?, ?, ?)`,
                id.version, id.build, input.elf.length, sha256, sigs.sig, sigs.sig2, notes, input.uploadedBy,
            );
        } catch (err) {
            await fs.promises.rm(part, { force: true });
            if (await exists()) throw new WitnessReleaseError('VERSION_EXISTS', `${releaseLabel(id)} already exists`);
            throw err;
        }
        try {
            await fs.promises.rename(part, final);
        } catch (err) {
            await db.run('DELETE FROM witness_app_releases WHERE version = ? AND build = ?', id.version, id.build);
            await fs.promises.rm(part, { force: true });
            throw err;
        }
        logInfo(`Witness release ${releaseLabel(id)} stored as draft (${input.elf.length} bytes, sha256 ${sha256})`);
        return (await WitnessReleaseService.get(id))!;
    }

    private static async row(id: ReleaseId): Promise<ReleaseRow | null> {
        const db = await getDatabase();
        return (await db.get<ReleaseRow>(
            'SELECT * FROM witness_app_releases WHERE version = ? AND build = ?', id.version, id.build,
        )) ?? null;
    }

    static async get(id: ReleaseId): Promise<Release | null> {
        const row = await WitnessReleaseService.row(id);
        return row ? toWire(row) : null;
    }

    /** Every release, newest version and build first. */
    static async list(): Promise<Release[]> {
        const db = await getDatabase();
        const rows = await db.all<ReleaseRow[]>(`SELECT * FROM witness_app_releases`);
        return rows.sort((a, b) => compareReleases(b, a)).map(toWire);
    }

    /**
     * Change a release's channel and/or notes. Null = no such release. Moving
     * to Test builds or Everyone is recorded in the marks FIRST, in one
     * conditional statement (`publish`), so two presses at once cannot both
     * win and a failure afterwards only leaves the rule stricter.
     */
    static async patch(id: ReleaseId, input: { channel?: unknown; notes?: unknown }): Promise<{ release: Release; previousChannel: ReleaseChannel } | null> {
        if (input.channel !== undefined && !isReleaseChannel(input.channel)) {
            throw new WitnessReleaseError('CHANNEL_INVALID', `Channel must be one of ${RELEASE_CHANNELS.join(', ')}`);
        }
        const notes = normalizeNotes(input.notes);
        const row = await WitnessReleaseService.row(id);
        if (!row) return null;
        const previousChannel = isReleaseChannel(row.channel) ? row.channel : 'draft';
        const channel = (input.channel as ReleaseChannel | undefined) ?? previousChannel;
        if (channel !== previousChannel && channel !== 'draft') await WitnessReleaseService.publish(id, channel);
        const db = await getDatabase();
        await db.run(
            `UPDATE witness_app_releases SET channel = ?, notes = ? WHERE version = ? AND build = ?`,
            channel, notes === undefined ? row.notes : notes, id.version, id.build,
        );
        const release = await WitnessReleaseService.get(id);
        return release ? { release, previousChannel } : null;
    }

    /**
     * W134 - may this build go to `channel`, recorded as it is decided.
     * Everyone takes ONE build of a version, ever (VERSION_RELEASED), and only
     * when no higher build of it has been published: a cabinet never goes back
     * a build (NEWER_BUILD_PUBLISHED). Once a version is released, no other
     * build of it may return to Test builds either.
     */
    private static async publish(id: ReleaseId, channel: 'beta' | 'stable'): Promise<void> {
        const db = await getDatabase();
        await db.run('INSERT OR IGNORE INTO witness_app_version_marks (version, top_build) VALUES (?, 0)', id.version);
        const done = channel === 'stable'
            ? await db.run(
                `UPDATE witness_app_version_marks SET released_build = ?, top_build = MAX(top_build, ?)
                  WHERE version = ? AND (released_build IS NULL OR released_build = ?) AND top_build <= ?`,
                id.build, id.build, id.version, id.build, id.build,
            )
            : await db.run(
                `UPDATE witness_app_version_marks SET top_build = MAX(top_build, ?)
                  WHERE version = ? AND (released_build IS NULL OR released_build = ?)`,
                id.build, id.version, id.build,
            );
        if (done.changes === 1) return;
        const mark = await db.get<{ top_build: number; released_build: number | null }>(
            'SELECT top_build, released_build FROM witness_app_version_marks WHERE version = ?', id.version,
        );
        if (mark?.released_build != null && mark.released_build !== id.build) {
            throw new WitnessReleaseError('VERSION_RELEASED',
                `${releaseLabel({ version: id.version, build: mark.released_build })} has been released to everyone; use the next version`);
        }
        throw new WitnessReleaseError('NEWER_BUILD_PUBLISHED',
            `Build ${mark?.top_build} of ${id.version} has been on Test builds; only that build or a higher one can go to everyone`);
    }

    /** Delete a release: row, then its directory (its marks stay). Null = no such release; else the deleted release. */
    static async remove(id: ReleaseId): Promise<Release | null> {
        const release = await WitnessReleaseService.get(id);
        if (!release) return null;
        const db = await getDatabase();
        await db.run('DELETE FROM witness_app_releases WHERE version = ? AND build = ?', id.version, id.build);
        try {
            await fs.promises.rm(WitnessReleaseService.dirFor(id), { recursive: true, force: true });
        } catch (err) {
            logWarn(`Witness release ${releaseLabel(id)}: row deleted, files not removed (${(err as Error)?.message ?? String(err)})`);
        }
        logInfo(`Witness release ${releaseLabel(id)} deleted`);
        return release;
    }

    /** Unrevoked CABINET devices by the version and build they last reported (`''` = never reported), newest first. */
    static async devicesByVersion(): Promise<Array<{ version: string; build: number | null; count: number }>> {
        const db = await getDatabase();
        const rows = await db.all<Array<{ version: string; build: number | null; count: number }>>(
            `SELECT COALESCE(app_version, '') AS version, app_build AS build, COUNT(*) AS count
               FROM witness_devices
              WHERE revoked_at IS NULL AND device_type = 'atgames'
              GROUP BY COALESCE(app_version, ''), app_build`,
        );
        return rows
            .map(r => ({ version: r.version, build: r.build ?? null, count: Number(r.count) }))
            .sort((a, b) => (a.version === '' ? 1 : b.version === '' ? -1
                : compareVersions(b.version, a.version) || (b.build ?? 0) - (a.build ?? 0)));
    }

    /** The releases the offer rule can ever pick (beta + stable). */
    static async offerableReleases(): Promise<Array<{ version: string; build: number; channel: string }>> {
        const db = await getDatabase();
        return db.all<Array<{ version: string; build: number; channel: string }>>(
            `SELECT version, build, channel FROM witness_app_releases WHERE channel IN ('beta', 'stable')`,
        );
    }

    private static async offerDevice(deviceId: string): Promise<OfferDevice | null> {
        const db = await getDatabase();
        const device = await db.get<{
            device_type: string | null; auto_update: number; test_builds: number;
            app_version: string | null; app_build: number | null;
        }>(
            `SELECT device_type, auto_update, test_builds, app_version, app_build FROM witness_devices
              WHERE atgames_unique_id = ? AND revoked_at IS NULL`,
            deviceId,
        );
        return device ? {
            deviceType: device.device_type,
            autoUpdate: device.auto_update !== 0,
            testBuilds: device.test_builds === 1,
            reportedVersion: device.app_version,
            reportedBuild: device.app_build,
        } : null;
    }

    /**
     * The offer rule for one paired device, by id. `reported` is what the
     * device says it runs on this very call (the heartbeat's own `v` and
     * `b`); `undefined` = what it last reported. Null for an unknown or
     * unpaired device. `manual` is the rule's own option (E2).
     */
    static async offeredFor(
        deviceId: string, reported: { version: string | null; build: number | null } | undefined,
        opts: { manual?: boolean } = {},
    ): Promise<ReleaseId | null> {
        const device = await WitnessReleaseService.offerDevice(deviceId);
        if (!device) return null;
        return offeredRelease(
            reported === undefined ? device : { ...device, reportedVersion: reported.version, reportedBuild: reported.build },
            await WitnessReleaseService.offerableReleases(), opts,
        );
    }

    /** W105 E2 - a device route's `manual=1` (the tile's CHECK FOR UPDATE); anything else is the automatic path. */
    static isManualCheck(raw: unknown): boolean {
        return raw === '1';
    }

    /**
     * The release RECORD for a device route, when it is EXACTLY what the offer
     * rule gives this device right now (judged on what it last reported), else
     * null. Demoting a release to `draft` therefore stops it at once.
     * `manual` as in `offeredRelease` (E2).
     *
     * W134: a cabinet from 1.4.0 names the build it was offered (`rawBuild`),
     * and the pair must match. One that names none gets its offer, and that
     * build is remembered as the only one it may download (see `pins`).
     */
    static async releaseOfferedTo(
        deviceId: string, version: unknown, rawBuild: unknown, opts: { manual?: boolean } = {},
    ): Promise<OfferedRelease | null> {
        if (!isReleaseVersion(version)) return null;
        const offered = await WitnessReleaseService.offeredFor(deviceId, undefined, opts);
        if (!offered || offered.version !== version) return null;
        if (rawBuild !== undefined && parseReleaseBuild(rawBuild) !== offered.build) return null;
        const row = await WitnessReleaseService.row(offered);
        if (!row) return null;
        if (rawBuild === undefined) {
            const now = Date.now();
            for (const [key, pin] of pins) if (pin.until <= now) pins.delete(key);
            pins.set(deviceId, { ...offered, until: now + PIN_MS });
        }
        return { ...toWire(row), sig: row.sig, sig2: row.sig2 };
    }

    /**
     * The release whose FILE a device may download. With a build named, the
     * same exact rule as the record. Without one: only the build whose record
     * it was given, while that build is still there and the offer rule would
     * still give it THAT build on its own (channel, switches, newer than it
     * runs). A newer build published since does not change the answer.
     */
    static async releaseToDownload(
        deviceId: string, version: unknown, rawBuild: unknown, opts: { manual?: boolean } = {},
    ): Promise<Release | null> {
        if (rawBuild !== undefined) return WitnessReleaseService.releaseOfferedTo(deviceId, version, rawBuild, opts);
        const pin = pins.get(deviceId);
        if (!pin || pin.until <= Date.now() || pin.version !== version) return null;
        const [device, row] = await Promise.all([WitnessReleaseService.offerDevice(deviceId), WitnessReleaseService.row(pin)]);
        return device && row && offeredRelease(device, [row], opts) ? toWire(row) : null;
    }

    /** The release's ELF as a read stream with its size, or null when the file is missing or not the stored size. */
    static async openElf(release: ReleaseId & { size: number }): Promise<{ stream: fs.ReadStream; size: number } | null> {
        if (!WitnessReleaseService.parseId(release.version, release.build)) return null;
        const file = WitnessReleaseService.elfPath(release);
        let size: number;
        try {
            const st = await fs.promises.stat(file);
            if (!st.isFile()) return null;
            size = st.size;
        } catch {
            return null;
        }
        if (size !== release.size) {
            logWarn(`Witness release ${releaseLabel(release)}: file is ${size} bytes, the row says ${release.size}; not served`);
            return null;
        }
        return { stream: fs.createReadStream(file), size };
    }
}
