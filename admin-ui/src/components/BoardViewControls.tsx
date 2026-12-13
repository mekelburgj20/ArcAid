import { CalendarDays, Users, type LucideIcon } from 'lucide-react';
import LoginButtons from './LoginButtons';
import { SLICE_CHOICES, WINDOW_CHOICES, type BoardSlice, type BoardView, type BoardWindow } from '../lib/boardView';

/**
 * Who (Everyone / Friends) and when (All time / This year / This month) for a
 * Global board (B32.1), on the Global Scoreboard and on a game's Global page.
 * Two groups of the page's own chips: `look="kit"` is the Global Scoreboard's
 * category chip (`gs-chip`), `look="page"` the game page's board pill.
 *
 * `signIn` is given when a signed-out viewer picked Friends: the board under it
 * stays everyone's (so Everyone stays lit) and the way in is offered right here.
 */
function Chips<T extends string>({ label, icon: Icon, choices, value, onChoose, look }: {
  label: string;
  icon: LucideIcon;
  choices: ReadonlyArray<[T, string]>;
  value: T;
  onChoose: (value: T) => void;
  look: 'kit' | 'page';
}) {
  return (
    <div role="group" aria-label={label} className={`flex flex-wrap items-center ${look === 'kit' ? 'gap-2' : 'gap-1.5'}`}>
      <Icon className="h-4 w-4 shrink-0 text-muted" aria-hidden="true" />
      {choices.map(([id, text]) => {
        const on = id === value;
        return look === 'kit' ? (
          <button
            key={id}
            type="button"
            onClick={() => onChoose(id)}
            aria-pressed={on}
            className="gs-chip part-focus inline-flex items-center"
          >
            {text}
          </button>
        ) : (
          <button
            key={id}
            type="button"
            onClick={() => onChoose(id)}
            aria-pressed={on}
            className="min-h-11 min-w-11 inline-flex items-center justify-center cursor-pointer"
          >
            <span className={`text-xs px-3 py-1 rounded-full border transition-colors ${
              on
                ? 'bg-neon-cyan/20 border-neon-cyan text-neon-cyan'
                : 'border-border text-muted hover:text-primary hover:border-border/80'
            }`}>
              {text}
            </span>
          </button>
        );
      })}
    </div>
  );
}

export default function BoardViewControls({ view, onSlice, onWindow, look, signIn, className = '' }: {
  view: BoardView;
  onSlice: (slice: BoardSlice) => void;
  onWindow: (window: BoardWindow) => void;
  look: 'kit' | 'page';
  signIn?: { onDiscord: () => void; onGoogle: () => void } | null;
  /** Layout only. */
  className?: string;
}) {
  return (
    <div className={className}>
      <div className={`flex flex-wrap items-center gap-x-6 ${look === 'kit' ? 'gap-y-3' : 'gap-y-0'}`}>
        <Chips label="Whose scores" icon={Users} choices={SLICE_CHOICES} value={view.slice} onChoose={onSlice} look={look} />
        <Chips label="When" icon={CalendarDays} choices={WINDOW_CHOICES} value={view.window} onChoose={onWindow} look={look} />
        <p className="text-xs text-muted">Months and years run on UTC.</p>
      </div>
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
