import { useState } from 'react';
import { CalendarDays, ChevronDown, Users, type LucideIcon } from 'lucide-react';
import BoardChips, { type MoreChip } from './BoardChips';
import BoardGroupNote from './BoardGroupNote';
import LoginButtons from './LoginButtons';
import MoreBoardsDialog from './MoreBoardsDialog';
import { boardGroupLabel, boardGroupSlice } from '../lib/boardGroups';
import { SLICE_CHOICES, WINDOW_CHOICES, groupOf, type BoardSlice, type BoardView, type BoardWindow } from '../lib/boardView';

/**
 * Who (Everyone / Friends) and when (All time / This year / This month) for a
 * Global board (B32.1), on the Global Scoreboard and on a game's Global page.
 * Two groups of the page's own chips: `look="kit"` is the Global Scoreboard's
 * category chip (`BoardChips`), `look="page"` the game page's board pill.
 *
 * Who has a third chip, More (B32.5): the country, state and birth-decade boards,
 * in a dialog. While one is on the chip carries its name, and the line under the
 * chips says who is on it.
 *
 * `signIn` is given when a signed-out viewer picked Friends: the board under it
 * stays everyone's (so Everyone stays lit) and the way in is offered right here.
 */
function Chips<T extends string>({ label, icon: Icon, choices, value, onChoose, look, more }: {
  label: string;
  icon: LucideIcon;
  choices: ReadonlyArray<[T, string]>;
  value: T;
  onChoose: (value: T) => void;
  look: 'kit' | 'page';
  more?: MoreChip;
}) {
  if (look === 'kit') return <BoardChips label={label} icon={Icon} choices={choices} value={value} onChoose={onChoose} more={more} />;
  const pill = (on: boolean) => `text-xs px-3 py-1 rounded-full border transition-colors ${
    on
      ? 'bg-neon-cyan/20 border-neon-cyan text-neon-cyan'
      : 'border-border text-muted hover:text-primary hover:border-border/80'
  }`;
  return (
    <div role="group" aria-label={label} className="flex flex-wrap items-center gap-1.5">
      <Icon className="h-4 w-4 shrink-0 text-muted" aria-hidden="true" />
      {choices.map(([id, text]) => {
        const on = id === value;
        return (
          <button
            key={id}
            type="button"
            onClick={() => onChoose(id)}
            aria-pressed={on}
            className="min-h-11 min-w-11 inline-flex items-center justify-center cursor-pointer"
          >
            <span className={pill(on)}>{text}</span>
          </button>
        );
      })}
      {more && (
        <button
          type="button"
          onClick={more.onPress}
          aria-pressed={more.on}
          aria-haspopup="dialog"
          aria-label={more.label}
          className="min-h-11 min-w-11 inline-flex items-center justify-center cursor-pointer"
        >
          <span className={`${pill(more.on)} inline-flex items-center gap-1`}>
            {more.text}
            <ChevronDown size={12} aria-hidden="true" className="shrink-0" />
          </span>
        </button>
      )}
    </div>
  );
}

export default function BoardViewControls({ view, onSlice, onWindow, look, signIn, placeShown, className = '' }: {
  view: BoardView;
  onSlice: (slice: BoardSlice) => void;
  onWindow: (window: BoardWindow) => void;
  look: 'kit' | 'page';
  signIn?: { onDiscord: () => void; onGoogle: () => void } | null;
  /** The page says itself whether the viewer is on the board (the Standings' "Your place"). */
  placeShown?: boolean;
  /** Layout only. */
  className?: string;
}) {
  const [choosing, setChoosing] = useState(false);
  const group = groupOf(view);
  const more: MoreChip = {
    text: group ? boardGroupLabel(group) : 'More',
    label: group ? `${boardGroupLabel(group)}: choose another board` : 'More boards: country, state and birth decade',
    on: group !== null,
    onPress: () => setChoosing(true),
  };
  return (
    <div className={className}>
      <div className={`flex flex-wrap items-center gap-x-6 ${look === 'kit' ? 'gap-y-3' : 'gap-y-0'}`}>
        <Chips label="Whose scores" icon={Users} choices={SLICE_CHOICES} value={view.slice} onChoose={onSlice} look={look} more={more} />
        <Chips label="When" icon={CalendarDays} choices={WINDOW_CHOICES} value={view.window} onChoose={onWindow} look={look} />
        <p className="text-xs text-muted">Months and years run on UTC.</p>
      </div>
      {group && <BoardGroupNote group={group} placeShown={placeShown} />}
      <MoreBoardsDialog
        open={choosing}
        current={group && boardGroupSlice(group)}
        onChoose={onSlice}
        onClose={() => setChoosing(false)}
      />
      {signIn && (
        <div role="status" className="mt-3 flex flex-col items-start gap-2">
          <p className="text-sm text-primary">Log in to see a board of just you and the players you follow.</p>
          {/* Words as well as the marks, on a phone too: here the buttons are the answer, not a corner of the nav. */}
          <LoginButtons onDiscordLogin={signIn.onDiscord} onGoogleLogin={signIn.onGoogle} buttonClassName="min-h-11 px-3 [&>span]:inline" />
        </div>
      )}
    </div>
  );
}
