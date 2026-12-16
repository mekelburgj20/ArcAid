/**
 * B19 - the one score photo waiting for its game.
 *
 * A photo can arrive before Arcaid knows which game it is for: pasted on any
 * page, picked on `/share`, or shared from the phone's share sheet (Android).
 * It waits here until the player submits it, and it never leaves the device
 * before that:
 *
 *  - IN MEMORY, for this page load. Leaving `/share` for another Arcaid page
 *    and coming back keeps it.
 *  - IN THE STASH, the browser's own Cache Storage, when a page load lies in
 *    between. The service worker puts a shared photo there (`public/sw.js`,
 *    which writes the same cache name, key and headers); this file puts a
 *    pasted one there when the player has to log in first.
 *
 * One photo at a time: a new one replaces the last. Removed on submit, on
 * "Remove photo", on sign-out and after 24 hours. Every photo has an id, so a
 * tab that finishes with its own photo never deletes a newer one from another.
 */

export const SHARE_CACHE = 'arcaid-share-v1';
export const SHARE_KEY = '/__share/photo';
export const SHARE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface HeldPhoto {
    id: string;
    file: File;
}

let held: HeldPhoto | null = null;

type DropListener = (id: string | null) => void;
const dropListeners = new Set<DropListener>();
const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('arcaid-share-photo');
channel?.addEventListener('message', (e: MessageEvent) => {
    // Another tab is done with a photo (an id) or signed out (null = any photo).
    const id = typeof e.data === 'string' ? e.data : null;
    if (id !== null && held?.id !== id) return;
    held = null;
    for (const listener of dropListeners) listener(id);
});

/** Told when ANOTHER tab submitted, removed or signed out of the photo this one holds. */
export function onPhotoDroppedElsewhere(listener: DropListener): () => void {
    dropListeners.add(listener);
    return () => { dropListeners.delete(listener); };
}

export function heldPhoto(): HeldPhoto | null {
    return held;
}

/** Keep `file` for this page load, in place of any photo before it. */
export function holdPhoto(file: File): HeldPhoto {
    held = { id: `${Date.now()}-${Math.random().toString(36).slice(2)}`, file };
    return held;
}

/** The same photo, now read into memory and in a format the server takes. */
export function settlePhoto(id: string, file: File): void {
    if (held?.id === id) held = { id, file };
}

/** The stash, or null where the browser has none (an insecure address, storage switched off). */
async function openStash(): Promise<Cache | null> {
    try {
        return typeof caches === 'undefined' ? null : await caches.open(SHARE_CACHE);
    } catch {
        return null;
    }
}

/** Put the photo where the next page load finds it. False = the browser would not keep it. */
export async function stashPhoto(photo: HeldPhoto): Promise<boolean> {
    const stash = await openStash();
    if (!stash) return false;
    try {
        await stash.put(SHARE_KEY, new Response(photo.file, {
            headers: {
                'content-type': photo.file.type || 'application/octet-stream',
                'x-share-id': photo.id,
                'x-share-at': String(Date.now()),
                'x-share-name': encodeURIComponent(photo.file.name || 'photo'),
            },
        }));
        return true;
    } catch {
        return false;
    }
}

function nameFrom(header: string | null): string {
    try {
        return decodeURIComponent(header ?? '') || 'photo';
    } catch {
        return 'photo';
    }
}

/** Older than 24 hours (or with no readable time) is expired. */
function isExpired(stashed: Response): boolean {
    const at = Number(stashed.headers.get('x-share-at'));
    return !Number.isFinite(at) || at <= 0 || Date.now() - at > SHARE_MAX_AGE_MS;
}

/** The photo an earlier page load (or the service worker) left, now held; null when there is none. */
export async function takeStashedPhoto(): Promise<HeldPhoto | null> {
    const stash = await openStash();
    if (!stash) return null;
    try {
        const found = await stash.match(SHARE_KEY);
        if (!found) return null;
        if (isExpired(found)) {
            await stash.delete(SHARE_KEY);
            return null;
        }
        const bytes = await found.blob();
        const type = found.headers.get('content-type') ?? '';
        held = {
            id: found.headers.get('x-share-id') ?? `${Date.now()}`,
            file: new File([bytes], nameFrom(found.headers.get('x-share-name')), {
                type: type === 'application/octet-stream' ? '' : type,
            }),
        };
        return held;
    } catch {
        return null;
    }
}

async function unstash(matches: (stashed: Response) => boolean): Promise<void> {
    const stash = await openStash();
    if (!stash) return;
    try {
        const found = await stash.match(SHARE_KEY);
        if (found && matches(found)) await stash.delete(SHARE_KEY);
    } catch { /* nothing readable to remove */ }
}

/** Done with this photo: submitted, or removed by the player. A newer photo stays. */
export async function dropPhoto(id: string): Promise<void> {
    if (held?.id === id) held = null;
    channel?.postMessage(id);
    await unstash(found => found.headers.get('x-share-id') === id);
}

/** Sign-out: whatever photo is waiting goes, in every tab. */
export async function dropAnyPhoto(): Promise<void> {
    held = null;
    channel?.postMessage(null);
    await unstash(() => true);
}

/** Once per page load, anywhere in Arcaid: a shared photo nobody came back for does not stay. */
export async function sweepExpiredPhoto(): Promise<void> {
    // `has` first, so a browser that never shared a photo gets no empty cache.
    try {
        if (typeof caches === 'undefined' || !(await caches.has(SHARE_CACHE))) return;
    } catch {
        return;
    }
    await unstash(isExpired);
}
