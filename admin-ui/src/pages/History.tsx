import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { useRoom } from '../contexts/RoomContext';
import { useDepsChanged } from '../hooks/useDepsChanged';
import PageShell from '../components/parts/PageShell';
import PageTitle from '../components/parts/PageTitle';
import Panel from '../components/parts/Panel';
import Button from '../components/parts/Button';
import { Select } from '../components/parts/Field';
import { SkeletonRows } from '../components/parts/Skeleton';
import { parseServerDate } from '../lib/format';
import TournamentBadge from '../components/TournamentBadge';
import ScoreDisplay from '../components/ScoreDisplay';

interface HistoryEntry {
  game_name: string;
  tournament_name: string;
  tournament_type: string;
  start_date: string;
  end_date: string;
  winner_name: string | null;
  winner_score: number | null;
}

interface HistoryResponse {
  results: HistoryEntry[];
  total: number;
  page: number;
  limit: number;
}

interface Tournament {
  id: string;
  name: string;
  type: string;
}

export default function History() {
  const room = useRoom();
  const [data, setData] = useState<HistoryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [page, setPage] = useState(1);
  const [tournamentFilter, setTournamentFilter] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [tournaments, setTournaments] = useState<Tournament[]>([]);
  const limit = 20;

  useEffect(() => {
    api.get<Tournament[]>(`/rooms/${room.roomId}/tournaments`).then(setTournaments).catch(() => {});
  }, []);

  // A new page or filter is loading from the render that asks for it (X8.2).
  const queryChanged = useDepsChanged([page, tournamentFilter, typeFilter]);
  if (queryChanged) setLoading(true);

  useEffect(() => {
    const params = new URLSearchParams({ page: String(page), limit: String(limit) });
    if (tournamentFilter) params.set('tournament_id', tournamentFilter);
    if (typeFilter) params.set('type', typeFilter);

    api.get<HistoryResponse>(`/rooms/${room.roomId}/history?${params}`)
      .then(d => { setData(d); setFailed(false); })
      .catch(() => { setData(null); setFailed(true); })
      .finally(() => setLoading(false));
  }, [page, tournamentFilter, typeFilter]);

  const totalPages = data ? Math.ceil(data.total / limit) : 0;

  const tournamentTypes = [...new Set(tournaments.map(t => t.type))];

  return (
    <PageShell width="admin">
      <PageTitle title="History" sub="Every finished game in this room, and who won it." />
      <div className="mt-6 grid gap-5">
        <Panel title={data ? `Finished games (${data.total})` : 'Finished games'}>
          <div className="mb-5 grid gap-x-6 gap-y-5 sm:grid-cols-2 lg:max-w-3xl">
            <Select id="history-tournament" label="Tournament" value={tournamentFilter} onChange={e => { setTournamentFilter(e.target.value); setPage(1); }}>
              <option value="">All Tournaments</option>
              {tournaments.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
            </Select>
            <Select id="history-type" label="Type" value={typeFilter} onChange={e => { setTypeFilter(e.target.value); setPage(1); }}>
              <option value="">All Types</option>
              {tournamentTypes.map(type => <option key={type} value={type}>{type}</option>)}
            </Select>
          </div>

          {loading ? (
            <SkeletonRows count={6} label="Loading history" />
          ) : failed ? (
            <p className="text-sm ink-danger" role="alert">Could not load the history. Reload the page to try again.</p>
          ) : !data || data.results.length === 0 ? (
            <p className="text-sm text-muted">{tournamentFilter || typeFilter ? 'No finished games match.' : 'No finished games yet.'}</p>
          ) : (
            <ul className="m-0 list-none space-y-2 p-0" aria-label="Finished games">
              {data.results.map((g, i) => (
                <li key={`${g.game_name}-${g.end_date}-${i}`} className="flex min-w-0 flex-col gap-2 rounded bg-raised/60 px-3 py-3 lg:flex-row lg:items-center lg:justify-between lg:gap-6">
                  <div className="min-w-0">
                    <span className="text-sm font-semibold text-primary wrap-anywhere">{g.game_name}</span>
                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-muted">
                      <TournamentBadge type={g.tournament_type} />
                      <span className="min-w-0 wrap-anywhere">{g.tournament_name}</span>
                      {g.end_date && <span>Ended {parseServerDate(g.end_date)?.toLocaleDateString()}</span>}
                    </div>
                  </div>
                  <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-sm lg:shrink-0 lg:justify-end">
                    {g.winner_name
                      ? <span className="min-w-0 text-muted wrap-anywhere">Won by <span className="font-semibold text-neon-green">{g.winner_name}</span></span>
                      : <span className="text-muted">No submissions</span>}
                    {g.winner_score != null && <ScoreDisplay score={g.winner_score} size="sm" />}
                  </div>
                </li>
              ))}
            </ul>
          )}

          {totalPages > 1 && !loading && (
            <nav aria-label="Pages" className="mt-4 flex flex-wrap items-center justify-between gap-3">
              <span className="text-[13px] text-muted">Page {page} of {totalPages}</span>
              <div className="flex gap-2">
                <Button variant="secondary" size="sm" onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page <= 1}>Previous</Button>
                <Button variant="secondary" size="sm" onClick={() => setPage(p => Math.min(totalPages, p + 1))} disabled={page >= totalPages}>Next</Button>
              </div>
            </nav>
          )}
        </Panel>
      </div>
    </PageShell>
  );
}
