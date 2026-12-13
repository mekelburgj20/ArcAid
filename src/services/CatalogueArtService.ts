import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getDatabase } from '../database/database.js';
import { isAllowedImage } from '../api/uploadValidation.js';
import { MANUAL_SOURCE } from '../utils/catalogueSource.js';
import { logWarn } from '../utils/logger.js';

/**
 * Pictures a PERSON uploads for a catalogue game (C20.2.1; the super admin's
 * edit page reuses it). They live in `data/catalogue-images/manual/` beside
 * the importers' folders, so `/api/catalogue-images` serves them and every
 * reader of `global_games.local_image_path` shows them unchanged.
 *
 * - The file name is made here (a UUID), never taken from the upload, so a new
 *   picture is a new address and the 30-day browser cache cannot show the old
 *   one.
 * - The bytes decide: `isAllowedImage` (PNG, APNG, JPEG, WebP), and the
 *   extension, hence the served content type, comes from them and not from
 *   what the browser claimed. Nothing is re-encoded: the repo has no image
 *   library, and its other upload paths store the validated bytes too.
 */

const FOLDER = ['data', 'catalogue-images', 'manual'] as const;

export class NotAnImageError extends Error {
    constructor() {
        super('That file is not a PNG, JPEG or WebP picture.');
    }
}

/** The extension the bytes call for, or null when they are no picture we take. */
export function imageExtension(buffer: Buffer): 'png' | 'jpg' | 'webp' | null {
    if (!isAllowedImage(buffer)) return null;
    if (buffer[0] === 0x89) return 'png';
    return buffer[0] === 0xff ? 'jpg' : 'webp';
}

export class CatalogueArtService {
    private static root = process.cwd();

    /** Tests only: the folder that stands in for the app's root; null puts it back. */
    static setRootForTests(root: string | null): void {
        this.root = root ?? process.cwd();
    }

    /** Stores an uploaded picture; returns the path `local_image_path` holds. */
    static async save(buffer: Buffer): Promise<string> {
        const ext = imageExtension(buffer);
        if (!ext) throw new NotAnImageError();
        const dir = path.join(this.root, ...FOLDER);
        await fs.promises.mkdir(dir, { recursive: true });
        const fileName = `${crypto.randomUUID()}.${ext}`;
        await fs.promises.writeFile(path.join(dir, fileName), buffer);
        return [...FOLDER, fileName].join('/');
    }

    /** Deletes a picture `save` stored that nothing ended up using. Any other path is left alone. */
    static async discard(relPath: string | null | undefined): Promise<void> {
        const prefix = `${FOLDER.join('/')}/`;
        if (!relPath || !relPath.startsWith(prefix)) return;
        const fileName = relPath.slice(prefix.length);
        if (!/^[0-9a-f-]{36}\.(png|jpg|webp)$/.test(fileName)) return;
        try {
            await fs.promises.unlink(path.join(this.root, ...FOLDER, fileName));
        } catch (err) {
            logWarn(`Catalogue art: could not delete ${relPath}:`, err);
        }
    }

    /**
     * Puts a stored picture on a game that has none (no local file, no wheel,
     * no remote address), and does nothing otherwise: a picture somebody else
     * chose for a shared game is not a room's to replace. True when it wrote.
     */
    static async fillMissing(gameId: string, relPath: string, sourceLabel: string = MANUAL_SOURCE): Promise<boolean> {
        const db = await getDatabase();
        const res = await db.run(
            `UPDATE global_games
                SET local_image_path = ?,
                    field_sources = json_set(COALESCE(field_sources, '{}'), '$.artwork', ?)
              WHERE id = ? AND image_url IS NULL AND local_image_path IS NULL AND wheel_image_path IS NULL`,
            relPath, sourceLabel, gameId,
        );
        return (res.changes ?? 0) > 0;
    }
}
