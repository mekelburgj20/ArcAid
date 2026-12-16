import type { SubmissionTarget } from '../components/SubmissionSheet';
import { dropPhoto, heldPhoto, holdPhoto, stashPhoto, SHARE_MAX_AGE_MS } from './sharePhoto';
import { safeReturnPath } from './returnPath';

/**
 * B52 - the score form across a login.
 *
 * Logging in leaves Arcaid and loads a new page. The form's game, and whatever
 * was already in the form (a login can also run out halfway through one), wait
 * here for exactly that long:
 *
 *  - this record, one at a time, in `localStorage` (like the return path: a
 *    phone can hand the login back in another tab, where `sessionStorage` is
 *    empty);
 *  - its photo, in the one photo stash every score photo uses (`sharePhoto`).
 *
 * The return address carries `?submit-resume=<id>`. The id only opens what
 * this browser kept, so an address from somebody else opens nothing. Coming
 * back CONSUMES the record: from then on the form holds it, as if it had never
 * closed, and nothing is sent until the player presses Submit. Closing the
 * form, signing out and 24 hours clear one that was never come back for.
 */

export const RESUME_PARAM = 'submit-resume';
export const RESUME_STORAGE_KEY = 'arcaid_submission_resume';

/** What the player had put in the form. */
export interface TypedSubmission {
    score: string;
    engine: string;
    device: string;
    excludeFromGlobal: boolean;
}

export interface SubmissionResume {
    id: string;
    at: number;
    target: SubmissionTarget;
    roomSlug?: string;
    discordEnabled?: boolean;
    /** The player who typed it; null when nobody had logged in yet. It is given back to nobody else. */
    ownerId: string | null;
    typed: TypedSubmission;
    /** The stashed photo's id; null when the form had none. */
    photoId: string | null;
    /** The photo belongs to the page under the form (`/share`), which removes it itself. */
    photoIsPages: boolean;
}

const isText = (v: unknown): v is string => typeof v === 'string' && v !== '';

/** What an older build or a stray hand left behind is not a target. */
function isTarget(t: unknown): t is SubmissionTarget {
    if (!t || typeof t !== 'object') return false;
    const { kind, roomId, gameName, globalGameId } = t as Record<string, unknown>;
    if (!isText(gameName)) return false;
    if (kind === 'tournament') return isText(roomId);
    if (kind === 'freeplay') return isText(roomId) && isText(globalGameId);
    return kind === 'global' && isText(globalGameId);
}

function readRecord(): SubmissionResume | null {
    try {
        const kept = JSON.parse(localStorage.getItem(RESUME_STORAGE_KEY) ?? 'null') as SubmissionResume | null;
        return kept && isText(kept.id) && isTarget(kept.target) && kept.typed ? kept : null;
    } catch {
        return null;
    }
}

const isExpired = (kept: SubmissionResume) => !(Date.now() - kept.at <= SHARE_MAX_AGE_MS);

/** The form `id` names, if this browser kept it less than 24 hours ago. */
export function findResume(id: string | null): SubmissionResume | null {
    const kept = id ? readRecord() : null;
    return kept && kept.id === id && !isExpired(kept) ? kept : null;
}

let reopened = false;

/** Take the record out, leaving its photo for the form that is opening. */
export function consumeResume(id: string): void {
    if (readRecord()?.id !== id) return;
    reopened = true;
    localStorage.removeItem(RESUME_STORAGE_KEY);
}

/** This page load came back to an open form: not the moment for a tour. */
export function cameBackToForm(): boolean {
    return reopened;
}

/** Forget the kept form and its photo: all of it, or only the one with this id. */
export async function forgetResume(id?: string): Promise<void> {
    const kept = readRecord();
    if (id && kept?.id !== id) return;
    try { localStorage.removeItem(RESUME_STORAGE_KEY); } catch { /* storage switched off: nothing was kept */ }
    if (kept?.photoId && !kept.photoIsPages) await dropPhoto(kept.photoId);
}

/** Once per page load, anywhere in Arcaid. */
export function sweepExpiredResume(): void {
    const kept = readRecord();
    if (kept && isExpired(kept)) void forgetResume(kept.id);
}

export type KeptForLogin =
    | { ok: true; id: string | null; returnPath: string }
    /** This browser will not keep the photo; everything else is fine. */
    | { ok: false };

/**
 * Keep the open form and say where the login should come back to: the page the
 * player is on, with the marker that opens the form again. Where the browser
 * keeps nothing at all, it is still that page.
 */
export async function keepForLogin(
    form: Pick<SubmissionResume, 'target' | 'roomSlug' | 'discordEnabled' | 'ownerId' | 'typed'>,
    photo: File | null,
): Promise<KeptForLogin> {
    // Awaited, so taking the last photo out never takes this one with it.
    await forgetResume();
    const held = heldPhoto();
    const photoIsPages = !!photo && held?.file === photo;
    const kept = photo ? (photoIsPages ? held! : holdPhoto(photo)) : null;
    if (kept && !(await stashPhoto(kept))) return { ok: false };

    const here = new URL(window.location.href);
    here.searchParams.delete(RESUME_PARAM);
    const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    try {
        localStorage.setItem(RESUME_STORAGE_KEY, JSON.stringify({
            ...form, id, at: Date.now(), photoId: kept?.id ?? null, photoIsPages,
        } satisfies SubmissionResume));
    } catch {
        if (kept && !photoIsPages) void dropPhoto(kept.id);
        return { ok: true, id: null, returnPath: safeReturnPath(here.pathname + here.search) ?? '/' };
    }
    here.searchParams.set(RESUME_PARAM, id);
    const returnPath = safeReturnPath(here.pathname + here.search) ?? '/';
    // The browser's Back button, pressed on the login page, finds the form too.
    window.history.replaceState(window.history.state, '', returnPath);
    return { ok: true, id, returnPath };
}

/** The page to open once a score is in, with the player's row lit on a room's game page. */
export function scorePagePath(target: SubmissionTarget, roomSlug: string | undefined, playerName: string): string {
    if (target.kind === 'global') return `/games/${target.globalGameId}`;
    if (!roomSlug) return '/';
    return `/${roomSlug}/games/${encodeURIComponent(target.gameName)}?highlight=${encodeURIComponent(playerName)}`;
}

const POSTED_EVENT = 'arcaid_resumed_score_posted';

/** A score sent from a form that `PendingSubmissionWatcher` reopened: the page under it reads its board again. */
export function announceResumedScore(): void {
    window.dispatchEvent(new Event(POSTED_EVENT));
}

export function onResumedScore(reload: () => void): () => void {
    window.addEventListener(POSTED_EVENT, reload);
    return () => window.removeEventListener(POSTED_EVENT, reload);
}
