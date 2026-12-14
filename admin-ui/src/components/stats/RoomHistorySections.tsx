import { useEffect, useState, type ReactNode } from 'react';
import Panel from '../parts/Panel';
import StatTiles from '../parts/StatTiles';
import EmptyState from '../parts/EmptyState';
import Button from '../parts/Button';
import { ListRow, ListRows } from '../parts/ListRow';
import { SkeletonRows } from '../parts/Skeleton';
import GameArt from '../GameArt';
import RatingBadge from '../RatingBadge';
import LoadFailedNotice from '../LoadFailedNotice';
import { roomFetch } from '../../lib/roomFetch';
import { eventPagePath, tournamentResultsPath } from '../../lib/tournamentLinks';
import { useRetryingLoad } from '../../hooks/useRetryingLoad';

/** `GET /api/rooms/:roomId/stats/room` (server: `RoomStatsService`). */
interface RoomTable { key: string; name: string; disambiguation: string | null; image_url: string | null }
interface RoomStats {
  totals: { tables: number; runs: number; live: number; players: number; scores: number };
  most_selected: Array<RoomTable & {
    picks: number; poll_picks: number; pickers: Array<{ name: string; picks: number }>; more_pickers: number;
  }>;
  top_rated: Array<RoomTable & {
    room_rating: { avg: number; count: number };
    global_rating: { id: string; avg: number; count: number } | null;
  }>;
  tables: Array<RoomTable & { runs: number; live: boolean; last_run_at: string | null }>;
  tournaments: Array<{
    id: string; name: string; format: 'rotation' | 'event'; status: 'running' | 'paused' | 'finished';
    tables: number; runs: number; players: number; scores: number;
    first_run_at: string | null; last_run_at: string | null;
    season: { table_count: number; winners: string[] } | null;
  }>;
}

const TABLES_SHOWN = 10;
const STATUS = { running: 'Running now', paused: 'Paused', finished: 'Finished' } as const;

