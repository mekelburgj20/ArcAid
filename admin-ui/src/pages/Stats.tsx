import { useEffect, useState } from 'react';
import { api, ApiError } from '../lib/api';
import { useRoom } from '../contexts/RoomContext';
import PageShell from '../components/parts/PageShell';
import PageTitle from '../components/parts/PageTitle';
import Panel from '../components/parts/Panel';
import Button from '../components/parts/Button';
import { TextInput } from '../components/parts/Field';
import { ListRow, ListRows } from '../components/parts/ListRow';
import StatTiles from '../components/parts/StatTiles';
import { SkeletonRows } from '../components/parts/Skeleton';
import { useToast } from '../components/Toast';
import { parseServerDate } from '../lib/format';
import ScoreDisplay from '../components/ScoreDisplay';
import { nameOrPlayer } from '../lib/nameOrId';

interface PlayerSummary {
  discord_user_id: string;
  iscored_username: string | null;
  /** v2.8.0: user-chosen global display name. */
  display_name?: string | null;
  games_played: number;
  best_score: number;
  avg_score: number;
}

interface PlayerDetail {
  discordUserId: string;
  iscoredUsername: string | null;
  totalGamesPlayed: number;
  totalWins: number;
  winPercentage: number;
  averageScore: number;
  bestScore: number;
  bestGame: string | null;
  recentScores: Array<{ game_name: string; score: number; date: string }>;
}

interface GameDetail {
  gameName: string;
  timesPlayed: number;
  avgScore: number;
  uniquePlayers: number;
  allTimeHigh: number;
  allTimeHighPlayer: string | null;
  recentResults: Array<{ tournament_name: string; winner_name: string; winner_score: number; end_date: string }>;
}

/** One line of a result list: who or what, a smaller line under it, the score and the day. */
function ResultRow({ name, note, score, date }: { name: string; note?: string; score: number | null; date: string | null }) {
  return (
    <li className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded bg-raised/60 px-3 py-2">
      <div className="min-w-0 wrap-anywhere">
        <span className="text-sm font-semibold text-primary">{name}</span>
        {note && <span className="block text-[13px] text-muted">{note}</span>}
      </div>
      <div className="flex items-center gap-3">
        {score != null && <ScoreDisplay score={score} size="sm" />}
        {date && <span className="text-[13px] text-muted">{parseServerDate(date)?.toLocaleDateString()}</span>}
      </div>
    </li>
  );
}

type View = 'players' | 'player-detail' | 'game-detail';

