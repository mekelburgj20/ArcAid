import { useEffect, useState } from 'react';
import Dialog from './parts/Dialog';
import { ListRows, ListRow } from './parts/ListRow';
import StatTiles from './parts/StatTiles';
import EmptyState from './parts/EmptyState';
import { SkeletonRows } from './parts/Skeleton';
import LoadFailedNotice from './LoadFailedNotice';
import StandingsAppealStatus from './StandingsAppealStatus';
import { cardDetailHref } from './GlobalGameCard';
import { useRetryingLoad } from '../hooks/useRetryingLoad';
import { withStandingsView, WINDOW_CHOICES, type StandingsView } from '../lib/boardView';
import { getCardCategoryLabel } from '../lib/scoreProvenance';
import { formatScore } from '../lib/format';
import { ordinal } from '../lib/runLineText';
import { pointsArithmetic, type StandingsBreakdown as Breakdown, type StandingsTable } from '../lib/standings';

const HEADING = 'mt-6 mb-1 text-sm font-semibold text-primary';

function TableRows({ label, tables, view }: { label: string; tables: StandingsTable[]; view: StandingsView }) {
  // A table's board has no Witness only view and opens on everyone's, so only the window goes along.
  const board = { window: view.window, slice: 'everyone' as const };
  return (
    <ListRows label={label}>
      {tables.map(t => (
        <ListRow
          key={`${t.global_game_id}:${t.category}`}
          name={t.name}
          href={cardDetailHref(t.global_game_id, t.category, board)}
          caption={`${getCardCategoryLabel(t.category)} · ${ordinal(t.rank)} of ${t.field}`}
          below={<p className="text-xs leading-relaxed text-muted">{pointsArithmetic(t)}</p>}
          value={t.points}
        />
      ))}
    </ListRows>
  );
}

/**
 * Where one player's Arcaid Points come from (B32.2): every table, the place,
 * the arithmetic, and which 20 make up the total. A player's own breakdown in
 * Witness only also lists their scores that were left out, with the reasons as
 * the checks gave them. The server sends that part to nobody else.
 */
export default function StandingsBreakdown({ playerId, name, view, playerToken, onClose }: {
  playerId: string;
  /** Shown until the answer is in. */
  name: string;
  view: StandingsView;
  playerToken: string | null;
  onClose: () => void;
}) {
  const [body, setBody] = useState<Breakdown | null>(null);
  const { load, phase } = useRetryingLoad(
    () => fetch(
      `/api/global/standings/players/${encodeURIComponent(playerId)}?${withStandingsView('', { ...view, slice: 'everyone' })}`,
      playerToken ? { headers: { Authorization: `Bearer ${playerToken}` } } : undefined,
    ),
    async res => { setBody(await res.json()); },
    playerId,
  );
  useEffect(() => { load(); }, [load, playerId]);

  const which = [
    view.scores === 'witness' ? 'Witness only' : 'All scores',
    WINDOW_CHOICES.find(([id]) => id === view.window)![1],
    ...(view.category === 'all' ? [] : [getCardCategoryLabel(view.category)]),
  ].join(' · ');
  const counted = body?.tables.filter(t => t.counts) ?? [];
  const rest = body?.tables.filter(t => !t.counts) ?? [];
  const leftOut = body?.not_verified ?? [];

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }} label={which} title={body?.player.name ?? name} size="md" sheet>
      {!body ? (
        phase === 'retrying'
          ? <LoadFailedNotice what="this player's points" onRetry={load} className="py-8" />
          : <SkeletonRows count={4} label="Loading this player's points" />
      ) : (
        <>
          {body.standing ? (
            <StatTiles
              tiles={[
                { label: 'Points', value: body.standing.points.toLocaleString() },
                // Among everyone, whatever list the row was opened from.
                { label: `of ${body.standing.players.toLocaleString()}`, value: ordinal(body.standing.place) },
                { label: body.standing.tables_counted === 1 ? 'Table counts' : 'Tables count', value: body.standing.tables_counted },
              ]}
            />
          ) : (
            <EmptyState title="No points here yet">
              {view.scores === 'witness'
                ? 'A score recorded by Arcaid Witness earns the first ones.'
                : 'A score on any table on the Global Scoreboard earns the first ones.'}
            </EmptyState>
          )}
          {counted.length > 0 && (
            <>
              <h3 className={HEADING}>
                {rest.length > 0 ? `The best ${body.best_tables} tables, which make up the total` : 'Every table counts towards the total'}
              </h3>
              <TableRows label="Tables that count" tables={counted} view={view} />
            </>
          )}
          {rest.length > 0 && (
            <>
              <h3 className={HEADING}>Other tables, not in the total</h3>
              <TableRows label="Tables that do not count" tables={rest} view={view} />
            </>
          )}
          {leftOut.length > 0 && (
            <>
              <h3 className={HEADING}>Your scores that were not verified</h3>
              <p className="mb-1 text-xs leading-relaxed text-muted">
                Only you see this list. These scores still count in All scores; here a lower score that passes counts instead, when there is one.
              </p>
              <ListRows label="Your scores that were not verified">
                {leftOut.map(s => (
                  <ListRow
                    key={`${s.global_game_id}:${s.category}`}
                    name={s.name}
                    caption={formatScore(s.score)}
                    below={(
                      <>
                        <ul className="list-disc space-y-1 pl-4 text-xs leading-relaxed text-muted">
                          {s.reasons.map(r => <li key={r}>{r}</li>)}
                        </ul>
                        <StandingsAppealStatus note={s} game={s.name} playerToken={playerToken} onChanged={load} />
                      </>
                    )}
                  />
                ))}
              </ListRows>
            </>
          )}
        </>
      )}
    </Dialog>
  );
}