const many = (n: number, one: string) => `${n.toLocaleString()} ${one}${n === 1 ? '' : 's'}`;
const joined = (...parts: Array<string | null | false>) => parts.filter(Boolean).join(' · ');
function day(iso: string | null): string | null {
  return iso && new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

/** "Picked by Pete (3), Ann and 2 more · 1 by vote" */
function pickedBy(t: RoomStats['most_selected'][number]): string {
  const names = t.pickers.map(p => (p.picks > 1 ? `${p.name} (${p.picks})` : p.name));
  if (t.more_pickers > 0) names.push(`${t.more_pickers} more`);
  const last = names.pop();
  const who = names.length ? `${names.join(', ')} and ${last}` : last;
  return joined(!!who && `Picked by ${who}`, t.poll_picks > 0 && (who ? `${t.poll_picks} by vote` : 'Picked by vote'));
}

/** The Room tab below the records (B7): what the room has played, picked and liked. */
export default function RoomHistorySections({ roomId, slug }: { roomId: string; slug: string }) {
  const [data, setData] = useState<RoomStats | null>(null);
  const [allTables, setAllTables] = useState(false);
  const { load, phase } = useRetryingLoad(
    () => roomFetch(`/api/rooms/${roomId}/stats/room`),
    async res => {
      const body = await res.json();
      if (!body?.totals || !Array.isArray(body.tables)) throw new Error('Bad room stats body');
      setData(body);
    },
    roomId,
  );
  useEffect(() => { load(); }, [roomId, load]);

  if (phase === 'retrying') return <LoadFailedNotice what="the room's numbers" onRetry={load} testId="room-stats-load-failed" />;
  if (!data) {
    // A refusal: the records above already say so.
    return phase === 'ready' ? null : <Panel wide title="This room so far"><SkeletonRows count={4} label="Loading the room's numbers" /></Panel>;
  }
  if (data.totals.runs === 0) {
    return <EmptyState title="No tables played yet">What this room plays, picks and rates shows here once a table is on the board.</EmptyState>;
  }

  const gamePath = (t: RoomTable) => `/${slug}/games/${encodeURIComponent(t.name)}`;
  const row = (t: RoomTable, rest: { caption: string | null; value?: ReactNode; below?: ReactNode }) => (
    <ListRow
      key={t.key}
      tile={<GameArt src={t.image_url} name={t.name} size={40} />}
      name={t.name}
      caption={joined(t.disambiguation, rest.caption)}
      value={rest.value}
      below={rest.below}
      href={gamePath(t)}
    />
  );

  return (
    <div className="grid gap-5 lg:grid-cols-2" data-testid="room-history">
      <Panel wide title="This room so far" testId="room-totals">
        <StatTiles
          tiles={[
            { label: data.totals.tables === 1 ? 'Table' : 'Tables', value: data.totals.tables.toLocaleString() },
            { label: data.totals.runs === 1 ? 'Run' : 'Runs', value: data.totals.runs.toLocaleString() },
            { label: data.totals.players === 1 ? 'Player' : 'Players', value: data.totals.players.toLocaleString() },
            { label: data.totals.scores === 1 ? 'Score' : 'Scores', value: data.totals.scores.toLocaleString() },
          ]}
        />
        <p className="mt-3 text-xs text-faint">
          A run is one stretch of a table on the board, so a table that comes back has two.
          {data.totals.live > 0 && ` ${many(data.totals.live, 'table')} on the board now.`}
        </p>
      </Panel>

      <Panel title="Most selected" testId="room-most-selected">
        {data.most_selected.length === 0 ? (
          <EmptyState title="No picks yet">Tables chosen by a player or by a vote are counted here.</EmptyState>
        ) : (
          <ListRows label="Most selected tables">
            {data.most_selected.map(t => row(t, {
              caption: null,
              value: many(t.picks, 'pick'),
              // Not the caption: its capitals change how a name is spelled.
              below: <p className="m-0 text-sm text-muted [overflow-wrap:anywhere]">{pickedBy(t)}</p>,
            }))}
          </ListRows>
        )}
      </Panel>

      <Panel title="Highest rated" testId="room-top-rated">
        {data.top_rated.length === 0 ? (
          <EmptyState title="No ratings yet">A table shows here once two of this room's players have rated it.</EmptyState>
        ) : (
          <ListRows label="Highest rated tables">
            {data.top_rated.map(t => row(t, {
              caption: null,
              below: (
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted">
                  <span className="inline-flex items-center gap-1.5">
                    <span>This room</span>
                    <RatingBadge avg={t.room_rating.avg} count={t.room_rating.count} to={`${gamePath(t)}#ratings`} />
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span>Global</span>
                    {t.global_rating
                      ? <RatingBadge avg={t.global_rating.avg} count={t.global_rating.count} to={`/games/${t.global_rating.id}#ratings`} />
                      : <span>none</span>}
                  </span>
                </div>
              ),
            }))}
          </ListRows>
        )}
      </Panel>

      <Panel title="Tables played" testId="room-tables">
        <ListRows label="Tables played">
          {(allTables ? data.tables : data.tables.slice(0, TABLES_SHOWN)).map(t => row(t, {
            caption: t.live ? 'On the board now' : t.last_run_at && `Last on ${day(t.last_run_at)}`,
            value: many(t.runs, 'run'),
          }))}
        </ListRows>
        {data.tables.length > TABLES_SHOWN && (
          <Button variant="secondary" size="sm" className="mt-3 min-h-11" onClick={() => setAllTables(v => !v)} aria-expanded={allTables}>
            {allTables ? 'Show fewer' : `Show all ${data.tables.length} tables`}
          </Button>
        )}
      </Panel>

      <Panel title="Tournaments" testId="room-tournaments">
        {data.tournaments.length === 0 ? (
          <EmptyState title="No tournaments yet">Each tournament shows here once its first table is on the board.</EmptyState>
        ) : (
          <ListRows label="Tournaments">
            {data.tournaments.map(t => (
              <ListRow
                key={t.id}
                name={t.name}
                href={t.format === 'event' ? eventPagePath(slug, t.id) : tournamentResultsPath(slug, t.id)}
                caption={joined(STATUS[t.status], t.status === 'finished' ? day(t.last_run_at) : t.first_run_at && `since ${day(t.first_run_at)}`)}
                below={(
                  <p className="m-0 text-sm text-muted [overflow-wrap:anywhere]">
                    {[many(t.tables, 'table'), many(t.runs, 'run'), many(t.players, 'player'), many(t.scores, 'score')].join(', ')}
                    {t.season && <><br />Season of {many(t.season.table_count, 'table')}{t.season.winners.length > 0 && `, won by ${t.season.winners.join(' and ')}`}</>}
                  </p>
                )}
              />
            ))}
          </ListRows>
        )}
      </Panel>
    </div>
  );
}