export default function Stats() {
  const room = useRoom();
  const { toast } = useToast();
  const [view, setView] = useState<View>('players');
  const [players, setPlayers] = useState<PlayerSummary[]>([]);
  const [playerDetail, setPlayerDetail] = useState<PlayerDetail | null>(null);
  const [gameDetail, setGameDetail] = useState<GameDetail | null>(null);
  const [gameSearch, setGameSearch] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    api.get<PlayerSummary[]>(`/rooms/${room.roomId}/stats/players`)
      .then(setPlayers)
      .catch(() => setPlayers([]))
      .finally(() => setLoading(false));
  }, []);

  const viewPlayer = async (discordUserId: string) => {
    setLoading(true);
    try {
      const detail = await api.get<PlayerDetail>(`/rooms/${room.roomId}/stats/player/${discordUserId}`);
      setPlayerDetail(detail);
      setView('player-detail');
    } catch { toast('Could not load that player. Try again.', 'error'); }
    setLoading(false);
  };

  const searchGame = async () => {
    if (!gameSearch.trim()) return;
    setLoading(true);
    try {
      const detail = await api.get<GameDetail>(`/rooms/${room.roomId}/stats/game/${encodeURIComponent(gameSearch.trim())}`);
      setGameDetail(detail);
      setView('game-detail');
    } catch (err) {
      // An unknown name is an answer (404); anything else is a failed read.
      if (err instanceof ApiError && err.status === 404) {
        setGameDetail(null);
        setView('game-detail');
      } else toast('Could not look that game up. Try again.', 'error');
    }
    setLoading(false);
  };

  const playerName = (p: { display_name?: string | null; iscored_username: string | null; discord_user_id: string }) =>
    nameOrPlayer(p.display_name || p.iscored_username, p.discord_user_id);
  const detailPlayer = playerDetail && players.find(p => p.discord_user_id === playerDetail.discordUserId);
  const title = view === 'players' ? 'Stats' : view === 'player-detail' ? 'Player Detail' : 'Game Stats';

  return (
    <PageShell width="admin">
      <PageTitle
        title={title}
        sub={view === 'players' ? "How this room's players and games have done." : undefined}
        actions={view !== 'players' && <Button variant="secondary" size="sm" onClick={() => setView('players')}>Back to Players</Button>}
      />
      <div className="mt-6 grid gap-5">
        {loading ? (
          <SkeletonRows count={6} label="Loading stats" />
        ) : view === 'players' ? (
          <>
            <Panel title="Look up a game">
              <form className="flex flex-wrap items-end gap-3" role="search" onSubmit={e => { e.preventDefault(); searchGame(); }}>
                <TextInput
                  id="stats-game"
                  label="Game name"
                  className="min-w-0 max-w-md flex-1"
                  placeholder="Enter game name..."
                  value={gameSearch}
                  onChange={e => setGameSearch(e.target.value)}
                />
                <Button type="submit" className="min-h-11" disabled={!gameSearch.trim()}>Search</Button>
              </form>
            </Panel>
            <Panel title={`Players (${players.length})`}>
              {players.length === 0 ? (
                <p className="text-sm text-muted">No players yet. They show here once they post a score.</p>
              ) : (
                <ListRows label="Players">
                  {players.map(p => (
                    <ListRow
                      key={p.discord_user_id}
                      name={playerName(p)}
                      caption={`${p.games_played} game${p.games_played === 1 ? '' : 's'} · average ${p.avg_score.toLocaleString()}`}
                      value={<ScoreDisplay score={p.best_score} size="sm" />}
                      onClick={() => viewPlayer(p.discord_user_id)}
                    />
                  ))}
                </ListRows>
              )}
            </Panel>
          </>
        ) : view === 'player-detail' && playerDetail ? (
          <>
            <Panel title={detailPlayer ? playerName(detailPlayer) : nameOrPlayer(playerDetail.iscoredUsername, playerDetail.discordUserId)}>
              <StatTiles tiles={[
                { label: 'Games played', value: playerDetail.totalGamesPlayed },
                { label: 'Wins', value: playerDetail.totalWins },
                { label: 'Win rate', value: `${playerDetail.winPercentage}%` },
              ]} />
              <dl className="mt-5 grid gap-x-8 gap-y-3 text-sm sm:grid-cols-2">
                <div>
                  <dt className="text-[13px] text-muted">Best score</dt>
                  <dd className="m-0 wrap-anywhere"><ScoreDisplay score={playerDetail.bestScore} size="sm" />{playerDetail.bestGame && <span className="block text-primary">{playerDetail.bestGame}</span>}</dd>
                </div>
                <div>
                  <dt className="text-[13px] text-muted">Average score</dt>
                  <dd className="m-0"><ScoreDisplay score={playerDetail.averageScore} size="sm" /></dd>
                </div>
              </dl>
            </Panel>
            {playerDetail.recentScores.length > 0 && (
              <Panel title="Recent scores">
                <ul className="m-0 list-none space-y-2 p-0">
                  {playerDetail.recentScores.map((s, i) => <ResultRow key={i} name={s.game_name} score={s.score} date={s.date} />)}
                </ul>
              </Panel>
            )}
          </>
        ) : gameDetail ? (
          <>
            <Panel title={gameDetail.gameName}>
              <StatTiles tiles={[
                { label: 'Times played', value: gameDetail.timesPlayed },
                { label: 'Players', value: gameDetail.uniquePlayers },
              ]} />
              <dl className="mt-5 grid gap-x-8 gap-y-3 text-sm sm:grid-cols-2">
                <div>
                  <dt className="text-[13px] text-muted">All-time high</dt>
                  <dd className="m-0 wrap-anywhere"><ScoreDisplay score={gameDetail.allTimeHigh} size="sm" /><span className="block text-primary">{gameDetail.allTimeHighPlayer ?? 'Unknown'}</span></dd>
                </div>
                <div>
                  <dt className="text-[13px] text-muted">Average score</dt>
                  <dd className="m-0"><ScoreDisplay score={gameDetail.avgScore} size="sm" /></dd>
                </div>
              </dl>
            </Panel>
            {gameDetail.recentResults.length > 0 && (
              <Panel title="Recent results">
                <ul className="m-0 list-none space-y-2 p-0">
                  {gameDetail.recentResults.map((r, i) => (
                    <ResultRow key={i} name={r.winner_name || 'No winner'} note={r.tournament_name} score={r.winner_score || null} date={r.end_date} />
                  ))}
                </ul>
              </Panel>
            )}
          </>
        ) : (
          <Panel title="Game not found">
            <p className="text-sm text-muted">No game called "{gameSearch.trim()}" has been played here. Check the name and try again.</p>
          </Panel>
        )}
      </div>
    </PageShell>
  );
}
