import { Link } from 'react-router-dom';
import type { GameAvailabilityEntry } from './types';

/**
 * A game's name in the Picks list (desktop row and phone card): the ONE place
 * the list renders it. A real link to the game page (focusable, ctrl- and
 * middle-click still open the page in a new tab); a plain left click opens the
 * quick view instead, so the list's scroll and filters stay as they were.
 * The name wraps, never ellipsizes. The picture beside it and this name are
 * the hover targets of the game preview (A51.4). When another catalogue game
 * shares the name, its A51.2 label follows in brackets ("Space Shuttle
 * (Williams 1984)").
 */
export default function PickGameName({ game, slug, onOpen }: {
  game: GameAvailabilityEntry;
  slug: string;
  onOpen: (game: GameAvailabilityEntry) => void;
}) {
  return (
    <Link
      to={`/${slug}/games/${encodeURIComponent(game.name)}`}
      onClick={(e) => {
        if (e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
          e.preventDefault();
          onOpen(game);
        }
      }}
      className="self-start font-medium text-sm break-words leading-tight no-underline text-primary hover:text-neon-cyan transition-colors"
    >
      {game.name}{game.disambiguation && <span className="text-muted font-normal"> ({game.disambiguation})</span>}
    </Link>
  );
}
