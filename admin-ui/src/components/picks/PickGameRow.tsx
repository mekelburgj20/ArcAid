import { Crosshair } from 'lucide-react';
import PlatformChips from '../PlatformChips';
import RatingBadge from '../RatingBadge';
import PickGameName from './PickGameName';
import type { GameAvailabilityEntry } from './types';

/**
 * One game in the Picks list (A51.3, Redesign B). `PickGameRow` is the desktop
 * row (picture | name block | three facts | status + Pick); `PickGameCard` is
 * the phone card with a full-width Pick. `picks.css` shows one or the other at
 * 760 px. The picture and the name both open the game's quick view today; they
 * are the seam for the hover preview and game pop-up (A51.4).
 */

interface RowProps {
  game: GameAvailabilityEntry;
  slug: string;
  owned: boolean;
  /** Signed in, the game is available and the tournament is not picked by poll. */
  canPick: boolean;
  /** It is the viewer's turn here: Pick starts the game. */
  turn: boolean;
  /** The row's game, so a pick names its catalogue game (A51.2), not only its name. */
  onPick: (game: GameAvailabilityEntry) => void;
  onOpen: (game: GameAvailabilityEntry) => void;
}

/** The name a screen reader hears: with its A51.2 label when another game shares the name. */
function fullName(g: GameAvailabilityEntry): string {
  return g.disambiguation ? `${g.name} (${g.disambiguation})` : g.name;
}

function subLine(g: GameAvailabilityEntry): string | null {
  const parts = [g.manufacturer, g.year != null ? String(g.year) : null].filter(Boolean);
  return parts.length ? parts.join(' · ') : null;
}

function statusOf(g: GameAvailabilityEntry): { text: string; cls: string } {
  if (g.available) return { text: 'Available', cls: 'text-neon-green' };
  const d = g.daysUntilAvailable;
  return { text: `Cooldown, ${d} day${d === 1 ? '' : 's'} left`, cls: 'text-neon-amber' };
}

function lastPlayed(g: GameAvailabilityEntry): string {
  return g.lastPlayedDate ? new Date(g.lastPlayedDate).toLocaleDateString() : 'Never';
}

function lastWinner(g: GameAvailabilityEntry): string {
  if (g.winnerName) return g.winnerName;
  return g.lastPlayedDate && g.lastStatus === 'ACTIVE' ? 'In progress' : '--';
}

function Thumb({ game, onOpen }: { game: GameAvailabilityEntry; onOpen: (g: GameAvailabilityEntry) => void }) {
  const sub = subLine(game);
  return (
    <button
      type="button"
      className="pk-thumb-btn"
      onClick={() => onOpen(game)}
      aria-label={`More about ${fullName(game)}${!game.disambiguation && sub ? ` (${sub})` : ''}`}
    >
      {game.image_url ? (
        <img className="pk-thumb" src={game.image_url} alt="" loading="lazy" />
      ) : (
        <span className="pk-thumb pk-thumb--none" aria-hidden="true" />
      )}
    </button>
  );
}

/** Engine chips, rating, and who owns it: the line under the name. */
function NameChips({ game, slug, owned }: { game: GameAvailabilityEntry; slug: string; owned: boolean }) {
  const owners = game.owner_count ?? 0;
  return (
    <div className="flex gap-1 flex-wrap items-center">
      <PlatformChips platforms={game.platforms ?? []} roomTags={game.room_tags} dense uniformStyle emptyFallback={null} />
      <RatingBadge avg={game.avg_rating} count={game.rating_count} to={`/${slug}/games/${encodeURIComponent(game.name)}#ratings`} />
      {owners > 0 && (
        <span
          className="text-xs text-muted tabular-nums whitespace-nowrap"
          title={`${owners} registered player${owners === 1 ? '' : 's'} own${owners === 1 ? 's' : ''} this table`}
        >
          <span aria-hidden="true">· </span><span>{owners} own</span>
        </span>
      )}
      {owned && (
        <span className="text-xs text-neon-green font-semibold whitespace-nowrap">
          <span aria-hidden="true">· </span><span>Owned</span>
        </span>
      )}
    </div>
  );
}

