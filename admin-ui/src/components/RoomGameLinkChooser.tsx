import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronRight } from 'lucide-react';
import { api } from '../lib/api';
import { toCatalogueUrl } from '../lib/catalogueImage';
import type { HealthItem, HealthRow, RoomGameLinkResult } from '../lib/catalogueHealth';
import { catalogueTypeLabel } from '../lib/catalogueType';
import { getLegacyPlatformLabel } from '../lib/scoreProvenance';
import GameArt from './GameArt';
import Button from './parts/Button';
import { ListRow, ListRows } from './parts/ListRow';

/**
 * C23.4.3 (ADR 0053 decision 5) - "Which game is this?": say which catalogue
 * game each room game of a shared name is. Under them, the ones that already
 * are linked, so a wrong link (a choice made here, or one a pick or a rule
 * made) can be changed. On Catalogue health for every room, and for one room's
 * admins through `GamesToIdentify` (C23.4.8), which passes its own `endpoint`.
 */

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** "Domino (Gottlieb 1968)": the words a pick list tells two games of one name apart with. */
const fullName = (r: HealthRow) => (r.told_apart_by ? `${r.name} (${r.told_apart_by})` : r.name);

const keyOf = (item: HealthItem) => `${item.label}|${item.game?.linkedTo ?? ''}`;

function runs(item: HealthItem): string {
  const g = item.game!;
  return [g.live > 0 ? `${g.live} live or queued` : null, g.finished > 0 ? `${g.finished} finished` : null].filter(Boolean).join(', ');
}

/** What happened, in the words of the person who chose. */
function outcome(item: HealthItem, row: HealthRow, r: RoomGameLinkResult): string {
  const moved = [
    r.ratings > 0 ? plural(r.ratings, 'room rating') : null,
    r.globalScores > 0 ? plural(r.globalScores, 'Global Scoreboard score') : null,
  ].filter(Boolean).join(' and ');
  return `${item.label} is now ${fullName(row)}: ${plural(r.games, 'game')} linked${moved ? `, ${moved} moved to it` : ''}.`;
}

export default function RoomGameLinkChooser({ tied, linked, onChanged, endpoint = '/admin/catalogue/room-game-link' }: {
  tied: HealthItem[];
  linked: HealthItem[];
  /** Read the report again. */
  onChanged: () => Promise<void>;
  /** Where a choice is sent. */
  endpoint?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [showLinked, setShowLinked] = useState(false);
  const [changing, setChanging] = useState<string | null>(null);
  const doneRef = useRef<HTMLParagraphElement>(null);

  // The row that was pressed is gone from the list: keep a keyboard user here.
  useEffect(() => { if (done) doneRef.current?.focus(); }, [done]);

  const choose = async (item: HealthItem, row: HealthRow) => {
    const { roomId, tournamentId, name, linkedTo } = item.game!;
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const r = await api.post<RoomGameLinkResult>(endpoint, {
        roomId, tournamentId, name, from: linkedTo, globalGameId: row.id,
      });
      setChanging(null);
      await onChanged();
      setDone(outcome(item, row, r));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not link the game');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      {tied.length > 0 && (
        <p className="text-sm text-muted">
          Say which game each one is. That links every unlinked game of this name in the room, finished ones too, and
          moves the ratings players gave it there. Scores played from then on reach the Global Scoreboard; scores
          already played are not sent there. A wrong choice can be changed under Already linked.
        </p>
      )}
      {done && <p ref={doneRef} tabIndex={-1} role="status" className="text-sm text-primary flex items-start gap-1.5 focus:outline-none"><Check size={15} className="mt-0.5 shrink-0 text-neon-cyan" aria-hidden="true" />{done}</p>}
      {error && <p role="alert" className="text-sm ink-danger">{error}</p>}

      {tied.map(item => (
        <section key={keyOf(item)} aria-label={item.label} className="space-y-1">
          <h4 className="text-sm font-medium break-words">{item.label}</h4>
          <p className="text-xs text-muted">{runs(item)}</p>
          <Choices item={item} busy={busy} onChoose={row => choose(item, row)} />
        </section>
      ))}

      {linked.length > 0 && (
        <div>
          <button
            type="button"
            onClick={() => setShowLinked(v => !v)}
            aria-expanded={showLinked}
            className="part-focus rounded text-sm text-neon-cyan hover:underline inline-flex items-start gap-1.5 text-left py-1"
          >
            {showLinked ? <ChevronDown size={16} className="mt-0.5 shrink-0" aria-hidden="true" /> : <ChevronRight size={16} className="mt-0.5 shrink-0" aria-hidden="true" />}
            Already linked ({linked.length}): change a wrong one
          </button>
          {showLinked && (
            <ul className="mt-2 space-y-3">
              {linked.map(item => {
                const key = keyOf(item);
                const now = item.rows.find(r => r.id === item.game!.linkedTo)!;
                const open = changing === key;
                return (
                  <li key={key} className="space-y-1">
                    <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1.5">
                      <div className="min-w-0">
                        <div className="text-sm font-medium break-words">{item.label}</div>
                        <div className="text-xs text-muted break-words">Linked to {fullName(now)} · {runs(item)}</div>
                      </div>
                      <Button
                        variant="secondary" size="sm" disabled={busy} aria-expanded={open}
                        aria-label={`${open ? 'Keep' : 'Change'} ${item.label}, linked to ${fullName(now)}`}
                        onClick={() => setChanging(open ? null : key)}
                      >
                        {open ? 'Keep it' : 'Change'}
                      </Button>
                    </div>
                    {open && (
                      <>
                        <p className="text-xs text-muted">
                          The room's scores of it on the Global Scoreboard, and the ratings it brought, move too. A rating a
                          player gave or changed while it was linked stays where it is.
                        </p>
                        <Choices item={item} busy={busy} onChoose={row => choose(item, row)} />
                      </>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

function Choices({ item, busy, onChoose }: { item: HealthItem; busy: boolean; onChoose: (row: HealthRow) => void }) {
  return (
    <ListRows label={`Games ${item.label} may be`}>
      {item.rows.map(r => {
        const facts = [...new Set([catalogueTypeLabel(r.type), ...(r.platforms ?? []).map(p => getLegacyPlatformLabel(p))])];
        return (
          <ListRow
            key={r.id}
            testId={`choice-${r.id}`}
            tile={<GameArt src={r.image_url ? toCatalogueUrl(r.image_url) : null} name={r.name} size={40} />}
            name={fullName(r)}
            caption={facts.join(' · ')}
            below={<a href={`/games/${r.id}`} target="_blank" rel="noreferrer" className="text-xs text-neon-cyan hover:underline">See its page</a>}
            trailing={r.id === item.game!.linkedTo
              ? <span className="text-xs text-muted">Linked now</span>
              : (
                <Button size="sm" disabled={busy} onClick={() => onChoose(r)} aria-label={`${item.label} is ${fullName(r)}`}>
                  It is this one
                </Button>
              )}
          />
        );
      })}
    </ListRows>
  );
}
