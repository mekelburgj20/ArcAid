import { useState } from 'react';
import Button from './parts/Button';
import StandingsAppealDialog from './StandingsAppealDialog';
import { appealDateText, type StandingsNote } from '../lib/standings';

/**
 * B32.3 - where the appeal of one of the viewer's own scores stands, and the
 * button that makes one while it still can be made. Used on the play ("Where
 * your plays went") and in the player's own points breakdown.
 */
export default function StandingsAppealStatus({ note, game, playerToken, onChanged }: {
    note: StandingsNote;
    /** The table, for the button's name: a list has one button per score. */
    game: string;
    playerToken: string | null;
    onChanged: (note: StandingsNote) => void;
}) {
    const [open, setOpen] = useState(false);
    const { appeal } = note;
    if (appeal) {
        const text = appeal.status === 'pending'
            ? `You appealed this on ${appealDateText(appeal.sent_at)}. The Arcaid team will look at it.`
            : appeal.status === 'upheld'
                ? 'Your appeal was upheld, so this score counts in Witness only.'
                : 'Your appeal was denied.';
        return (
            <p className="mt-1 text-xs leading-relaxed text-primary" data-testid="appeal-status">
                {text}{appeal.status !== 'pending' && appeal.reason && ` The reason: ${appeal.reason}`}
            </p>
        );
    }
    if (!note.appeal_until) return null;
    return (
        <>
            <Button variant="secondary" size="xs" className="mt-2 min-h-8" aria-label={`Appeal ${game}`} onClick={() => setOpen(true)}>
                Appeal
            </Button>
            <span className="ml-2 text-xs text-faint">until {appealDateText(note.appeal_until)}</span>
            {open && (
                <StandingsAppealDialog
                    scoreId={note.score_id}
                    playerToken={playerToken}
                    onClose={() => setOpen(false)}
                    onSent={next => { setOpen(false); onChanged(next); }}
                />
            )}
        </>
    );
}