function PickButton({ game, turn, onPick, wide = false }: { game: GameAvailabilityEntry; turn: boolean; onPick: (g: GameAvailabilityEntry) => void; wide?: boolean }) {
  const label = turn ? (wide ? 'Pick and start this game' : 'Pick and start') : (wide ? 'Pick this game' : 'Pick');
  return (
    <button
      type="button"
      onClick={() => onPick(game)}
      className={`pk-pick${turn ? ' pk-pick--turn' : ''}${wide ? ' pk-pick--wide' : ''}`}
      aria-label={`${turn ? 'Pick and start' : 'Pick'} ${fullName(game)}`}
      data-testid="picks-pick-button"
    >
      {!wide && <Crosshair size={14} aria-hidden="true" />}
      {label}
    </button>
  );
}

export function PickGameRow({ game, slug, owned, canPick, turn, onPick, onOpen }: RowProps) {
  const sub = subLine(game);
  const status = statusOf(game);
  return (
    <div className="pk-item">
      <div className="pk-row">
        <Thumb game={game} onOpen={onOpen} />
        <div className="flex flex-col gap-1 min-w-0">
          <PickGameName game={game} slug={slug} onOpen={onOpen} />
          {sub && <span className="text-xs text-muted break-words leading-tight">{sub}</span>}
          <NameChips game={game} slug={slug} owned={owned} />
        </div>
        <dl className="pk-facts">
          <div><dt>Last played </dt><dd>{lastPlayed(game)}</dd></div>
          <div>
            <dt>All-time high </dt>
            {game.allTimeHigh != null ? (
              <>
                <dd className="tabular-nums">{game.allTimeHigh.toLocaleString()}</dd>
                {game.allTimeHighPlayer && <> <dd className="pk-facts__muted">{game.allTimeHighPlayer}</dd></>}
              </>
            ) : <dd>--</dd>}
          </div>
          <div><dt>Last winner </dt><dd>{lastWinner(game)}</dd></div>
        </dl>
        <div className="pk-act">
          <span className={`text-xs font-medium ${status.cls}`}>{status.text}</span>
          {canPick && <PickButton game={game} turn={turn} onPick={onPick} />}
        </div>
      </div>
    </div>
  );
}

export function PickGameCard({ game, slug, owned, canPick, turn, onPick, onOpen }: RowProps) {
  const sub = subLine(game);
  const status = statusOf(game);
  return (
    <div className="pk-panel px-3.5 py-3">
      <div className="flex gap-3 items-start">
        <Thumb game={game} onOpen={onOpen} />
        <div className="flex flex-col gap-1 min-w-0 flex-1">
          <PickGameName game={game} slug={slug} onOpen={onOpen} />
          {sub && <span className="text-xs text-muted break-words leading-tight">{sub}</span>}
          <NameChips game={game} slug={slug} owned={owned} />
        </div>
        <span className={`text-xs font-medium text-right max-w-[84px] ${status.cls}`}>{status.text}</span>
      </div>
      <div className="grid grid-cols-3 gap-x-3 gap-y-1 mt-2.5 text-xs">
        <div><p className="text-faint">Last played</p><p className="text-muted">{lastPlayed(game)}</p></div>
        <div><p className="text-faint">All-time high</p><p className="text-primary tabular-nums break-words">{game.allTimeHigh != null ? game.allTimeHigh.toLocaleString() : '--'}</p></div>
        <div><p className="text-faint">Last winner</p><p className="text-primary break-words min-w-0">{lastWinner(game)}</p></div>
      </div>
      {canPick && (
        <div className="border-t border-border/50 mt-2.5 pt-2.5">
          <PickButton game={game} turn={turn} onPick={onPick} wide />
        </div>
      )}
    </div>
  );
}
