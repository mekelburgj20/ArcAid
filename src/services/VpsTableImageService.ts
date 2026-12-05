import fs from 'fs';
import path from 'path';
import { getDatabase } from '../database/database.js';
import { logWarn } from '../utils/logger.js';

/**
 * A51.1: a VPS table's picture, copied to `data/catalogue-images/vps/tables/`
 * the first time someone opens it, then served from there.
 *
 * VPS has a picture for most of its ~5,900 table files (about 75 KB each);
 * copying all of them up front would add some 300 MB to the server and every
 * backup for pictures nobody opens. Only a URL VPS gave (stored by the import,
 * https only) is ever fetched; never one from a request.
 */
const MAX_BYTES = 5 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 15_000;
const SUBDIR = path.join('vps', 'tables');
const EXT_BY_TYPE: Record<string, string> = {
    'image/webp': '.webp', 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif',
};

/** In-flight copies, so two viewers opening one picture fetch it once. */
const inFlight = new Map<string, Promise<string | null>>();

/** The folder the stored relative paths start from (the app's working directory). */
let baseDir: string | null = null;
function base(): string { return baseDir ?? process.cwd(); }
function root(): string {
    return path.join(base(), 'data', 'catalogue-images');
}

/** Absolute path of a stored relative path, or null if it escapes the folder or is missing. */
function existingFile(rel: string | null): string | null {
    if (!rel) return null;
    const abs = path.resolve(base(), rel);
    if (!abs.startsWith(path.resolve(root()) + path.sep)) return null;
    return fs.existsSync(abs) ? abs : null;
}

async function copyPicture(vpsTableId: string, url: string): Promise<string | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
        const resp = await fetch(url, { signal: controller.signal, redirect: 'follow' });
        if (!resp.ok) return null;
        const type = (resp.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
        const ext = EXT_BY_TYPE[type];
        if (!ext) return null;
        const declared = Number(resp.headers.get('content-length') ?? '0');
        if (declared > MAX_BYTES) return null;
        const buf = Buffer.from(await resp.arrayBuffer());
        if (buf.length === 0 || buf.length > MAX_BYTES) return null;
        const dir = path.join(root(), SUBDIR);
        fs.mkdirSync(dir, { recursive: true });
        const safe = vpsTableId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
        fs.writeFileSync(path.join(dir, `${safe}${ext}`), buf);
        return `data/catalogue-images/vps/tables/${safe}${ext}`;
    } catch (err) {
        logWarn(`VPS table picture ${vpsTableId} not copied: ${err}`);
        return null;
    } finally {
        clearTimeout(timer);
    }
}

export class VpsTableImageService {
    /** Tests only: the folder holding `data/catalogue-images` (null = the working directory). */
    static setBaseDirForTests(dir: string | null): void { baseDir = dir; }

    /**
     * The local file for a table's picture, copying it first if needed.
     * Null when the table has no picture or the copy failed (the caller 404s).
     */
    static async localFile(vpsTableId: string): Promise<string | null> {
        const db = await getDatabase();
        const row = await db.get<{ image_url: string | null; local_image_path: string | null }>(
            'SELECT image_url, local_image_path FROM global_game_tables WHERE vps_table_id = ?', vpsTableId,
        );
        if (!row) return null;
        const have = existingFile(row.local_image_path);
        if (have) return have;
        const url = row.image_url;
        if (!url || !/^https:\/\//i.test(url)) return null;

        let job = inFlight.get(vpsTableId);
        if (!job) {
            job = copyPicture(vpsTableId, url).then(async rel => {
                if (rel) {
                    // Only if the picture did not change while we fetched it.
                    await db.run(
                        'UPDATE global_game_tables SET local_image_path = ? WHERE vps_table_id = ? AND image_url = ?',
                        rel, vpsTableId, url,
                    );
                }
                return rel;
            }).finally(() => inFlight.delete(vpsTableId));
            inFlight.set(vpsTableId, job);
        }
        return existingFile(await job);
    }
}
