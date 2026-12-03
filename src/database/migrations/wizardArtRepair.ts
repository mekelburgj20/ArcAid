import fs from 'fs';
import path from 'path';
import type { Database } from 'sqlite';
import { wizardFolderSlugs } from '../../utils/wizardLegacy.js';

export interface WizardArtRepairResult {
    /** Rows whose saved Wizard picture is missing on disk. */
    examined: number;
    /** Repointed at the same folder's WebP. */
    repointed: number;
    /** No WebP for any of the row's folders: the saved path was cleared. */
    cleared: number;
    /** True when this machine holds no Wizard pictures at all (nothing done). */
    skippedNoImages: boolean;
    /** Names of the changed rows, for the log. */
    names: string[];
}

/** The downloader's file-name rule (`downloadWizardImage`). */
function safeSlug(slug: string): string {
    return slug.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
}

/**
 * Migration 241 (C24, v2.304.1): the nightly Wizard art pass deleted
 * `wizard/<folder>.png` when it saved the folder's WebP, though a README-era
 * entry for the same folder (a separate row the pass does not update) still
 * pointed at the PNG. 43 approved entries were left naming a missing file, so
 * their cards and pages showed a broken picture; their `image_url` (the
 * Wizard repo's deleted `external/` folder or README picture) is dead too.
 *
 * Each row whose saved Wizard picture is missing gets the WebP of the same
 * folder when one is on disk (the missing file's own name first, then the
 * folders its links name), else its saved path is cleared. `image_url` is
 * never touched: on a README-era row it is the record of its Wizard folder,
 * which Old Wizard Rows pairs it by (`wizardFolderSlugs`).
 *
 * A machine with no `data/catalogue-images/wizard` folder (a dev copy of the
 * database without the pictures) is left alone. Idempotent.
 */
export async function repairMissingWizardArt(db: Database, root: string = process.cwd()): Promise<WizardArtRepairResult> {
    const result: WizardArtRepairResult = { examined: 0, repointed: 0, cleared: 0, skippedNoImages: false, names: [] };
    const wizardDir = path.join(root, 'data', 'catalogue-images', 'wizard');
    if (!fs.existsSync(wizardDir)) {
        result.skippedNoImages = true;
        return result;
    }
    const rows = await db.all<Array<{
        id: string;
        name: string;
        local_image_path: string;
        external_url: string | null;
        image_url: string | null;
        table_download_urls: string | null;
    }>>(
        `SELECT id, name, local_image_path, external_url, image_url, table_download_urls
           FROM global_games
          WHERE local_image_path LIKE 'data/catalogue-images/wizard/%'`,
    );
    for (const row of rows) {
        if (fs.existsSync(path.join(root, row.local_image_path))) continue;
        result.examined++;
        const own = path.basename(row.local_image_path).replace(/\.[^.]+$/, '');
        const candidates = [own, ...wizardFolderSlugs(row)].map(safeSlug);
        const found = candidates.find(s => s && fs.existsSync(path.join(wizardDir, `${s}.webp`)));
        const next = found ? `data/catalogue-images/wizard/${found}.webp` : null;
        await db.run(`UPDATE global_games SET local_image_path = ? WHERE id = ?`, next, row.id);
        if (next) result.repointed++;
        else result.cleared++;
        result.names.push(row.name);
    }
    return result;
}
