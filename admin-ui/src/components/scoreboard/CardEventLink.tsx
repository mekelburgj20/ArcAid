import type { CSSProperties, ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { GameLeaderboard } from '../ScoreboardComponents';

/**
 * B35 — puts "Live event" beside a card footer's "Full Leaderboard" link
 * (`children`). `to` comes from `eventPageLink`; without it (every other
 * card, the kiosk) the footer renders exactly as before. The card passes
 * `className` / `style`, so the link wears that style's look. The pair wraps
 * on a narrow card, never shortens.
 */
export default function CardEventLink({ to, lb, className, style, children }: {
  to?: string;
  lb: Pick<GameLeaderboard, 'tournamentName'>;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}) {
  if (!to) return <>{children}</>;
  const label = `Live event: ${lb.tournamentName}`;
  return (
    <span className="flex min-w-0 flex-wrap items-baseline gap-x-4 gap-y-1">
      {children}
      <Link to={to} aria-label={label} title={label} className={className} style={style} data-testid="card-event-link">
        Live event &rarr;
      </Link>
    </span>
  );
}
