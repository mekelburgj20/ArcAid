import { useEffect, useLayoutEffect, useRef } from 'react';
import { Crown, Star } from 'lucide-react';
import type { GameAvailabilityEntry } from './types';
import {
  makerLine, ownersLine, ratingLine, shortAuthors, statusLine, tableCountLabel, typeLine, updatedLabel, versionLabel,
  type GameInfoView,
} from './gameInfo';

/**
 * A51.4: the game preview. On a desktop it is the hover card under the row's
 * picture and name (`variant="hover"`); on a phone it opens inside the game's
 * card when the picture is tapped (`variant="inline"`). Either way a press
 * anywhere on it opens the game pop-up, and its last line is the keyboard's
 * way in. It asks for the game's facts and tables the first time it shows.
 */

/** The site's sticky nav and a margin: a card opened upward must clear it. */
const NAV_ROOM = 80;

/** How many table lines the preview lists before "and N more". */
const PREVIEW_TABLES = 3;

export default function GamePreviewCard({
  game,
  info,
  variant,
  ensure,
  onOpen,
  onMouseEnter,
  onMouseLeave,
  onFocusInside,
  onBlurInside,
}: {
  game: GameAvailabilityEntry;
  info: GameInfoView;
  variant: 'hover' | 'inline';
  /** Ask the page for a game's facts and tables (cached per game id; stable). */
  ensure: (globalGameId: string | null | undefined) => void;
  /** Open the game pop-up. */
  onOpen: () => void;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
  onFocusInside?: () => void;
  onBlurInside?: () => void;
}) {
  const gid = game.global_game_id ?? null;
  useEffect(() => { ensure(gid); }, [ensure, gid]);

  // A card that would run off the bottom of the window opens above the name
  // instead, but only when it fits there whole (below the site's sticky nav);
  // otherwise it opens below and the page scrolls.
  const wrap = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (variant !== 'hover' || !wrap.current) return;
    const card = wrap.current.getBoundingClientRect();
    const cell = wrap.current.parentElement?.getBoundingClientRect();
    if (!cell || card.height === 0) return;
    const below = window.innerHeight - cell.bottom;
    const above = cell.top - NAV_ROOM;
    // Set on the element itself (no re-render); React never rewrites this attribute.
    if (below < card.height && above >= card.height) wrap.current.dataset.up = 'true';
    else delete wrap.current.dataset.up;
    // Measured again once the tables arrive (the card grows).
  }, [variant, info.tables, info.meta]);

  const hover = variant === 'hover';
  const name = game.disambiguation ? `${game.name} (${game.disambiguation})` : game.name;
  // The hover card's name already carries the A51.2 label; the line under it does not repeat it.
  const sub = [hover && game.disambiguation ? null : makerLine(game), typeLine(info.meta)].filter(Boolean).join(' · ');
  const status = statusLine(game);
  const rating = ratingLine(game);
  const tables = info.tables;

  const card = (
    <div
      className={`pk-pcard${hover ? ' pk-pcard--hover' : ''}`}
      role="group"
      aria-label={`Preview of ${name}`}
      data-testid={hover ? 'picks-hover-card' : 'picks-tap-preview'}
      onClick={onOpen}
    >
      {game.image_url && (
        <img className="pk-pcard__img" src={game.image_url} alt={sub ? `${name}, ${sub}` : name} />
      )}
      <div className="pk-pcard__body">
        <div>
          {hover && (
            <p className="pk-pcard__name">
              {game.name}{game.disambiguation && <span className="pk-pcard__label"> ({game.disambiguation})</span>}
            </p>
          )}
          {sub && <p className="pk-line">{sub}</p>}
        </div>
        <p className="pk-line">
          <span className={`font-medium ${status.cls}`}>{status.text}</span>
          {rating && (
            <>
              <span aria-hidden="true"> · </span>
              <Star size={11} fill="currentColor" className="inline-block align-[-1px] text-neon-amber" aria-hidden="true" />
              <span className="sr-only">Rated </span> {rating}
            </>
          )}
        </p>
        <p className="pk-line">{ownersLine(game.owner_count)}</p>
        <div className="pk-pcard__ath">
          {game.allTimeHigh != null ? (
            <>
              <Crown size={13} className="text-neon-amber flex-shrink-0 self-center" aria-hidden="true" />
              <span className="sr-only">All-time high </span>
              <span className="font-display font-bold text-neon-amber tabular-nums">{game.allTimeHigh.toLocaleString()}</span>
              {game.allTimeHighPlayer && <span className="pk-line">{game.allTimeHighPlayer}</span>}
            </>
          ) : (
            <span className="pk-line pk-line--faint">No scores in this room yet</span>
          )}
        </div>
        {tables === null && game.global_game_id ? (
          <p className="pk-line pk-line--faint pk-pcard__tables">Looking up its tables on VPS</p>
        ) : tables && tables.length > 0 ? (
          <div className="pk-pcard__tables" data-testid="picks-preview-tables">
            <p className="pk-pcard__kicker">{tableCountLabel(tables.length)}</p>
            {tables.slice(0, PREVIEW_TABLES).map(t => {
              const when = updatedLabel(t.updatedAt);
              return (
                <p key={t.vpsTableId} className="pk-line pk-line--strong">
                  {versionLabel(t)} <span className="text-muted">· {shortAuthors(t.authors)}</span>
                  {when && hover && <span className="text-faint"> · {when}</span>}
                </p>
              );
            })}
            {tables.length > PREVIEW_TABLES && (
              <p className="pk-line pk-line--faint">and {tables.length - PREVIEW_TABLES} more</p>
            )}
          </div>
        ) : null}
        <button
          type="button"
          className="pk-pcard__more"
          onFocus={onFocusInside}
          onBlur={onBlurInside}
          onClick={(e) => { e.stopPropagation(); onOpen(); }}
        >
          {hover ? 'Click' : 'Tap'} for more: {tables && tables.length > 0 ? 'every table, pictures and download links' : 'the game and its scores'} &rarr;
        </button>
      </div>
    </div>
  );

  if (!hover) return <div className="mt-3">{card}</div>;
  return (
    <div
      ref={wrap}
      className="pk-pop"
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      {card}
    </div>
  );
}
