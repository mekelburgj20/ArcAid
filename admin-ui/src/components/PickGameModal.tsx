import { useState } from 'react';
import { Zap, Clock } from 'lucide-react';
import { Dialog } from './parts/Dialog';
import Button from './parts/Button';

/**
 * The Pick window (A51.3). It picks for ONE tournament, the one the Picks page
 * has selected: there is no tournament select here any more, because the
 * page's tournament rail is the one switch (picking for another tournament
 * from here once queued a game against the wrong list's cooldowns).
 */
interface PickGameModalProps {
  gameName: string;
  /** A51.4: the VPS table the pick names ("table v1.1 by Viktor Lopez"), when it names one. */
  tableLine?: string | null;
  tournament: { id: string; name: string };
  /** The viewer won a pick here: the game starts at once if a slot is open. */
  hasPendingPick: boolean;
  onConfirm: (tournamentId: string) => Promise<void>;
  onClose: () => void;
}

export default function PickGameModal({
  gameName,
  tableLine,
  tournament,
  hasPendingPick,
  onConfirm,
  onClose,
}: PickGameModalProps) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const handleConfirm = async () => {
    setSubmitting(true);
    setError('');
    try {
      await onConfirm(tournament.id);
    } catch (err: unknown) {
      setError(err instanceof Error && err.message ? err.message : 'Failed to pick game');
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={o => { if (!o) onClose(); }}
      tone="cyan"
      label={`Picking for ${tournament.name}`}
      title="Pick a game"
      sheet
      footer={(
        <>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button onClick={handleConfirm} disabled={submitting}>
            {submitting ? 'Picking...' : hasPendingPick ? 'Pick and start' : 'Queue game'}
          </Button>
        </>
      )}
    >
      <div className="space-y-4">
        <div>
          <p className="text-xs text-faint uppercase tracking-wider mb-1">Game</p>
          <p className="font-display text-primary font-medium break-words">{gameName}</p>
          {tableLine && <p className="text-xs text-muted mt-1 break-words">The {tableLine}</p>}
        </div>

        {hasPendingPick ? (
          <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-neon-cyan/10 border border-neon-cyan/30">
            <Zap size={16} className="text-neon-cyan flex-shrink-0" aria-hidden="true" />
            <p className="text-xs text-neon-cyan">
              Your turn in <span className="font-medium">{tournament.name}</span>: this game starts right away if a slot is open.
            </p>
          </div>
        ) : (
          <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-neon-cyan/10 border border-neon-cyan/30">
            <Clock size={16} className="text-neon-cyan flex-shrink-0" aria-hidden="true" />
            <p className="text-xs text-neon-cyan">
              Goes to the top of your queue for <span className="font-medium">{tournament.name}</span>.
            </p>
          </div>
        )}

        {error && (
          <div className="px-3 py-2 rounded-lg bg-neon-coral/10 border border-neon-coral/30">
            <p className="text-xs ink-danger">{error}</p>
          </div>
        )}
      </div>
    </Dialog>
  );
}
