import type { FocusEvent } from 'react';
import { Link } from 'react-router-dom';
import type { GameAvailabilityEntry } from './types';

/** The handlers that open and close the hover card, on the picture and the name (A51.4). */
export interface PreviewTrigger {
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  onFocus: (e: FocusEvent<HTMLElement>) => void;
  onBlur: () => void;
}

/**
 * A game's name in the Picks list (desktop row and phone card): the ONE place
 * the list renders it. A real link to the game page (focusable, ctrl- and
 * middle-click still open the page in a new tab); a plain left click opens the
 * game pop-up instead, so the list's scroll and filters stay as they were.
 * The name wraps, never ellipsizes. The picture beside it and this name are
 * the hover targets of the game preview (A51.4): the link is only as wide as
 * its text, so the rest of the row opens nothing. When another catalogue game
 * shares the name, its A51.2 label follows in brackets ("Space Shuttle
 * (Williams 1984)").
 */
export default function PickGameName({ game, slug, onOpen, trigger }: {
  game: GameAvailabilityEntry;
  slug: string;
  onOpen: (game: GameAvailabilityEntry) => void;
  /** The desktop row's hover card handlers; none on a phone card. */
  trigger?: PreviewTrigger;
}) {
  return (
    <Link
      {...trigger}
      to={`/${slug}/games/${encodeURIComponent(game.name)}`}
      onClick={(e) => {
        if (e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
          e.preventDefault();
          onOpen(game);
        }
      }}
      className="pk-name-trig self-start font-medium text-sm break-words leading-tight no-underline text-primary hover:text-neon-cyan transition-colors"
    >
      {game.name}{game.disambiguation && <span className="text-muted font-normal"> ({game.disambiguation})</span>}
    </Link>
  );
}
