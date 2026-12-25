import { useState } from 'react';
import { Crosshair } from 'lucide-react';
import PlatformChips from '../PlatformChips';
import RatingBadge from '../RatingBadge';
import PickGameName, { type PreviewTrigger } from './PickGameName';
import GamePreviewCard from './GamePreviewCard';
import type { GameInfoView } from './gameInfo';
import type { HoverPreview } from './useHoverPreview';
import type { GameAvailabilityEntry } from './types';

/**
 * One game in the Picks list (A51.3, Redesign B). `PickGameRow` is the desktop
 * row (picture | name block | three facts | status + Pick); `PickGameCard` is
 * the phone card with a full-width Pick. `picks.css` shows one or the other at
 * 760 px.
 *
 * A51.4: on the desktop row, hovering (or focusing) the picture or the name,
 * and nothing else in the row, opens the hover card; a click on either opens
 * the game pop-up. On the phone card (no hover) a tap on the picture opens the
 * preview inside the card, and a tap on it or on the name opens the pop-up.
 */

interface RowProps {
  game: GameAvailabilityEntry;
  slug: string;
  owned: boolean;
  /** Signed in and the tournament is not picked by poll. A game in cooldown can be queued to wait (A6). */
  canPick: boolean;
  /** It is the viewer's turn here: Pick starts the game. */
  turn: boolean;
  /** The row's game, so a pick names its catalogue game (A51.2), not only its name. */
  onPick: (game: GameAvailabilityEntry) => void;
  /** This row's Pick was pressed and is waiting on the game's tables. */
  pending?: boolean;
  /** Opens the game pop-up. */
  onOpen: (game: GameAvailabilityEntry) => void;
  /** The game's facts and tables, as far as they are loaded (A51.4). */
  info: GameInfoView;
  /** Ask for a game's facts and tables (cached per game id). */
  ensure: (globalGameId: string | null | undefined) => void;
}

interface DeskRowProps extends RowProps {
  /** The list's one hover card. */
  hover: HoverPreview;
  /** This row's key in it. */
  hoverKey: string;
}

interface PhoneCardProps extends RowProps {
  /** The preview is open inside this card. */
  tapOpen: boolean;
  onTapPicture: (game: GameAvailabilityEntry) => void;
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

/**
 * The placeholder's letters (the same rule as `GameArt`'s initials tile):
 * "Attack from Mars" -> "AM", "Godzilla" -> "GO", "24" -> "24".
 */
function gameInitials(name: string): string {
  const words = name.replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean);
  const significant = words.filter(w => /^[\p{Lu}\p{N}]/u.test(w));
  const pick = significant.length >= 2 ? significant : words;
  if (pick.length >= 2) return (pick[0]![0]! + pick[1]![0]!).toUpperCase();
  return (pick[0] ?? '?').slice(0, 2).toUpperCase();
}

/** Whether the browser drew a keyboard focus ring (no `:focus-visible` support: assume so). */
function keyboardFocus(el: Element): boolean {
  try { return el.matches(':focus-visible'); } catch { return true; }
}

/**
 * The row's picture. On the desktop row it opens the pop-up (and, hovered or
 * focused, the hover card); on the phone card a tap opens the preview inside
 * the card (`expanded` says whether it is open).
 */
