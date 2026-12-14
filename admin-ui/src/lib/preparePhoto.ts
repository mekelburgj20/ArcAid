import { normalizePhotoFile } from './photoNormalize';

export const PHOTO_UNSUPPORTED = "That photo format isn't supported — please use a PNG or JPEG.";
export const PHOTO_TOO_BIG = 'That photo is too big. The limit is 30 MB.';
/** The server's own upload limit (`rooms.ts`, `global.ts`). */
export const PHOTO_MAX_BYTES = 30 * 1024 * 1024;

export type PreparedPhoto = { ok: true; file: File } | { ok: false; message: string };

/**
 * B19 - the one door every score photo comes through (taken, chosen, pasted or
 * shared): `normalizePhotoFile` (an iPhone HEIC becomes a JPEG where the
 * browser can open it), then the server's size limit, with the words to show
 * when the photo can't be used.
 */
export async function preparePhoto(file: File): Promise<PreparedPhoto> {
    const normalized = await normalizePhotoFile(file);
    if (!normalized) return { ok: false, message: PHOTO_UNSUPPORTED };
    if (normalized.size > PHOTO_MAX_BYTES) return { ok: false, message: PHOTO_TOO_BIG };
    return { ok: true, file: normalized };
}
