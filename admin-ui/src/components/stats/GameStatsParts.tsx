import type { ReactNode } from 'react';
import { Clock, Medal, Plus, Target, TrendingUp } from 'lucide-react';
import Sparkline from '../Sparkline';
import { getEngineDisplay } from '../../lib/scoreProvenance';
import { formatScore, parseServerDate, scoreTitle } from '../../lib/format';

/**
 * The parts of a room game page's Stats tab (B40): You, the score ladder and
 * Top Players. This room, My rooms and Global draw the same three; only the
 * numbers and the words that say what was counted differ.
 */

/** One engine's rungs on the ladder (each a real player's best). */
export interface ScoreLadderRung {
  engine: string;
  players: number;
  median: number;
  top25: number;
  top10: number;
  record: number;
}

/** The signed-in player's own numbers on this game. */
export interface ViewerGameStats {
  rank: number;
  players: number;
  best: number;
  plays: number;
  lastPlayed: string;
  trend: Array<{ score: number; at: string }>;
}

export function YouPanel({ signedIn, mine, onLogin, onSubmit, loginText, noneText }: {
  signedIn: boolean;
  /** Undefined = not read yet, null = no score here. */
  mine: ViewerGameStats | null | undefined;
  onLogin: () => void;
  onSubmit: () => void;
  loginText: string;
  noneText: string;
}) {
  return (
    <section className="bg-surface border border-border rounded-lg p-5" aria-labelledby="you-panel" data-testid="you-panel">
      <h3 id="you-panel" className="font-display font-bold text-sm text-primary mb-3">You</h3>
      {!signedIn ? (
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-muted text-sm">{loginText}</p>
          <button
            type="button"
            onClick={onLogin}
            className="min-h-11 px-4 bg-neon-cyan/15 border border-neon-cyan/40 text-neon-cyan rounded-lg text-sm font-medium hover:bg-neon-cyan/25 transition-colors cursor-pointer"
          >
            Log in
          </button>
        </div>
      ) : mine === undefined ? (
        <div className="h-16 rounded bg-raised/50 animate-pulse" role="status" aria-label="Loading your stats" />
      ) : mine === null ? (
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-muted text-sm">{noneText}</p>
          <button
            type="button"
            onClick={onSubmit}
            className="flex items-center gap-1.5 min-h-11 px-4 bg-neon-green/15 border border-neon-green/40 text-neon-green rounded-lg text-sm font-medium hover:bg-neon-green/25 transition-colors cursor-pointer"
          >
            <Plus size={16} />
            Submit Score
          </button>
        </div>
      ) : (
        <div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <MiniStat icon={<Medal size={14} />} label="Rank" value={`#${mine.rank} of ${mine.players}`} />
            <MiniStat icon={<TrendingUp size={14} />} label="Best" value={mine.best.toLocaleString()} />
            <MiniStat icon={<Target size={14} />} label="Plays" value={mine.plays.toString()} />
            <MiniStat icon={<Clock size={14} />} label="Last played" value={parseServerDate(mine.lastPlayed)?.toLocaleDateString() ?? '--'} />
          </div>
          {mine.trend.length >= 2 && (
            <div className="pt-3 mt-3 border-t border-border/30">
              <span className="text-faint text-xs uppercase tracking-wider block mb-2">
                Your last {mine.trend.length} scores, oldest first
              </span>
              <div className="bg-raised/50 rounded-lg p-3">
                <Sparkline data={mine.trend.map(t => t.score)} width={400} height={80} />
              </div>
              <div className="flex justify-between text-xs text-faint mt-1 px-1">
                <span>{parseServerDate(mine.trend[0].at)?.toLocaleDateString() ?? ''}</span>
                <span>{parseServerDate(mine.trend[mine.trend.length - 1].at)?.toLocaleDateString() ?? ''}</span>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/** Per engine (scores only compare on one engine): each rung is a real player's best. */
export function ScoreLadder({ ladder, from }: {
  ladder: ScoreLadderRung[];
  /** Whose bests: "from each player's best in this room". */
  from: string;
}) {
  if (ladder.length === 0) return null;
  return (
    <section className="bg-surface border border-border rounded-lg overflow-hidden" aria-labelledby="score-ladder" data-testid="score-ladder">
      <div className="px-4 py-3 border-b border-border/50">
        <h3 id="score-ladder" className="font-display font-bold text-sm text-primary">Score ladder</h3>
        <p className="text-muted text-xs mt-0.5">The score you need to reach each rung, {from}.</p>
      </div>
      <div className="divide-y divide-border/20">
        {ladder.map(r => (
          <div key={r.engine} className="px-4 py-3">
            <div className="flex items-baseline justify-between gap-3 mb-2">
              <span className="text-sm font-medium text-primary">{getEngineDisplay(r.engine)}</span>
              <span className="text-xs text-faint whitespace-nowrap">{r.players} player{r.players === 1 ? '' : 's'}</span>
            </div>
            <dl className="grid grid-cols-2 sm:grid-cols-4 gap-x-4 gap-y-2">
              {([
                ['Median', r.median, 'text-primary'],
                ['Top 25%', r.top25, 'text-neon-cyan'],
                ['Top 10%', r.top10, 'text-neon-cyan'],
                ['Record', r.record, 'text-neon-amber'],
              ] as const).map(([label, value, color]) => (
                <div key={label} className="min-w-0">
                  <dt className="text-xs text-faint uppercase tracking-wider">{label}</dt>
                  <dd className={`font-display font-bold tabular-nums whitespace-nowrap ${color}`} title={scoreTitle(value)}>
                    {formatScore(value)}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        ))}
      </div>
    </section>
  );
}

export interface TopPlayerRow {
  key: string;
  rank: number;
  name: string;
  best: number;
  /** The signed-in viewer's own row. */
  mine: boolean;
  /** Also lit: the player the page is looking up. */
  lit?: boolean;
  /** The room this best was made in (My rooms). */
  room?: string;
  onPress?: () => void;
}

export function TopPlayers({ rows, note }: { rows: TopPlayerRow[]; note?: string }) {
  if (rows.length === 0) return null;
  return (
    <div className="bg-surface border border-border rounded-lg overflow-hidden" data-testid="top-players">
      <div className="px-4 py-3 border-b border-border/50">
        <h3 className="font-display font-bold text-sm text-primary">Top Players</h3>
        {note && <p className="text-muted text-xs mt-0.5">{note}</p>}
      </div>
      <div className="divide-y divide-border/20">
        {rows.map(p => {
          const line = (
            <>
              <div className="flex items-center gap-2.5 min-w-0">
                <span className={`font-display font-bold text-sm min-w-6 text-center flex-shrink-0 ${
                  p.rank === 1 ? 'text-neon-amber' :
                  p.rank === 2 ? 'text-neon-cyan' :
                  p.rank === 3 ? 'text-neon-green' :
                  'text-faint'
                }`}>
                  {p.rank}
                </span>
                <span className="min-w-0">
                  <span className={`block text-sm truncate ${p.lit || p.mine ? 'text-neon-cyan font-medium' : 'text-primary'}`}>
                    {p.name}
                  </span>
                  {p.room && <span className="block text-xs text-faint break-words">{p.room}</span>}
                </span>
                {p.mine && <span className="text-xs text-neon-cyan flex-shrink-0">You</span>}
              </div>
              <span className={`font-display font-bold text-sm flex-shrink-0 ${
                p.rank === 1 ? 'text-neon-amber' : 'text-primary'
              }`}>
                {p.best.toLocaleString()}
              </span>
            </>
          );
          const look = 'w-full flex items-center justify-between px-4 py-2.5 text-left';
          return p.onPress ? (
            <button key={p.key} onClick={p.onPress} className={`${look} hover:bg-raised/50 transition-colors cursor-pointer`}>
              {line}
            </button>
          ) : (
            <div key={p.key} className={`${look} gap-3`}>{line}</div>
          );
        })}
      </div>
    </div>
  );
}

export function MiniStat({ icon, label, value }: { icon: ReactNode; label: string; value: string }) {
  // Length-aware ramp: a Personal Best can be 12+ digits and these sit in a
  // 4-column grid on phones.
  const fontSize = value.length > 13 ? 'text-[11px]' : value.length > 10 ? 'text-xs' : value.length > 7 ? 'text-sm' : 'text-lg';
  return (
    <div className="bg-raised border border-border/50 rounded-lg p-3 text-center">
      <div className="flex items-center justify-center gap-1 text-faint mb-1">
        {icon}
        <span className="text-[10px] uppercase tracking-wider">{label}</span>
      </div>
      <p className={`font-display font-bold ${fontSize} text-primary whitespace-nowrap tabular-nums`}>{value}</p>
    </div>
  );
}
