import { useEffect, useState } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import SubmissionSheet from '../components/SubmissionSheet';
import RoomMessageToast from '../components/RoomMessageToast';
import { getPortal } from '../lib/portal';
import { roomFetch } from '../lib/roomFetch';
import { useSubmissionResume } from '../hooks/useSubmissionResume';
import { scorePagePath } from '../lib/submissionResume';
import { useDepsChanged } from '../hooks/useDepsChanged';

/**
 * Standalone score-submit page (e.g. the QR code target from scoreboard cards).
 *
 * Sprint 10 — rewritten as a thin wrapper over SubmissionSheet. Resolves the
 * room + game from the URL, then mounts SubmissionSheet in page context. All
 * anonymous-flow / cooldown / draft-handoff logic lives in SubmissionSheet.
 */
export default function ScoreSubmit() {
    const { slug, gameId } = useParams<{ slug: string; gameId: string }>();
    const navigate = useNavigate();

    const [roomId, setRoomId] = useState<string | null>(null);
    const [gameName, setGameName] = useState<string | null>(null);
    const [gameStatus, setGameStatus] = useState<string | undefined>(undefined);
    const [requirePhoto, setRequirePhoto] = useState(false);
    const [error, setError] = useState<string | null>(null);
    // B52: this page is its form, so a login simply fills it in again.
    const { resume } = useSubmissionResume();

    // Another game clears the last one's error in the render that names it (X8.2).
    const gameChanged = useDepsChanged([slug, gameId]);
    if (gameChanged && slug && gameId) setError(null);

    useEffect(() => {
        if (!slug || !gameId) return;
        let cancelled = false;
        (async () => {
            try {
                const portal = await getPortal(slug).catch(() => { throw new Error('Room not found'); });
                const id = portal.roomId;
                if (cancelled) return;
                setRoomId(id);

                const info = await roomFetch(`/api/rooms/${id}/games/${gameId}/info`);
                if (!info.ok) throw new Error('Game not found');
                const data = await info.json();
                if (cancelled) return;
                setGameName(data.name);
                setGameStatus(data.status);
                setRequirePhoto(!!data.requirePhoto);
            } catch (err) {
                if (!cancelled) setError(err instanceof Error ? err.message : 'Could not load game');
            }
        })();
        return () => { cancelled = true; };
    }, [slug, gameId]);

    if (error) {
        return (
            <div className="min-h-screen bg-deep flex items-center justify-center px-4">
                <div className="bg-surface border border-border rounded-lg p-6 max-w-md w-full text-center">
                    <p className="text-neon-amber font-display text-sm mb-4">{error}</p>
                    <Link to={`/${slug}`} className="text-neon-cyan hover:underline text-sm">
                        Back to leaderboard
                    </Link>
                </div>
            </div>
        );
    }

    if (!roomId || !gameName) {
        return (
            <div className="min-h-screen bg-deep flex items-center justify-center">
                <div className="w-8 h-8 border-2 border-neon-cyan/30 border-t-neon-cyan rounded-full animate-spin" />
            </div>
        );
    }

    return (
        <>
        <RoomMessageToast roomId={roomId} />
        <SubmissionSheet
            target={{ kind: 'tournament', roomId, gameName, gameStatus, requirePhoto, gameId }}
            resume={resume ?? undefined}
            roomSlug={slug}
            onClose={() => navigate(`/${slug}`)}
            onSubmitted={() => {
                // SubmissionSheet writes the resolved (possibly auto-suffixed)
                // player name to localStorage 'arcaid-player-name' before firing
                // onSubmitted, so reading it here yields the canonical name. We
                // deep-link to the game's room detail page with a ?highlight=
                // query param so the just-submitted row gets highlighted.
                navigate(scorePagePath(
                    { kind: 'tournament', roomId, gameName }, slug, localStorage.getItem('arcaid-player-name') || '',
                ));
            }}
        />
        </>
    );
}
