import { useCallback, useEffect, useState } from 'react';
import Dialog from './parts/Dialog';
import Button from './parts/Button';
import { SkeletonRows } from './parts/Skeleton';
import { api, ApiError } from '../lib/api';

/** What the server says would go (`TableScoreRemovalService.preview`). */
interface RemovalPreview {
    scores: number;
    players: number;
    photos: number;
    globalCopies: number;
    kept: number;
    statsOnly: number;
    tournaments: Array<string | null>;
    sharedBy: string[];
    check: string;
}

const count = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

function listed(names: string[]): string {
    return names.length < 2 ? names[0] ?? '' : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** The public pages carry the viewer's own token; the admin pages go through `api`. */
async function call<T>(method: 'GET' | 'DELETE', path: string, playerToken?: string): Promise<T> {
    if (!playerToken) return method === 'GET' ? api.get<T>(path) : api.delete<T>(path);
    const res = await fetch(`/api${path}`, { method, headers: { Authorization: `Bearer ${playerToken}` } });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(body.error || `Request failed (HTTP ${res.status})`, res.status, body);
    return body;
}

/**
 * B22 - removing a table, and its scores.
 *
 * With `gameId` it is Remove game: the scores stay unless the box is ticked.
 * Without, it is a Room Scores card whose game is already gone: only the
 * scores are left, so they are what is removed. Either way the numbers come
 * from the server first, and the delete carries them back (`check`), so it is
 * refused when anything changed in between.
 */
export default function RemoveTableDialog({ roomId, gameId, gameName, title, playerToken, onClose, onRemoved }: {
    roomId: string;
    gameId?: string;
    /** The name the scores are filed under. */
    gameName: string;
    title: string;
    playerToken?: string;
    onClose: () => void;
    /** `message` says what happened, for a toast. */
    onRemoved: (message: string) => void;
}) {
    const [withScores, setWithScores] = useState(!gameId);
    const [preview, setPreview] = useState<RemovalPreview | null>(null);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    const gamePath = `/rooms/${roomId}/admin/games/${gameId}`;
    const tablePath = `/rooms/${roomId}/admin/name-only-table?name=${encodeURIComponent(gameName)}`;
    const previewPath = gameId ? `${gamePath}/score-removal` : tablePath;

    const load = useCallback(async () => {
        try {
            setPreview(await call<RemovalPreview>('GET', previewPath, playerToken));
            setLoadError(null);
        } catch (err) {
            setPreview(null);
            setLoadError(err instanceof ApiError && err.status < 500 ? err.message : 'Could not count the scores.');
        }
    }, [previewPath, playerToken]);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the count is asked for when it is first needed
    useEffect(() => { if (withScores) void load(); }, [withScores, load]);

    const remove = async () => {
        setBusy(true);
        setError(null);
        try {
            const check = withScores ? `check=${preview!.check}` : '';
            const path = !gameId ? `${tablePath}&${check}` : withScores ? `${gamePath}?scores=delete&${check}` : gamePath;
            const res = await call<{ stillRunning?: boolean }>('DELETE', path, playerToken);
            onRemoved(res.stillRunning
                ? `Still deleting ${title}. It carries on by itself, and Activity says when it is done.`
                : withScores && preview!.scores > 0
                    ? `Removed ${title} and ${count(preview!.scores, 'score', 'scores')}`
                    : `Removed ${title}`);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not remove it. Try again.');
            setBusy(false);
            // The numbers may be different now: show what would go this time.
            if (withScores) { setPreview(null); void load(); }
        }
    };

    const played = preview?.tournaments.filter((t): t is string => !!t) ?? [];
    const lostTournament = !!preview?.tournaments.includes(null);

    return (
        <Dialog
            open
            onOpenChange={next => { if (!next && !busy) onClose(); }}
            tone="red"
            label={gameId ? 'Remove game' : 'Remove this table'}
            title={title}
            description={gameId
                ? 'This takes the game off the leaderboard, and off iScored if it is there. Its scores stay in Room Scores and in player history unless you tick the box.'
                : 'No game in this room has this name. This deletes the scores filed under it.'}
            sheet
            footer={(
                <>
                    <Button variant="secondary" onClick={onClose} disabled={busy}>Cancel</Button>
                    <Button variant="danger" onClick={() => void remove()} disabled={busy || (withScores && !preview)} aria-busy={busy || undefined}>
                        {busy ? 'Removing' : !withScores || !preview?.scores
                            ? (gameId ? 'Remove game' : 'Remove table')
                            : `${gameId ? 'Remove game and' : 'Delete'} ${count(preview.scores, 'score', 'scores')}`}
                    </Button>
                </>
            )}
        >
            {gameId && (
                <label className="flex min-h-11 cursor-pointer items-center gap-3 text-sm text-primary">
                    <input
                        type="checkbox"
                        className="h-5 w-5 shrink-0"
                        checked={withScores}
                        disabled={busy}
                        onChange={e => { setWithScores(e.target.checked); setError(null); }}
                    />
                    Also delete every score and photo
                </label>
            )}
            {withScores && (
                <div className="text-sm leading-relaxed" aria-live="polite">
                    {loadError ? (
                        <>
                            <p className="ink-danger">{loadError}</p>
                            <Button variant="secondary" size="sm" className="mt-2 min-h-11 px-4" onClick={() => void load()}>Try again</Button>
                        </>
                    ) : !preview ? (
                        <SkeletonRows count={1} label="Counting the scores" />
                    ) : (
                        <>
                            {preview.scores === 0 && preview.statsOnly === 0 ? (
                                <p className="mt-2 text-primary">This game has no scores of its own.</p>
                            ) : (
                                <>
                                    <p className="mt-2 font-semibold text-primary">Deleted for good, with no way back:</p>
                                    <ul className="mt-1 list-disc space-y-1 pl-5 text-primary">
                                        {preview.scores > 0 && <li>{count(preview.scores, 'score', 'scores')} by {count(preview.players, 'player', 'players')}</li>}
                                        {preview.photos > 0 && <li>{count(preview.photos, 'photo', 'photos')}</li>}
                                        {preview.globalCopies > 0 && <li>{count(preview.globalCopies, 'copy', 'copies')} on the Global Scoreboard</li>}
                                        {preview.statsOnly > 0 && <li>{count(preview.statsOnly, 'old entry', 'old entries')} that only Stats still counts</li>}
                                    </ul>
                                </>
                            )}
                            {(played.length > 0 || lostTournament) && (
                                <p className="mt-3 text-muted">
                                    Played in {listed([...played, ...(lostTournament ? ['a tournament that was deleted'] : [])])}.
                                </p>
                            )}
                            {preview.sharedBy.length > 1 && (
                                <p className="mt-3 text-primary">More than one game goes by this name here, and the scores of all of them go: {preview.sharedBy.join('; ')}.</p>
                            )}
                            {preview.kept > 0 && (
                                <p className="mt-3 text-muted">
                                    {count(preview.kept, 'other score', 'other scores')} under this name {preview.kept === 1 ? 'stays' : 'stay'}:{' '}
                                    {gameId ? 'from another tournament, another run of this table, free play, or another game with the same name.' : 'from a game that is still in this room.'}
                                </p>
                            )}
                        </>
                    )}
                </div>
            )}
            {error && <p className="mt-3 text-sm ink-danger" role="alert">{error}</p>}
        </Dialog>
    );
}
