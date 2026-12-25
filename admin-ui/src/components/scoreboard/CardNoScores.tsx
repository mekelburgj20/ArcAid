import type { GameLeaderboard } from '../ScoreboardComponents';
import EmptyState from '../parts/EmptyState';
import Button from '../parts/Button';

/**
 * G22 — what a card with no scores says (it was a bare "No scores yet"): what
 * goes here and what to do about it. "Post a score" opens the same score sheet
 * as the card's + button; it shows only where the card has one (the public
 * board), never on the kiosk or an admin preview. A finished table with no
 * scores just says so.
 */
export default function CardNoScores({ lb, onSubmitScore, className = '' }: {
  lb: GameLeaderboard;
  onSubmitScore?: (lb: GameLeaderboard) => void;
  /** Layout only. */
  className?: string;
}) {
  if (lb.gameStatus === 'COMPLETED') {
    return (
      <EmptyState title="No scores were posted" className={className}>
        This table closed before anyone posted a score.
      </EmptyState>
    );
  }
  return (
    <EmptyState
      title="No scores yet"
      className={className}
      action={onSubmitScore ? <Button size="sm" onClick={() => onSubmitScore(lb)}>Post a score</Button> : undefined}
    >
      Play this table and post your score to take first place.
    </EmptyState>
  );
}
