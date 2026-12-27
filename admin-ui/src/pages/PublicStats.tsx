import { useEffect, useMemo, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import PlayerNameLink from '../components/PlayerNameLink';
import { Trophy, Flame, Users, Gamepad2, Zap, Clock, History, X } from 'lucide-react';
import { useRoom } from '../contexts/RoomContext';
import { STATS_RANGE_PRESETS, presetToRange, weekInputToRange, type StatsRangePreset } from '../lib/statsWindow';
import { compareByRank } from '../lib/searchRank';
import { relativeTimeFrom } from '../lib/format';
import GameArt from '../components/GameArt';
import { PlayerAvatar } from '../components/ScoreboardComponents';
import { roomFetch } from '../lib/roomFetch';
import { nameOrPlayer } from '../lib/nameOrId';
import { useRetryingLoad } from '../hooks/useRetryingLoad';
import { isTransientStatus } from '../lib/loadRetry';
import LoadFailedNotice from '../components/LoadFailedNotice';
import RoomNoticeSlot from '../components/RoomNoticeSlot';
import RoomStatsView from '../components/stats/RoomStatsView';

interface PlayerSummary {
  /** Arcaid profile username (v2.141.1) — searchable, never displayed here. */
  username?: string | null;
  discord_user_id: string;
  iscored_username: string | null;
  /** v2.8.0: user-chosen global display name. */
  display_name?: string | null;
  games_played: number;
  wins: number;
  avg_finish_position: number;
  top5_rate: number;
  champion_streak: number;
  /** v2.240.0 (B25): the player's avatar, resolved at read. */
  avatar_hash?: string | null;
  avatar_url?: string | null;
  /** A55: only an AtGames account nobody linked has scores under this name. */
  atgames_unlinked?: boolean;
}

interface GameActivity {
  name: string;
  /** v2.240.0 (B25): the table's art. */
  image_url?: string | null;
  submissions: number;
  players: number;
  top_score: number;
  last_activity: string | null;
}

interface StatsOverview {
  totalPlaysWeek: number;
  activePlayersWeek: number;
  hottestGame: { name: string; submissions: number } | null;
  latestSubmission: { iscored_username: string; display_name: string | null; score: number; game_name: string; created_at: string } | null;
}

interface TournamentOption {
  id: string;
  type: string;
}

type View = 'players' | 'games' | 'room';

function abbreviateScore(n: number): string {
  if (n >= 1_000_000_000_000) return `${(n / 1_000_000_000_000).toFixed(1)}T`;
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(0)}K`;
  return n.toLocaleString();
}

function formatRelative(iso: string | null): string {
  if (!iso) return '—';
  const rel = relativeTimeFrom(iso);
  return rel || '—';
}

export default function PublicStats() {
  const { slug } = useParams<{ slug: string }>();
  const [params, setParams] = useSearchParams();
  const viewParam = params.get('view');
  const view: View = viewParam === 'games' ? 'games' : viewParam === 'room' ? 'room' : 'players';

  // v2.9x — tournament-type + time-window filters. URL-stated (shareable,
  // survives reload): `type` is a single tournament type (e.g. "DG") or
  // absent for "all types"; `week` (an <input type="week"> value, e.g.
  // "2026-W32") takes precedence over `range` when both are present, since a
  // specific-week pick is a more deliberate choice than a leftover preset.
  // Absent `range` defaults to "all" — today's unfiltered behavior.
  const typeFilter = params.get('type') || '';
  const weekFilter = params.get('week') || '';
  const rangeFilter = (params.get('range') as StatsRangePreset) || 'all';

  const [players, setPlayers] = useState<PlayerSummary[]>([]);
  const [games, setGames] = useState<GameActivity[]>([]);
  const [overview, setOverview] = useState<StatsOverview | null>(null);
  const [tournamentTypes, setTournamentTypes] = useState<string[]>([]);
  const [search, setSearch] = useState('');
  const { roomId } = useRoom();

  // Distinct tournament types for the chip row. Fetched once per room — the
  // set of types rarely changes and this endpoint is already public/cheap
  // (Rankings.tsx uses the same one for its tournament picker). G32: it
  // retries quietly; the filter just has no options until it arrives.
  const { load: loadTypes } = useRetryingLoad(
    () => roomFetch(`/api/rooms/${roomId}/tournaments`),
    async res => {
      const rows: TournamentOption[] = await res.json();
      const types = Array.from(new Set((rows || []).map(t => t.type).filter(Boolean))).sort();
      setTournamentTypes(types);
    },
    roomId,
  );
  useEffect(() => {
    if (!roomId) return;
    loadTypes();
  }, [roomId, loadTypes]);

  // `week` wins over `range` (see comment above); `weekInputToRange` returning
  // null for a malformed/partial value (e.g. mid-typing) falls back to "all"
  // rather than sending a bad `from`/`to` to the BE.
  const dateWindow = useMemo(() => {
    if (weekFilter) return weekInputToRange(weekFilter) ?? {};
    return presetToRange(rangeFilter);
  }, [weekFilter, rangeFilter]);

  const filtersActive = !!typeFilter || !!weekFilter || rangeFilter !== 'all';

  const suffix = useMemo(() => {
    const qs = new URLSearchParams();
    if (typeFilter) qs.set('type', typeFilter);
    if (dateWindow.from) qs.set('from', dateWindow.from);
    if (dateWindow.to) qs.set('to', dateWindow.to);
    return qs.toString() ? `?${qs.toString()}` : '';
  }, [typeFilter, dateWindow.from, dateWindow.to]);

  // G32: each read retries by itself when it fails for now. The subject is the
  // room plus the filter, so a filter change shows loading again and drops
  // whatever was in flight. A definite refusal is an answer: it empties the
  // list as before (never retried).
  const statsKey = `${roomId}|${suffix}`;
  const { load: loadPlayers, phase: playersPhase } = useRetryingLoad(
    () => roomFetch(`/api/rooms/${roomId}/stats/enhanced/players${suffix}`).then(r => {
      if (!r.ok && !isTransientStatus(r.status)) setPlayers([]);
      return r;
    }),
    async res => {
      // Only a list is drawn; anything else counts as a failed try.
      const body = await res.json();
      if (!Array.isArray(body)) throw new Error('Bad players body');
      setPlayers(body);
    },
    statsKey,
  );
  const { load: loadGames, phase: gamesPhase } = useRetryingLoad(
    () => roomFetch(`/api/rooms/${roomId}/stats/games-activity${suffix}`).then(r => {
      if (!r.ok && !isTransientStatus(r.status)) setGames([]);
      return r;
    }),
    async res => {
      const body = await res.json();
      if (!Array.isArray(body)) throw new Error('Bad games body');
      setGames(body);
    },
    statsKey,
  );
  // The tiles retry quietly: they draw dashes until an answer arrives.
  const { load: loadOverview } = useRetryingLoad(
    () => roomFetch(`/api/rooms/${roomId}/stats/overview`).then(r => {
      if (!r.ok && !isTransientStatus(r.status)) setOverview(null);
      return r;
    }),
    async res => { setOverview(await res.json()); },
    statsKey,
  );
  const loadAllStats = () => { loadPlayers(); loadGames(); loadOverview(); };
  useEffect(() => {
    if (!roomId) return;
    loadPlayers();
    loadGames();
    loadOverview();
  }, [roomId, suffix, loadPlayers, loadGames, loadOverview]);
  // The spinner belongs to the view on screen; the other view's read keeps going.
  const loading = view !== 'room' && (view === 'players' ? playersPhase : gamesPhase) === 'loading';

  const setView = (v: View) => {
    const next = new URLSearchParams(params);
    if (v !== 'players') next.set('view', v);
    else next.delete('view');
    setParams(next, { replace: true });
  };

  const setTypeFilter = (type: string) => {
    const next = new URLSearchParams(params);
    if (type) next.set('type', type);
    else next.delete('type');
    setParams(next, { replace: true });
  };

  const setRangePreset = (preset: StatsRangePreset) => {
    const next = new URLSearchParams(params);
    next.delete('week'); // a preset click overrides any specific-week pick
    if (preset === 'all') next.delete('range');
    else next.set('range', preset);
    setParams(next, { replace: true });
  };

  const setWeekFilter = (week: string) => {
    const next = new URLSearchParams(params);
    if (week) { next.set('week', week); next.delete('range'); }
    else next.delete('week');
    setParams(next, { replace: true });
  };

  const clearFilters = () => {
    const next = new URLSearchParams(params);
    next.delete('type');
    next.delete('range');
    next.delete('week');
    setParams(next, { replace: true });
  };

  const q = search.toLowerCase();
  const trimmedQ = search.trim();
  const filteredPlayers = players.filter(p => {
    const shown = nameOrPlayer(p.display_name || p.iscored_username, p.discord_user_id).toLowerCase();
    return shown.includes(q)
      || (p.iscored_username || '').toLowerCase().includes(q)
      || (p.display_name || '').toLowerCase().includes(q)
      // v2.141.1 — the Arcaid username too: "Buke" is how people know the
      // player whose room name is "Jrbuch", and searching it found nothing.
      || (p.username || '').toLowerCase().includes(q)
      || p.discord_user_id.toLowerCase().includes(q);
  });
  const filteredGames = games.filter(g => g.name.toLowerCase().includes(search.toLowerCase()));
  // Search-relevance work package (2026-08-13): nearest-exact-match first.
  if (trimmedQ) {
    filteredPlayers.sort(compareByRank(trimmedQ, p => nameOrPlayer(p.display_name || p.iscored_username, p.discord_user_id)));
    filteredGames.sort(compareByRank(trimmedQ, g => g.name));
  }

  return (
    <div>
      {/* v2.1.0 Stats Combo — purpose + overview cards above the tabs. */}
      <div className="px-4 sm:px-6 lg:px-10 pt-6 pb-2">
        <p className="text-xs text-muted mb-4">
          How this room's doing. Pulse of the week above; drill into players and games below.
        </p>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-4">
          <OverviewCard
            icon={<Zap size={14} className="text-neon-cyan" />}
            label="Plays this week"
            value={overview ? overview.totalPlaysWeek.toLocaleString() : '—'}
            sub={overview ? `${overview.activePlayersWeek} player${overview.activePlayersWeek === 1 ? '' : 's'}` : null}
          />
          <OverviewCard
            icon={<Users size={14} className="text-neon-green" />}
            label="Active players"
            value={overview ? overview.activePlayersWeek.toLocaleString() : '—'}
            sub="past 7 days"
          />
          <OverviewCard
            icon={<Flame size={14} className="text-neon-magenta" />}
            label="Hottest game"
            value={overview?.hottestGame?.name ?? '—'}
            sub={overview?.hottestGame ? `${overview.hottestGame.submissions} submission${overview.hottestGame.submissions === 1 ? '' : 's'}` : null}
            truncate
          />
          <OverviewCard
            icon={<Clock size={14} className="text-neon-amber" />}
            label="Latest"
            value={overview?.latestSubmission
              ? abbreviateScore(overview.latestSubmission.score)
              : '—'}
            sub={overview?.latestSubmission
              ? `${nameOrPlayer(overview.latestSubmission.display_name || overview.latestSubmission.iscored_username, '')} · ${formatRelative(overview.latestSubmission.created_at)}`
              : null}
            truncate
          />
        </div>
      </div>

      {/* Page Header + toggle + search */}
      <div className="px-4 sm:px-6 lg:px-10 pb-2 flex flex-col gap-3 sm:flex-row sm:items-center justify-between">
        <div className="flex items-center gap-3">
          <h2 className="font-display text-xl font-bold">Stats</h2>
          <div role="tablist" className="flex bg-raised border border-border rounded overflow-hidden">
            <button
              role="tab"
              aria-selected={view === 'players'}
              onClick={() => setView('players')}
              className={`flex items-center gap-1.5 px-3 py-1.5 text-xs transition-colors cursor-pointer ${
                view === 'players' ? 'bg-lead/10 ink-lead' : 'text-muted hover:text-primary'
              }`}
            >
              <Users size={12} />
              Players
            </button>
            <button
              role="tab"
              aria-selected={view === 'games'}
              onClick={() => setView('games')}
              className={`flex items-center gap-1.5 px-3 py-1.5 text-xs transition-colors cursor-pointer ${
                view === 'games' ? 'bg-lead/10 ink-lead' : 'text-muted hover:text-primary'
              }`}
            >
              <Gamepad2 size={12} />
              Games
            </button>
            <button
              role="tab"
              aria-selected={view === 'room'}
              onClick={() => setView('room')}
              className={`flex items-center gap-1.5 px-3 py-1.5 text-xs transition-colors cursor-pointer ${
                view === 'room' ? 'bg-lead/10 ink-lead' : 'text-muted hover:text-primary'
              }`}
            >
              <Trophy size={12} />
              Room
            </button>
            <Link
              to={`/${slug}/history`}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs transition-colors text-muted hover:text-primary no-underline"
            >
              <History size={12} />
              History
            </Link>
          </div>
        </div>
        {view !== 'room' && (
          <input
            type="text"
            placeholder={view === 'players' ? 'Search players...' : 'Search games...'}
            value={search}
            onChange={e => setSearch(e.target.value)}
            className="bg-raised border border-border rounded px-3 py-2 text-sm text-primary placeholder-faint focus:border-neon-cyan focus:outline-none w-full sm:w-60"
          />
        )}
      </div>

      <RoomNoticeSlot className="px-4 sm:px-6 lg:px-10" />

      {/* v2.9x — tournament-type + time-window filters. Applies to both
          Players and Games views (composes: type AND window). URL-stated —
          see the param handling above. */}
      {view !== 'room' && (
      <div className="px-4 sm:px-6 lg:px-10 pb-4 flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[10px] uppercase tracking-wider text-faint mr-1">Type</span>
          <button
            onClick={() => setTypeFilter('')}
            className={`px-2.5 py-1 rounded-full text-xs border transition-colors cursor-pointer ${
              !typeFilter ? 'border-neon-cyan bg-neon-cyan/15 text-neon-cyan' : 'border-border text-muted hover:text-primary hover:border-primary/40'
            }`}
          >
            All
          </button>
          {tournamentTypes.map(t => (
            <button
              key={t}
              onClick={() => setTypeFilter(t)}
              className={`px-2.5 py-1 rounded-full text-xs border transition-colors cursor-pointer ${
                typeFilter === t ? 'border-neon-cyan bg-neon-cyan/15 text-neon-cyan' : 'border-border text-muted hover:text-primary hover:border-primary/40'
              }`}
            >
              {t}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[10px] uppercase tracking-wider text-faint mr-1">Period</span>
          {STATS_RANGE_PRESETS.map(p => (
            <button
              key={p.value}
              onClick={() => setRangePreset(p.value)}
              className={`px-2.5 py-1 rounded-full text-xs border transition-colors cursor-pointer ${
                !weekFilter && rangeFilter === p.value ? 'border-neon-cyan bg-neon-cyan/15 text-neon-cyan' : 'border-border text-muted hover:text-primary hover:border-primary/40'
              }`}
            >
              {p.label}
            </button>
          ))}
          <label className="flex items-center gap-1.5 ml-1">
            <span className="text-[10px] uppercase tracking-wider text-faint">or week</span>
            <input
              type="week"
              value={weekFilter}
              onChange={e => setWeekFilter(e.target.value)}
              aria-label="Specific week"
              className="bg-raised border border-border rounded px-2 py-1 text-xs text-primary focus:border-neon-cyan focus:outline-none"
            />
          </label>
          {filtersActive && (
            <button
              onClick={clearFilters}
              className="flex items-center gap-1 px-2 py-1 rounded text-xs text-faint hover:text-primary transition-colors cursor-pointer"
            >
              <X size={11} />
              Clear filters
            </button>
          )}
        </div>
      </div>
      )}

      <main className="px-4 sm:px-6 lg:px-10 py-6">
        {view === 'room' ? (
          <RoomStatsView roomId={roomId} slug={slug || ''} />
        ) : loading ? (
          <div className="flex justify-center py-12">
            <div className="w-8 h-8 border-2 border-neon-cyan/30 border-t-neon-cyan rounded-full animate-spin" />
          </div>
        ) : view === 'players' ? (
          playersPhase === 'retrying' ? (
            <LoadFailedNotice what="the players" onRetry={loadAllStats} testId="stats-players-load-failed" className="py-12" />
          ) : filteredPlayers.length === 0 ? (
            <p className="text-muted text-center py-12">No players found.</p>
          ) : (
            <div className="bg-surface border border-border rounded-lg overflow-hidden">
              <div className="hidden sm:grid grid-cols-[40px_1fr_80px_80px_70px_70px_60px] gap-2 px-4 py-2 border-b border-border/50 text-[10px] text-faint uppercase tracking-wider">
                <span className="text-center">#</span>
                <span>Player</span>
                <span className="text-center">Games</span>
                <span className="text-center">Avg Finish</span>
                <span className="text-center">Top 5 %</span>
                <span className="text-center">Streak</span>
                <span className="text-center">Wins</span>
              </div>
              {filteredPlayers.map((p, i) => {
                const name = nameOrPlayer(p.display_name || p.iscored_username, p.discord_user_id);
                return (
                  <PlayerNameLink
                    key={p.iscored_username || p.discord_user_id}
                    slug={slug || ''}
                    entry={{
                      // v2.13.16 — iscored_username drives URL + modal fetch.
                      // Falls back to discord_user_id when player has no
                      // iScored alias (endpoint auto-detects either format).
                      // display_name carries the pre-resolved human name so
                      // the modal header reads correctly. v2.240.0: the
                      // avatar rides along too.
                      iscored_username: p.iscored_username || p.discord_user_id,
                      display_name: name,
                      discord_user_id: p.discord_user_id,
                      avatar_hash: p.avatar_hash ?? null,
                      avatar_url: p.avatar_url ?? null,
                      atgames_unlinked: p.atgames_unlinked,
                    }}
                    className="grid grid-cols-[40px_1fr_auto] sm:grid-cols-[40px_1fr_80px_80px_70px_70px_60px] gap-2 px-4 py-3 border-b border-border/20 last:border-0 items-center hover:bg-raised/50 transition-colors no-underline group"
                  >
                    <span className="text-faint font-display font-bold text-center">{i + 1}</span>
                    <span className="flex items-center gap-3 min-w-0">
                      <PlayerAvatar
                        username={name}
                        discordUserId={p.discord_user_id}
                        avatarHash={p.avatar_hash}
                        avatarUrl={p.avatar_url}
                        size={44}
                      />
                      <span className="font-medium text-base text-primary group-hover:text-neon-cyan transition-colors truncate">{name}</span>
                    </span>
                    <span className="hidden sm:block text-center text-sm text-muted">{p.games_played}</span>
                    <span className="hidden sm:block text-center text-sm text-muted">{p.avg_finish_position.toFixed(1)}</span>
                    <span className="hidden sm:block text-center text-sm text-muted">{Math.round(p.top5_rate * 100)}%</span>
                    <span className="hidden sm:flex items-center justify-center gap-1 text-sm">
                      {p.champion_streak > 0 ? (
                        <>
                          <Flame size={14} className="text-neon-amber" />
                          <span className="text-neon-amber font-medium">{p.champion_streak}</span>
                        </>
                      ) : (
                        <span className="text-faint">0</span>
                      )}
                    </span>
                    <span className="flex items-center justify-end sm:justify-center gap-1 text-sm">
                      <Trophy size={14} className="text-neon-green sm:hidden" />
                      <span className="font-display font-bold text-neon-green">{p.wins}</span>
                    </span>
                  </PlayerNameLink>
                );
              })}
            </div>
          )
        ) : (
          gamesPhase === 'retrying' ? (
            <LoadFailedNotice what="the games" onRetry={loadAllStats} testId="stats-games-load-failed" className="py-12" />
          ) : filteredGames.length === 0 ? (
            <p className="text-muted text-center py-12">No game activity yet.</p>
          ) : (
            <div className="bg-surface border border-border rounded-lg overflow-hidden">
              <div className="hidden sm:grid grid-cols-[40px_1fr_90px_90px_100px_90px] gap-2 px-4 py-2 border-b border-border/50 text-[10px] text-faint uppercase tracking-wider">
                <span className="text-center">#</span>
                <span>Game</span>
                <span className="text-center">Submissions</span>
                <span className="text-center">Players</span>
                <span className="text-center">Top Score</span>
                <span className="text-center">Last</span>
              </div>
              {filteredGames.map((g, i) => (
                <Link
                  key={g.name}
                  to={`/${slug}/games/${encodeURIComponent(g.name)}`}
                  className="grid grid-cols-[40px_1fr_auto] sm:grid-cols-[40px_1fr_90px_90px_100px_90px] gap-2 px-4 py-3 border-b border-border/20 last:border-0 items-center hover:bg-raised/50 transition-colors no-underline group"
                >
                  <span className="text-faint font-display font-bold text-center">{i + 1}</span>
                  <span className="flex items-center gap-3 min-w-0">
                    <GameArt src={g.image_url} name={g.name} size={72} mobileSize={48} />
                    <span className="font-medium text-base text-primary group-hover:text-neon-cyan transition-colors truncate">{g.name}</span>
                  </span>
                  <span className="hidden sm:block text-center text-sm text-muted">{g.submissions}</span>
                  <span className="hidden sm:block text-center text-sm text-muted">{g.players}</span>
                  <span className="hidden sm:block text-center text-sm font-display text-neon-amber" title={g.top_score.toLocaleString()}>
                    {g.top_score > 0 ? abbreviateScore(g.top_score) : '—'}
                  </span>
                  <span className="hidden sm:block text-center text-xs text-faint">{formatRelative(g.last_activity)}</span>
                  <span className="sm:hidden text-xs text-faint text-right">{g.submissions} ·&nbsp;{g.players}p</span>
                </Link>
              ))}
            </div>
          )
        )}
      </main>
    </div>
  );
}

/**
 * v2.1.0 — small summary card for the Stats page overview row.
 */
function OverviewCard({
  icon,
  label,
  value,
  sub,
  truncate,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  sub: string | null;
  truncate?: boolean;
}) {
  return (
    <div className="bg-surface border border-border rounded-lg p-3">
      <div className="flex items-center gap-1.5 text-[10px] text-faint uppercase tracking-wider">
        {icon}
        <span>{label}</span>
      </div>
      <p className={`font-display text-sm text-primary mt-1 ${truncate ? 'truncate' : ''}`} title={truncate ? value : undefined}>
        {value}
      </p>
      {sub && <p className="text-[10px] text-muted mt-0.5 truncate">{sub}</p>}
    </div>
  );
}
