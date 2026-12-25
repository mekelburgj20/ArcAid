import { Download } from 'lucide-react';
import type { GameLeaderboard } from '../ScoreboardComponents';

/**
 * A51.5: the VPS table this run's pick chose, on the room scoreboard card:
 * "Play: <authors> v<version>" and its download page. The server builds the
 * words (`PlayTableService`), so the card and the Discord "Now Active" post
 * say the same thing. A suggestion, never a rule (owner 2026-12-04).
 *
 * Renders only on an open card whose game names a table. Every card style
 * places it directly above its Start attempts strip; it wraps rather than
 * truncates, so the authors hold at phone width.
 */
export default function CardPlayTable({
  lb, className = '', style,
}: { lb: GameLeaderboard; className?: string; style?: React.CSSProperties }) {
  const t = lb.playTable;
  if (!t || lb.gameStatus !== 'ACTIVE') return null;
  return (
    <div
      className={`relative z-[2] flex flex-wrap items-baseline gap-x-2 gap-y-0.5 border-t border-border/30 px-3 py-1.5 text-xs ${className}`}
      style={style}
      data-testid="card-play-table"
    >
      <span className="sb-art-text min-w-0 text-muted">
        Play: <span className="font-semibold text-primary break-words">{t.label}</span>
      </span>
      {t.downloadUrl && (
        <a
          href={t.downloadUrl}
          target="_blank"
          rel="noopener noreferrer"
          onClick={e => e.stopPropagation()}
          className="sb-hit sb-art-text inline-flex items-center gap-1 text-neon-cyan hover:underline active:opacity-70"
          aria-label={`Download ${t.label}${t.downloadHost ? ` from ${t.downloadHost}` : ''}`}
        >
          <Download size={12} aria-hidden="true" className="shrink-0" />
          {t.downloadHost ?? 'Download'}
        </a>
      )}
    </div>
  );
}
