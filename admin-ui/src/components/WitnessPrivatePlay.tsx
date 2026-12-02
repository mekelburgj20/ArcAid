import { useState } from 'react';
import { formatScore } from '../lib/format';
import { boardLabel, whenText, type PrivatePlayOptions, type RecentPlay } from '../lib/witnessPlays';
import Button from './parts/Button';
import { ConfirmDialog, Dialog } from './parts/Dialog';
import LoadFailedNotice from './LoadFailedNotice';
import { SkeletonRows } from './parts/Skeleton';

/**
 * W140 (ADR 0052) - the Post and Delete actions of a game played on "Nowhere",
 * under its row in "Where your plays went". The player chooses where it goes:
 * the Global Scoreboard alone, or tournaments whose table is still open (the
 * server's list, asked for when the dialog opens and checked again on Post).
 * Nothing is chosen for them, because posting is public and final.
 */
export default function WitnessPrivatePlay({ play, playerToken, onChanged }: {
    play: RecentPlay & { privatePlay: NonNullable<RecentPlay['privatePlay']> };
    playerToken: string | null;
    /** It was posted or deleted: the list is out of date. `note` is for the player, when there is one. */
    onChanged: (note: string | null) => void;
}) {
    const [posting, setPosting] = useState(false);
    const [deleting, setDeleting] = useState(false);
    const [options, setOptions] = useState<PrivatePlayOptions | null>(null);
    const [optionsFailed, setOptionsFailed] = useState(false);
    /** `global`, or the chosen tournaments' game ids; empty = nothing chosen yet. */
    const [choice, setChoice] = useState<'global' | string[]>([]);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const base = `/api/me/witness/private-plays/${play.privatePlay.id}`;
    const headers = { Authorization: `Bearer ${playerToken ?? ''}`, 'Content-Type': 'application/json' };
    const what = `${play.tableName}, ${formatScore(play.score)}`;

    const loadOptions = async () => {
        setOptions(null);
        setOptionsFailed(false);
        try {
            const res = await fetch(`${base}/options`, { headers });
            const body = await res.json();
            if (!res.ok || !Array.isArray(body.boards) || !Array.isArray(body.locked)) throw new Error();
            setOptions(body);
        } catch {
            setOptionsFailed(true);
        }
    };

    const open = () => {
        setChoice([]);
        setError(null);
        setPosting(true);
        void loadOptions();
    };

    /** Sends one action: the answer, or null when it failed (the error is shown). */
    const send = async (url: string, init: RequestInit): Promise<{ notPosted?: Array<{ gameId: string | null; reason: string | null }> } | null> => {
        setBusy(true);
        setError(null);
        try {
            const res = await fetch(url, { ...init, headers });
            const body = await res.json().catch(() => ({}));
            if (res.ok) return body;
            setError(body.error || 'That did not work. Try again.');
            // A table can close while the dialog is open: show what is left.
            if (body.code === 'NOT_OPEN') { setChoice([]); void loadOptions(); }
        } catch {
            setError('That did not work. Try again.');
        } finally {
            setBusy(false);
        }
        return null;
    };

    const post = async () => {
        const body = await send(`${base}/post`, {
            method: 'POST',
            body: JSON.stringify(choice === 'global' ? { global: true } : { gameIds: choice }),
        });
        if (!body) return;
        setPosting(false);
        const refused = (body.notPosted ?? []).map(n => {
            const board = options?.boards.find(b => b.gameId === n.gameId);
            return `${board ? boardLabel(board) : 'One tournament'} did not take it${n.reason ? `: ${n.reason}` : ''}.`;
        });
        onChanged(refused.length > 0 ? refused.join(' ') : null);
    };

    const remove = async () => {
        if (!await send(base, { method: 'DELETE' })) { setDeleting(false); return; }
        setDeleting(false);
        onChanged(null);
    };

    const toggle = (gameId: string) => setChoice(c => {
        const ids = c === 'global' ? [] : c;
        return ids.includes(gameId) ? ids.filter(id => id !== gameId) : [...ids, gameId];
    });

    const chosen = choice === 'global' || choice.length > 0;
    const row = 'flex items-start gap-2 py-2 text-sm text-primary cursor-pointer';

    return (
        <div className="mt-1" data-testid="private-play">
            <p className="text-xs text-muted">
                Only you can see this game. It is kept until {whenText(play.privatePlay.keptUntil).split(',')[0]}.
            </p>
            <div className="mt-1.5 flex flex-wrap gap-2">
                <Button size="xs" onClick={open} aria-label={`Post ${what}`}>Post this score</Button>
                <Button size="xs" variant="secondary" onClick={() => { setError(null); setDeleting(true); }} aria-label={`Delete ${what}`}>Delete</Button>
            </div>
            {error && !posting && <p className="mt-1 text-xs ink-danger" role="alert">{error}</p>}

            <Dialog
                open={posting}
                onOpenChange={next => { if (!next && !busy) setPosting(false); }}
                label="Post a private game"
                title={play.tableName}
                description={`${formatScore(play.score)}, played ${whenText(play.playedAt)}`}
                sheet
                size="md"
                footer={(
                    <>
                        <Button variant="secondary" onClick={() => setPosting(false)} disabled={busy}>Cancel</Button>
                        <Button onClick={() => void post()} disabled={!chosen || busy}>{busy ? 'Posting…' : 'Post score'}</Button>
                    </>
                )}
            >
                {!options && !optionsFailed && <SkeletonRows count={2} label="Finding where this game can go" />}
                {optionsFailed && <LoadFailedNotice what="where this game can go" onRetry={() => void loadOptions()} testId="private-play-options-failed" className="py-4" />}
                {options && (
                    <fieldset disabled={busy}>
                        <legend className="text-sm text-muted">Where should it go?</legend>
                        <label className={row}>
                            <input type="checkbox" className="mt-1" checked={choice === 'global'} onChange={() => setChoice(c => (c === 'global' ? [] : 'global'))} />
                            <span>Global Scoreboard only</span>
                        </label>
                        {options.boards.map(b => (
                            <label key={b.gameId} className={row}>
                                <input
                                    type="checkbox" className="mt-1"
                                    checked={choice !== 'global' && choice.includes(b.gameId)}
                                    onChange={() => toggle(b.gameId)}
                                />
                                <span>{boardLabel(b)}</span>
                            </label>
                        ))}
                        {options.boards.length === 0 && (
                            <p className="text-xs text-muted">
                                No tournament can take this game now, so the Global Scoreboard is the only choice.
                            </p>
                        )}
                        {options.boards.length > 0 && (
                            <p className="text-xs text-muted">
                                A tournament score also goes to the Global Scoreboard, unless you turned sharing off.
                            </p>
                        )}
                        {options.locked.length > 0 && (
                            <p className="mt-2 text-xs text-muted" data-testid="private-play-locked">
                                Not offered: {options.locked.join(', ')}. Private games can't be posted to
                                Limited attempts or Sanctioned tournaments.
                            </p>
                        )}
                        <p className="mt-2 text-xs text-neon-amber">
                            Everyone will be able to see this score, and you can't change where it went.
                        </p>
                    </fieldset>
                )}
                {error && posting && <p className="mt-2 text-sm ink-danger" role="alert">{error}</p>}
            </Dialog>

            <ConfirmDialog
                open={deleting}
                onCancel={() => setDeleting(false)}
                onConfirm={() => void remove()}
                busy={busy}
                confirmLabel="Delete game"
                title="Delete this private game?"
                message={`${what}. It was never posted, and it can't be brought back.`}
            />
        </div>
    );
}
