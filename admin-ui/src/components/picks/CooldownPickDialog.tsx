import { useState } from 'react';
import { Hourglass } from 'lucide-react';
import { Dialog } from '../parts/Dialog';
import Button from '../parts/Button';

/**
 * A6: the Pick window for a game in cooldown. It cannot start now, so the
 * choice is to queue it and let it wait, or (where the host takes requests)
 * to also ask the room's admins to allow it once. Opened for a game the list
 * shows in cooldown, and when the server says so about one the list had as
 * available.
 */
export default function CooldownPickDialog({ gameName, tableLine, daysLeft, tournamentName, turn, ask, onConfirm, onClose }: {
  gameName: string;
  tableLine?: string | null;
  daysLeft: number;
  tournamentName: string;
  /** The viewer holds an open pick here: it stays open. */
  turn: boolean;
  /** 'yes' = offer it, 'full' = two requests already wait here, 'no' = the host does not take requests. */
  ask: 'yes' | 'full' | 'no';
  onConfirm: (choice: 'wait' | 'ask') => Promise<void>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const confirm = async (choice: 'wait' | 'ask') => {
    setBusy(true);
    setError('');
    try {
      await onConfirm(choice);
    } catch (err: unknown) {
      setError(err instanceof Error && err.message ? err.message : 'Failed to queue that game');
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={o => { if (!o) onClose(); }}
      tone="cyan"
      label={`In cooldown · ${tournamentName}`}
      title={gameName}
      sheet
      footer={(
        <>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          {ask === 'yes' && (
            <Button variant="secondary" onClick={() => confirm('ask')} disabled={busy}>Queue and ask for an exception</Button>
          )}
          <Button onClick={() => confirm('wait')} disabled={busy}>Queue and wait</Button>
        </>
      )}
    >
      <div className="space-y-3 text-sm">
        {tableLine && <p className="text-xs text-muted break-words">The {tableLine}</p>}
        <div className="flex items-start gap-2 px-3 py-2 rounded-lg bg-neon-amber/10 border border-neon-amber/30">
          <Hourglass size={16} className="text-neon-amber flex-shrink-0 mt-0.5" aria-hidden="true" />
          <p className="text-neon-amber">
            Played here recently. It can play again in {daysLeft} day{daysLeft === 1 ? '' : 's'}.
          </p>
        </div>
        <p className="text-muted">
          <strong className="text-primary">Queue and wait:</strong> it waits at the front of your queue and plays at your
          first turn after the cooldown. Your other picks play as usual until then.
        </p>
        {ask === 'yes' && (
          <p className="text-muted">
            <strong className="text-primary">Queue and ask for an exception:</strong> the same, and the room&rsquo;s admins
            are asked to allow it once. If they do, it plays at your next turn.
          </p>
        )}
        {ask === 'full' && (
          <p className="text-muted">You already have 2 requests for an exception waiting in {tournamentName}, so this one can only wait.</p>
        )}
        {turn && (
          <p className="text-neon-green">Your turn in {tournamentName} stays open: pick another game to start one now.</p>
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
