import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import SubmissionSheet, {
    PENDING_SUBMISSION_STORAGE_KEY,
    type SubmissionTarget,
} from './SubmissionSheet';
import { useViewerAuth } from '../contexts/ViewerAuthContext';
import { useSubmissionResume } from '../hooks/useSubmissionResume';
import { announceResumedScore } from '../lib/submissionResume';
import { Dialog } from './parts/Dialog';
import Button from './parts/Button';

/**
 * Sprint 10 + 13 — resumes or cancels a server-stored submission draft after
 * the user returns from Discord OAuth. Mounted at the top level of PublicLayout.
 *
 * v2.79.0 (login mandate) — `SubmissionSheet` no longer has an anonymous
 * flow, so nothing in the app creates NEW drafts anymore (login is required
 * before the form ever renders, with nothing typed yet to preserve across an
 * OAuth round-trip). This watcher stays mounted only to resolve any draft
 * that was already in flight when this change deployed:
 *   • ?submit-draft=<state>     — OAuth succeeded; open SubmissionSheet in
 *                                 auto-commit mode, POST /commit with the
 *                                 player token.
 *   • ?submit-cancelled=<state> — User clicked "Cancel" on Discord's OAuth
 *                                 screen (access_denied). Offer to discard the
 *                                 saved draft (the "submit as guest" fallback
 *                                 this used to offer called a route that's
 *                                 gone now — every submission requires login).
 *
 * B52 — and the score form a player logged in from:
 *   • ?submit-resume=<id>       — open the form again with what was in it, kept
 *                                 in this browser (`lib/submissionResume`). It
 *                                 is an open form like any other: nothing is
 *                                 sent until the player presses Submit. A login
 *                                 that was cancelled comes back the same way,
 *                                 at the form's login step.
 * Mounted by PublicLayout (every room page) and by the two global pages with a
 * score form. The QR submit page and `/share` own their form, so they read
 * `useSubmissionResume` themselves.
 */

interface LocalDraft {
    stateParam: string;
    target: SubmissionTarget;
    createdAt: number;
}

function readSessionDraft(): LocalDraft | null {
    try {
        const raw = sessionStorage.getItem(PENDING_SUBMISSION_STORAGE_KEY);
        if (!raw) return null;
        return JSON.parse(raw) as LocalDraft;
    } catch {
        return null;
    }
}

type ResolvedDraft = { stateParam: string; target: SubmissionTarget; roomSlug?: string };

