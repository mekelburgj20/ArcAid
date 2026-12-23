import { useEffect, useRef, useState } from 'react';
import { Dialog } from './parts/Dialog';
import Button from './parts/Button';
import { deleteConfirmText, fetchSamePlay, type DeleteScope, type SamePlay } from '../lib/scoreDelete';

/**
 * The "Delete score" confirm (B1, ADR 0054). For a score that counts in one
 * tournament it is the plain confirm. For one play that counts in several it
 * names the others and offers "Delete from this tournament only" or "Delete
 * from every tournament". Focus starts on Cancel, and a plain Delete never
 * takes more than the row clicked: deleting the whole play is its own button.
 *
 * It asks the server which other tournaments hold the play (`GET
 * .../same-play`) when it opens; until that answers, or if it fails, it is the
 * plain confirm (which deletes this row only).
 */
export default function DeleteScoreModal({ roomId, historyId, score, source, token, onDelete, onCancel }: {
    roomId: string;
    historyId: number;
    score: number;
    source?: string | null;
    token: string | null;
    onDelete: (scope: DeleteScope) => void;
    onCancel: () => void;
}) {
    const cancelRef = useRef<HTMLButtonElement>(null);
    const [play, setPlay] = useState<SamePlay | null>(null);

    useEffect(() => {
        let live = true;
        fetchSamePlay(roomId, historyId, token).then(p => { if (live) setPlay(p); });
        return () => { live = false; };
    }, [roomId, historyId, token]);

    const others = (play?.others ?? []).map(o => o.tournamentName ?? 'another tournament');
    const base = `Delete this score (${score.toLocaleString()})?`;
    const message = others.length === 0
        ? deleteConfirmText(base, { source })
        : deleteConfirmText(
            `This score (${score.toLocaleString()}) is one play that counts in ${play?.tournamentName ? `"${play.tournamentName}"` : 'this tournament'} and also in ${others.map(n => `"${n}"`).join(', ')}. Delete it from this tournament only, or from every tournament?`,
            { source },
        );

    return (
        <Dialog
            open
            onOpenChange={next => { if (!next) onCancel(); }}
            tone="red"
            label="Delete"
            title="Delete score"
            description={message}
            initialFocusRef={cancelRef}
            footer={others.length === 0 ? (
                <>
                    <Button ref={cancelRef} variant="secondary" onClick={onCancel}>Cancel</Button>
                    <Button variant="danger" onClick={() => onDelete('row')}>Delete</Button>
                </>
            ) : (
                <>
                    <Button ref={cancelRef} variant="secondary" onClick={onCancel}>Cancel</Button>
                    <Button variant="secondary" onClick={() => onDelete('row')}>Delete from this tournament only</Button>
                    <Button variant="danger" onClick={() => onDelete('play')}>Delete from every tournament</Button>
                </>
            )}
        />
    );
}
