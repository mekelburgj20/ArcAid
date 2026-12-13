import { createHash, randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import { getDatabase } from '../database/database.js';
import { logInfo, logWarn } from '../utils/logger.js';

/**
 * W144.1 (v2.312.0) - default music for the Arcaid Witness cabinet tile.
 *
 * A super-admin uploads MP3 files; every paired cabinet reads the list
 * (`GET /api/witness/music`) and downloads them. The wire contract is fixed
 * and shared with the cabinet app: the limits below match the cabinet's own.
 *
 * Files live at `data/witness-music/<id>.mp3`, `id` = the first 32 hex of the
 * file's SHA-256. A track's `name` can only match `^[a-z0-9]+(-[a-z0-9]+)*\.mp3$`
 * (`normalizeTrackName`), so no quote or backslash can reach the cabinet's
 * naive `"key":"value"` reader. `open` validates the id as 32 hex BEFORE any
 * path is built.
 */

export const MUSIC_MAX_TRACKS = 8;
export const MUSIC_MAX_BYTES = 16 * 1024 * 1024;
const NAME_STEM_MAX = 40;
const ID_PATTERN = /^[0-9a-f]{32}$/;

export interface MusicTrack {
    id: string;
    name: string;
    size: number;
    sha256: string;
    uploadedAt: string;
}

interface TrackRow {
    id: string;
    name: string;
    size: number;
    sha256: string;
    uploaded_by: string | null;
    uploaded_at: string;
}

export class WitnessMusicError extends Error {
    readonly code: 'TOO_LARGE' | 'NOT_MP3' | 'NAME_INVALID' | 'DUPLICATE' | 'NAME_EXISTS' | 'TOO_MANY';
    constructor(code: WitnessMusicError['code'], message: string) {
        super(message);
        this.name = 'WitnessMusicError';
        this.code = code;
    }
}

/** `Dusky Cruise_2.MP3` -> `dusky-cruise-2.mp3`; null when it cannot be a track name. */
export function normalizeTrackName(raw: unknown): string | null {
    if (typeof raw !== 'string') return null;
    const base = raw.split(/[\\/]/).pop() ?? '';
    const lower = base.toLowerCase();
    if (!lower.endsWith('.mp3')) return null;
    const stem = lower.slice(0, -4).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    if (stem.length < 1 || stem.length > NAME_STEM_MAX) return null;
    return `${stem}.mp3`;
}

/** An ID3 tag, or an MPEG audio frame sync. */
export function looksLikeMp3(buf: Buffer): boolean {
    if (buf.length < 4) return false;
    if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return true;
    return buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0;
}

/** The device manifest: flat strings for the cabinet's naive reader. */
export function musicManifest(tracks: ReadonlyArray<Pick<MusicTrack, 'id' | 'name' | 'size'>>): Record<string, string | boolean> {
    const out: Record<string, string | boolean> = { ok: true, count: String(tracks.length) };
    tracks.forEach((t, i) => {
        const n = i + 1;
        out[`m${n}Id`] = t.id;
        out[`m${n}Name`] = t.name;
        out[`m${n}Size`] = String(t.size);
    });
    return out;
}

function sqliteToIso(value: string): string {
    const ms = Date.parse(`${value.replace(' ', 'T')}Z`);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : value;
}

function toWire(row: TrackRow): MusicTrack {
    return { id: row.id, name: row.name, size: row.size, sha256: row.sha256, uploadedAt: sqliteToIso(row.uploaded_at) };
}

export class WitnessMusicService {
    private static root = path.join(process.cwd(), 'data', 'witness-music');

    /** Tests point the music directory at a temp dir (null restores the default). */
    static setRootForTests(root: string | null): void {
        WitnessMusicService.root = root ?? path.join(process.cwd(), 'data', 'witness-music');
    }

    /** Only ever called with an id that passed `ID_PATTERN` (or one this service minted). */
    private static filePath(id: string): string {
        return path.join(WitnessMusicService.root, `${id}.mp3`);
    }

    static isTrackId(value: unknown): value is string {
        return typeof value === 'string' && ID_PATTERN.test(value);
    }

    /**
     * Refusals, in order: TOO_LARGE, NOT_MP3, NAME_INVALID, DUPLICATE (same
     * file), NAME_EXISTS, TOO_MANY. `name` is the typed name when it is
     * non-blank, else the uploaded file's own name: the route picks it.
     */
    static async store(input: { file: Buffer; name: unknown; uploadedBy: string | null }): Promise<MusicTrack> {
        if (input.file.length > MUSIC_MAX_BYTES) {
            throw new WitnessMusicError('TOO_LARGE', 'The track is larger than 16 MiB');
        }
        if (!looksLikeMp3(input.file)) throw new WitnessMusicError('NOT_MP3', 'The file is not an MP3');
        const name = normalizeTrackName(input.name);
        if (!name) {
            throw new WitnessMusicError('NAME_INVALID', 'The name must be 1 to 40 letters or digits and end in .mp3');
        }
        const sha256 = createHash('sha256').update(input.file).digest('hex');
        const id = sha256.slice(0, 32);

        const db = await getDatabase();
        if (await db.get('SELECT 1 FROM witness_music_tracks WHERE id = ?', id)) {
            throw new WitnessMusicError('DUPLICATE', 'This track is already uploaded');
        }
        if (await db.get('SELECT 1 FROM witness_music_tracks WHERE name = ?', name)) {
            throw new WitnessMusicError('NAME_EXISTS', `A track named ${name} already exists`);
        }
        const count = await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM witness_music_tracks');
        if ((count?.n ?? 0) >= MUSIC_MAX_TRACKS) {
            throw new WitnessMusicError('TOO_MANY', `There are already ${MUSIC_MAX_TRACKS} tracks; remove one first`);
        }

        await fs.promises.mkdir(WitnessMusicService.root, { recursive: true });
        const final = WitnessMusicService.filePath(id);
        const part = path.join(WitnessMusicService.root, `${id}.${randomBytes(6).toString('hex')}.part`);
        await fs.promises.writeFile(part, input.file);
        try {
            await db.run(
                `INSERT INTO witness_music_tracks (id, name, size, sha256, uploaded_by) VALUES (?, ?, ?, ?, ?)`,
                id, name, input.file.length, sha256, input.uploadedBy,
            );
        } catch (err) {
            await fs.promises.rm(part, { force: true });
            if (await db.get('SELECT 1 FROM witness_music_tracks WHERE id = ?', id)) {
                throw new WitnessMusicError('DUPLICATE', 'This track is already uploaded');
            }
            if (await db.get('SELECT 1 FROM witness_music_tracks WHERE name = ?', name)) {
                throw new WitnessMusicError('NAME_EXISTS', `A track named ${name} already exists`);
            }
            throw err;
        }
        try {
            await fs.promises.rename(part, final);
        } catch (err) {
            await db.run('DELETE FROM witness_music_tracks WHERE id = ?', id);
            await fs.promises.rm(part, { force: true });
            throw err;
        }
        logInfo(`Witness music track ${name} stored (${input.file.length} bytes)`);
        const row = await db.get<TrackRow>('SELECT * FROM witness_music_tracks WHERE id = ?', id);
        return toWire(row!);
    }

    /** Every track by name, ascending (plain string compare). */
    static async list(): Promise<MusicTrack[]> {
        const db = await getDatabase();
        const rows = await db.all<TrackRow[]>('SELECT * FROM witness_music_tracks');
        return rows.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map(toWire);
    }

    /** Delete a track: row, then file. Null = no such track; else the deleted track. */
    static async remove(id: string): Promise<MusicTrack | null> {
        if (!WitnessMusicService.isTrackId(id)) return null;
        const db = await getDatabase();
        const row = await db.get<TrackRow>('SELECT * FROM witness_music_tracks WHERE id = ?', id);
        if (!row) return null;
        await db.run('DELETE FROM witness_music_tracks WHERE id = ?', id);
        try {
            await fs.promises.rm(WitnessMusicService.filePath(id), { force: true });
        } catch (err) {
            logWarn(`Witness music track ${row.name}: row deleted, file not removed (${(err as Error)?.message ?? String(err)})`);
        }
        logInfo(`Witness music track ${row.name} deleted`);
        return toWire(row);
    }

    /** The track's file as a read stream with its size; null unless the id is 32 hex, the row exists and the file is the stored size. */
    static async open(id: string): Promise<{ stream: fs.ReadStream; size: number } | null> {
        if (!WitnessMusicService.isTrackId(id)) return null;
        const db = await getDatabase();
        const row = await db.get<TrackRow>('SELECT * FROM witness_music_tracks WHERE id = ?', id);
        if (!row) return null;
        const file = WitnessMusicService.filePath(id);
        let size: number;
        try {
            const st = await fs.promises.stat(file);
            if (!st.isFile()) return null;
            size = st.size;
        } catch {
            return null;
        }
        if (size !== row.size) {
            logWarn(`Witness music track ${row.name}: file is ${size} bytes, the row says ${row.size}; not served`);
            return null;
        }
        return { stream: fs.createReadStream(file), size };
    }
}