function Thumb({ game, onPress, trigger, expanded }: {
  game: GameAvailabilityEntry;
  onPress: (g: GameAvailabilityEntry) => void;
  trigger?: PreviewTrigger;
  expanded?: boolean;
}) {
  // Remembers WHICH picture failed, so a new one gets its own try.
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const sub = subLine(game);
  const named = `${fullName(game)}${!game.disambiguation && sub ? ` (${sub})` : ''}`;
  const src = game.image_url && game.image_url !== failedSrc ? game.image_url : null;
  return (
    <button
      {...trigger}
      type="button"
      className="pk-thumb-btn"
      onClick={() => onPress(game)}
      aria-label={expanded === undefined ? `More about ${named}` : `Preview ${named}`}
      aria-expanded={expanded}
    >
      {src ? (
        <img className="pk-thumb" src={src} alt="" loading="lazy" onError={() => setFailedSrc(src)} />
      ) : (
        // G22: no art (or it would not load): the game's initials on a lit tile.
        <span className="pk-thumb pk-thumb--none" aria-hidden="true" data-testid="picks-thumb-placeholder">
          {gameInitials(game.name)}
        </span>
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
      {/* A name two games share opens one room page: the badge of either goes to that game's own page. */}
      <RatingBadge
        avg={game.avg_rating}
        count={game.rating_count}
        to={game.disambiguation && game.global_game_id
          ? `/games/${game.global_game_id}#ratings`
          : `/${slug}/games/${encodeURIComponent(game.name)}#ratings`}
      />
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

function PickButton({ game, turn, onPick, wide = false, pending = false }: { game: GameAvailabilityEntry; turn: boolean; onPick: (g: GameAvailabilityEntry) => void; wide?: boolean; pending?: boolean }) {
  // A game in cooldown starts nothing, whose turn it is does not matter: it can only be queued to wait (A6).
  const waits = !game.available;
  const label = pending ? 'Opening...' : waits ? 'Queue and wait' : turn ? (wide ? 'Pick and start this game' : 'Pick and start') : (wide ? 'Pick this game' : 'Pick');
  return (
    <button
      type="button"
      // Still focusable while it waits (aria-disabled, not disabled), so focus stays put.
      onClick={() => { if (!pending) onPick(game); }}
      aria-disabled={pending || undefined}
      aria-busy={pending || undefined}
      className={`pk-pick${waits ? ' pk-pick--wait' : turn ? ' pk-pick--turn' : ''}${wide ? ' pk-pick--wide' : ''}`}
      aria-label={waits ? `Queue ${fullName(game)} and wait for its cooldown` : `${turn ? 'Pick and start' : 'Pick'} ${fullName(game)}`}
      data-testid="picks-pick-button"
    >
      {!wide && !waits && <Crosshair size={14} aria-hidden="true" />}
      {label}
    </button>
  );
}

export function PickGameRow({ game, slug, owned, canPick, turn, onPick, pending, onOpen, info, ensure, hover, hoverKey }: DeskRowProps) {
  const sub = subLine(game);
  const status = statusOf(game);
  const trigger: PreviewTrigger = {
    onMouseEnter: () => hover.enter(hoverKey),
    onMouseLeave: hover.leaveSoon,
    // Keyboard focus only (focus a mouse click gives opens nothing), and never
    // the focus a closing pop-up hands back (`suppressFocusOpen`).
    onFocus: (e) => { if (keyboardFocus(e.currentTarget)) hover.enterNow(hoverKey); },
    onBlur: hover.leaveSoon,
  };
  return (
    <div className="pk-item">
      <div className="pk-row">
        <Thumb game={game} onPress={onOpen} trigger={trigger} />
        <div className="pk-namecell flex flex-col gap-1 min-w-0">
          <PickGameName game={game} slug={slug} onOpen={onOpen} trigger={trigger} />
          {/* Right after the name in the DOM, so Tab goes name -> card -> the rest of the row. */}
          {hover.openId === hoverKey && (
            <GamePreviewCard
              game={game}
              info={info}
              variant="hover"
              ensure={ensure}
              onOpen={() => onOpen(game)}
              onMouseEnter={hover.keep}
              onMouseLeave={hover.leaveSoon}
              onFocusInside={hover.keep}
              onBlurInside={hover.leaveSoon}
            />
          )}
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
          {canPick && <PickButton game={game} turn={turn} onPick={onPick} pending={pending} />}
        </div>
      </div>
    </div>
  );
}

export function PickGameCard({ game, slug, owned, canPick, turn, onPick, pending, onOpen, info, ensure, tapOpen, onTapPicture }: PhoneCardProps) {
  const sub = subLine(game);
  const status = statusOf(game);
  return (
    <div className="pk-panel px-3.5 py-3">
      <div className="flex gap-3 items-start">
        <Thumb game={game} onPress={onTapPicture} expanded={tapOpen} />
        <div className="flex flex-col gap-1 min-w-0 flex-1">
          <PickGameName game={game} slug={slug} onOpen={onOpen} />
          {sub && <span className="text-xs text-muted break-words leading-tight">{sub}</span>}
          <NameChips game={game} slug={slug} owned={owned} />
        </div>
        <span className={`text-xs font-medium text-right max-w-[84px] ${status.cls}`}>{status.text}</span>
      </div>
      {tapOpen && (
        <GamePreviewCard game={game} info={info} variant="inline" ensure={ensure} onOpen={() => onOpen(game)} />
      )}
      <div className="grid grid-cols-3 gap-x-3 gap-y-1 mt-2.5 text-xs">
        <div><p className="text-faint">Last played</p><p className="text-muted">{lastPlayed(game)}</p></div>
        <div><p className="text-faint">All-time high</p><p className="text-primary tabular-nums break-words">{game.allTimeHigh != null ? game.allTimeHigh.toLocaleString() : '--'}</p></div>
        <div><p className="text-faint">Last winner</p><p className="text-primary break-words min-w-0">{lastWinner(game)}</p></div>
      </div>
      {canPick && (
        <div className="border-t border-border/50 mt-2.5 pt-2.5">
          <PickButton game={game} turn={turn} onPick={onPick} pending={pending} wide />
        </div>
      )}
    </div>
  );
}