export default function PendingSubmissionWatcher({ roomSlug }: { roomSlug?: string }) {
    const { playerToken } = useViewerAuth();
    const [searchParams, setSearchParams] = useSearchParams();
    const [commitDraft, setCommitDraft] = useState<ResolvedDraft | null>(null);
    const [cancelDraft, setCancelDraft] = useState<ResolvedDraft | null>(null);
    const [cancelBusy, setCancelBusy] = useState(false);
    const { resume, done: resumeDone } = useSubmissionResume();

    const stateParam = searchParams.get('submit-draft');
    const cancelledState = searchParams.get('submit-cancelled');

    // Resolve commit draft on successful OAuth return.
    useEffect(() => {
        if (!stateParam || !playerToken) return;
        let cancelled = false;
        (async () => {
            const local = readSessionDraft();
            if (local && local.stateParam === stateParam) {
                if (!cancelled) setCommitDraft({ stateParam, target: local.target, roomSlug });
                return;
            }
            try {
                const res = await fetch(`/api/submission-drafts/${encodeURIComponent(stateParam)}`);
                if (!res.ok) return;
                const data = await res.json();
                if (!cancelled && data?.target) {
                    setCommitDraft({ stateParam, target: data.target as SubmissionTarget, roomSlug });
                }
            } catch {
                /* draft missing or expired — silently drop */
            }
        })();
        return () => { cancelled = true; };
    }, [stateParam, playerToken, roomSlug]);

    // Resolve cancel draft. Two paths:
    //   1. Explicit (v2.0.0): DiscordCallback set ?submit-cancelled=<state> after access_denied.
    //   2. Implicit (v2.0.1): user closed the Discord tab / hit the X — no redirect.
    //      They reach the origin URL some other way; sessionStorage still holds
    //      the breadcrumb. After a short settling delay we surface the modal
    //      so the draft doesn't silently expire.
    useEffect(() => {
        let cancelled = false;

        const resolveCancel = async (state: string) => {
            const local = readSessionDraft();
            if (local && local.stateParam === state) {
                if (!cancelled) setCancelDraft({ stateParam: state, target: local.target, roomSlug });
                return;
            }
            try {
                const res = await fetch(`/api/submission-drafts/${encodeURIComponent(state)}`);
                if (!res.ok) {
                    // Draft gone — clean up stale breadcrumb.
                    sessionStorage.removeItem(PENDING_SUBMISSION_STORAGE_KEY);
                    return;
                }
                const data = await res.json();
                if (!cancelled && data?.target) {
                    setCancelDraft({ stateParam: state, target: data.target as SubmissionTarget, roomSlug });
                }
            } catch { /* ignore */ }
        };

        if (cancelledState) {
            resolveCancel(cancelledState);
            return () => { cancelled = true; };
        }

        // Implicit-cancel detection: sessionStorage has a draft and we're NOT
        // in the middle of the commit path. Delay so a slow commit effect
        // running first (?submit-draft + token) gets a chance to claim it.
        if (!stateParam && !playerToken) {
            const local = readSessionDraft();
            if (local) {
                const timer = window.setTimeout(() => {
                    if (!cancelled) resolveCancel(local.stateParam);
                }, 800);
                return () => { cancelled = true; window.clearTimeout(timer); };
            }
        }

        return () => { cancelled = true; };
    }, [cancelledState, stateParam, playerToken, roomSlug]);

    const clearCommit = () => {
        setCommitDraft(null);
        sessionStorage.removeItem(PENDING_SUBMISSION_STORAGE_KEY);
        const next = new URLSearchParams(searchParams);
        next.delete('submit-draft');
        setSearchParams(next, { replace: true });
    };

    const clearCancel = () => {
        setCancelDraft(null);
        sessionStorage.removeItem(PENDING_SUBMISSION_STORAGE_KEY);
        const next = new URLSearchParams(searchParams);
        next.delete('submit-cancelled');
        setSearchParams(next, { replace: true });
    };

    const handleDiscard = async () => {
        if (!cancelDraft) return;
        setCancelBusy(true);
        try {
            await fetch(`/api/submission-drafts/${encodeURIComponent(cancelDraft.stateParam)}`, {
                method: 'DELETE',
            });
        } catch { /* best effort */ }
        clearCancel();
        setCancelBusy(false);
    };

    return (
        <>
            {commitDraft && (
                <SubmissionSheet
                    target={commitDraft.target}
                    commitDraftState={commitDraft.stateParam}
                    roomSlug={commitDraft.roomSlug}
                    onClose={clearCommit}
                />
            )}

            {resume && !commitDraft && (
                <SubmissionSheet
                    target={resume.target}
                    resume={resume}
                    roomSlug={resume.roomSlug}
                    discordEnabled={resume.discordEnabled}
                    onClose={resumeDone}
                    onSubmitted={() => { resumeDone(); announceResumedScore(); }}
                />
            )}

            {cancelDraft && (
                // A notice with one action. Escape, a press outside and the x
                // only put it away (the saved draft expires by itself);
                // Discard also deletes the draft on the server.
                <Dialog
                    open
                    onOpenChange={o => { if (!o) clearCancel(); }}
                    tone="red"
                    label="Score not sent"
                    title="Login cancelled"
                    footer={(
                        <Button variant="danger" onClick={handleDiscard} disabled={cancelBusy}>
                            Discard
                        </Button>
                    )}
                >
                    <p className="text-sm text-muted">
                        You cancelled the Discord login. Your score for{' '}
                        <span className="text-primary font-medium">
                            {cancelDraft.target.gameName}
                        </span>{' '}
                        was not submitted — scores require login.
                    </p>
                </Dialog>
            )}
        </>
    );
}
