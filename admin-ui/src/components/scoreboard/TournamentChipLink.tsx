import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { GameLeaderboard } from '../ScoreboardComponents';
import { tournamentChipLinkLabel } from './tournamentChip';

/**
 * v2.238.0 (B24) — the tournament chip as a link to the tournament's results.
 * `to` comes from `tournamentChipLink` (the tournament page, or the run itself
 * on a finished card). Without it (kiosk, previews, pinned boards) the chip
 * renders exactly as before.
 *
 * The wrapper adds no box of its own, so each card style keeps its chip's
 * look: it inherits the chip's colour, changes brightness on hover and draws a
 * focus ring. `onDark` is for a card that is dark under every theme (Showcase). The chip only shows the tag ("DG"), so the link carries the
 * tournament's name as its accessible name and tooltip. G22: `sb-hit` gives the
 * small chip a 44 px tap area on a touch screen without drawing anything. It
 * grows downwards (`below`, the default: the chip sits under the title) or
 * evenly (`center`: Arcade, whose chip sits above its title).
 */
export default function TournamentChipLink({ to, lb, onDark = false, hit = 'below', children }: {
  to?: string;
  onDark?: boolean;
  hit?: 'below' | 'center';
  lb: Pick<GameLeaderboard, 'tournamentName' | 'tournamentType' | 'gameStatus' | 'displayName' | 'gameName'>;
  children: ReactNode;
}) {
  if (!to) return <>{children}</>;
  const label = tournamentChipLinkLabel(lb);
  return (
    <Link
      to={to}
      aria-label={label}
      title={label}
      data-testid="tournament-chip-link"
      className={`sb-hit${hit === 'below' ? ' sb-hit--below' : ''} pointer-events-auto inline-flex text-inherit active:opacity-70 no-underline rounded-[4px] transition-[filter] ${onDark ? 'hover:brightness-125' : 'hover:brightness-(--sb-chip-hover)'} hover:underline underline-offset-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-neon-cyan`}
    >
      {children}
    </Link>
  );
}
