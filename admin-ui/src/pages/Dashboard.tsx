import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { useRoom } from '../contexts/RoomContext';
import GamesToIdentify from '../components/GamesToIdentify';
import PageShell from '../components/parts/PageShell';
import PageTitle from '../components/parts/PageTitle';
import Panel from '../components/parts/Panel';
import StatTiles from '../components/parts/StatTiles';
import { SkeletonRows } from '../components/parts/Skeleton';
import { ButtonLink } from '../components/parts/Button';
import { parseServerDate } from '../lib/format';
import StatusBadge from '../components/StatusBadge';
import TournamentBadge from '../components/TournamentBadge';
import ScoreDisplay from '../components/ScoreDisplay';
import SetupChecklist from '../components/SetupChecklist';
import { useRoomTimezone } from '../hooks/useRoomTimezone';
import { formatInZone } from '../lib/timezone';

interface DashboardData {
  activeTournaments: Array<{
    tournament_name: string;
    tournament_type: string;
    game_name: string;
    start_date: string;
    // v2.81.0 — small game-image icon for the "Active Now" card.
    game_image_url?: string | null;
    leader_name?: string;
    leader_score?: number;
    next_rotation_at?: string | null;
    participants?: number;
    // v2.194.0 (W24) - event rows only: the shown ROUND (live, else next, else
    // last played) and where the event is.
    format?: 'event';
    event_state?: 'upcoming' | 'checkin' | 'live' | 'between_rounds' | 'finished' | 'cancelled';
    round_no?: number | null;
    round_count?: number;
    round_status?: string | null;
    round_start_at?: string | null;
    round_end_at?: string | null;
  }>;
  recentWinners: Array<{
    game_name: string;
    tournament_name: string;
    winner_name: string;
    winner_score: number;
    end_date: string;
  }>;
  systemHealth: {
    botOnline: boolean;
    setupComplete: boolean;
  };
  uniquePlayersAcrossTournaments?: number;
}

interface HealthData {
  discord: { enabled: boolean; ready: boolean; inGuild: boolean | null; guildId: string | null };
  iscored?: { enabled: boolean; configured: boolean };
  poller: {
    running: boolean; paused: boolean; lastPollAt: number | null; lastSuccessAt: number | null;
    lastPollSucceeded: boolean; consecutiveErrors: number;
    accounts: Array<{ name: string; consecutiveErrors: number; lastSuccessAt: number | null; lastError: string | null }>;
  };
  maintenance: Array<{
    tournamentId: string; tournamentName: string; isActive: boolean;
    lastRun: { outcome: string; summary: string | null; finishedAt: string; durationMs: number | null } | null;
    nextFireAt: string | null;
  }>;
  version: { version: string; commit: string | null; builtAt: string | null };
}

function formatAgo(ms: number | null, now: number): string {
  if (!ms) return 'never';
  const diff = now - ms;
  if (diff < 0) return 'just now';
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

function formatCountdown(targetIso: string | null | undefined, now: number): string | null {
  if (!targetIso) return null;
  const target = new Date(targetIso).getTime();
  if (Number.isNaN(target)) return null;
  const diff = target - now;
  if (diff <= 0) return 'rotating now…';
  const minutes = Math.floor(diff / 60000);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days >= 100) return `${days}d`;
  if (days > 0) return `${days}d ${hours % 24}h`;
  if (hours > 0) return `${hours}h ${minutes % 60}m`;
  if (minutes > 0) return `${minutes}m`;
  return '<1m';
}

const EVENT_STATE_LABEL: Record<string, string> = {
  upcoming: 'Upcoming',
  checkin: 'Check-in open',
  live: 'Live',
  between_rounds: 'Between rounds',
  finished: 'Finished',
  cancelled: 'Cancelled',
};

/** "Round 2 opens Fri, 7:00 PM CDT" - the honest line for an event round. */
function eventRoundLine(
  t: { round_no?: number | null; round_status?: string | null; round_start_at?: string | null; round_end_at?: string | null },
  tz: string,
): string {
  if (t.round_no == null) return 'No round scheduled';
  const label = `Round ${t.round_no}`;
  if (t.round_status === 'ACTIVE') return `${label} is live until ${formatInZone(t.round_end_at, tz)}`;
  if (t.round_status === 'SCHEDULED') return `${label} opens ${formatInZone(t.round_start_at, tz)}`;
  return `${label} ended ${formatInZone(t.round_end_at, tz)}`;
}

export default function Dashboard() {
  const room = useRoom();
  const { timezone: roomTz } = useRoomTimezone(room.roomId);
  const [data, setData] = useState<DashboardData | null>(null);
  const [health, setHealth] = useState<HealthData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    api.get<DashboardData>(`/rooms/${room.roomId}/dashboard`)
      .then(setData)
      .catch(err => {
        setError(err.message);
        // Fallback to basic status
        api.get<{ status: string; needsSetup: boolean }>('/status').then(s => {
          setData({
            activeTournaments: [],
            recentWinners: [],
            systemHealth: { botOnline: s.status === 'online', setupComplete: !s.needsSetup }
          });
        }).catch(() => {});
      });
  }, [room.roomId]);

  // Tick every 30s so countdown labels stay fresh without a per-card timer.
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(id);
  }, []);

  // Poll the real health endpoint (S10): Discord gateway readiness, iScored
  // sync status, per-tournament last-run. Best-effort — a failure leaves the
  // rest of the dashboard intact.
  useEffect(() => {
    let cancelled = false;
    const load = () => api.get<HealthData>(`/rooms/${room.roomId}/admin/health`)
      .then(h => { if (!cancelled) setHealth(h); })
      .catch(() => {});
    load();
    const id = setInterval(load, 30000);
    return () => { cancelled = true; clearInterval(id); };
  }, [room.roomId]);

  const sub = 'What is running in this room right now.';
  if (!data && !error) {
    return (
      <PageShell width="admin">
        <PageTitle title="Dashboard" sub={sub} />
        <div className="mt-6"><SkeletonRows count={5} label="Loading the dashboard" /></div>
      </PageShell>
    );
  }

  return (
    <PageShell width="admin">
      <PageTitle title="Dashboard" sub={sub} />
      <div className="mt-6 grid gap-5">
      <SetupChecklist roomId={room.roomId} roomSlug={room.roomSlug} />
      <GamesToIdentify roomId={room.roomId} summary={{ to: `/${room.roomSlug}/admin/games` }} />

      {error && (
        <p className="text-sm ink-danger" role="alert">Could not load the tournaments and winners. Reload the page to try again.</p>
      )}

      {/* System Status — real health (S10): Discord gateway readiness, iScored
          sync status, active counts, and running version. */}
      <Panel title="System status">
        <div className="flex gap-x-8 gap-y-3 flex-wrap items-center">
          {/* Discord gateway */}
          <div className="flex items-center gap-2">
            {(() => {
              const enabled = health?.discord.enabled ?? true;
              const ready = health ? health.discord.ready : (data?.systemHealth.botOnline ?? false);
              const dot = !enabled ? 'bg-faint' : ready ? 'bg-neon-green pulse' : 'bg-neon-coral';
              return (
                <>
                  <span className={`w-2.5 h-2.5 rounded-full ${dot}`} />
                  <span className="text-sm font-medium">{!enabled ? 'Discord disabled' : ready ? 'Bot Online' : 'Bot Offline'}</span>
                  {enabled && ready && health?.discord.guildId && (
                    <span className={`text-[13px] ${health.discord.inGuild ? 'text-muted' : 'text-neon-amber'}`}>
                      {health.discord.inGuild ? '· in server' : '· not in server'}
                    </span>
                  )}
                </>
              );
            })()}
          </div>

          {/* iScored sync — D3 (v2.32.0): mirrors the Discord-disabled
              treatment for a standalone/iScored-disabled room. Poller
              accounts are now scoped server-side to THIS room's own account
              (pre-fix this showed every OTHER room's poller health too), so
              "accounts.length > 0" here really does mean "this room polls
              an account". Enabled-but-unconfigured keeps the pre-existing
              behavior of simply not rendering the line. */}
          {health && health.iscored?.enabled === false ? (
            <div className="flex items-center gap-2">
              <span className="w-2.5 h-2.5 rounded-full bg-faint" />
              <span className="text-sm font-medium">iScored disabled</span>
            </div>
          ) : health && health.poller.accounts.length > 0 ? (() => {
            const p = health.poller;
            const degraded = p.consecutiveErrors > 0 || p.accounts.some(a => a.consecutiveErrors > 0);
            const ok = p.lastPollSucceeded && !degraded;
            const dot = p.paused ? 'bg-neon-amber' : ok ? 'bg-neon-green pulse' : degraded ? 'bg-neon-magenta' : 'bg-faint';
            return (
              <div className="flex items-center gap-2">
                <span className={`w-2.5 h-2.5 rounded-full ${dot}`} />
                <span className="text-sm font-medium">{p.paused ? 'Sync paused' : ok ? 'iScored Sync' : degraded ? 'Sync degraded' : 'Sync idle'}</span>
                <span className="text-[13px] text-muted">· last {formatAgo(p.lastSuccessAt, now)}</span>
              </div>
            );
          })() : null}

          <div className="flex items-center gap-2">
            <span className="text-muted text-sm">Active tournaments:</span>
            <span className="font-display font-bold text-neon-cyan">{data?.activeTournaments.length ?? 0}</span>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-muted text-sm">Active players:</span>
            <span className="font-display font-bold text-neon-green">{data?.uniquePlayersAcrossTournaments ?? 0}</span>
          </div>

          {/* Running version */}
          {health?.version && (
            <span
              className="font-mono text-[13px] text-muted lg:ml-auto"
              title={health.version.builtAt ? `Built ${new Date(health.version.builtAt).toLocaleString()}` : undefined}
            >
              v{health.version.version}{health.version.commit ? ` · ${health.version.commit.slice(0, 7)}` : ''}
            </span>
          )}
        </div>

        {/* Poller failure detail, if any */}
        {health && health.poller.accounts.some(a => a.consecutiveErrors > 0) && (
          <div className="mt-3 pt-3 border-t border-border text-[13px] ink-danger space-y-0.5 wrap-anywhere">
            {health.poller.accounts.filter(a => a.consecutiveErrors > 0).map(a => (
              <div key={a.name}>
                iScored “{a.name}”: failed {a.consecutiveErrors === 1 ? 'once' : `${a.consecutiveErrors} times in a row`}{a.lastError ? `: ${a.lastError}` : ''}
              </div>
            ))}
          </div>
        )}
      </Panel>

      {data && data.activeTournaments.length > 0 && (
        <section aria-labelledby="dashboard-active" className="grid gap-3">
          <h2 id="dashboard-active" className="part-group__title">Active now</h2>
          <div className="grid gap-5 md:grid-cols-2 2xl:grid-cols-3">
            {data.activeTournaments.map((t, i) => {
              const isEvent = t.format === 'event';
              const countdown = isEvent
                ? (t.round_status === 'ACTIVE' ? formatCountdown(t.round_end_at, now) : null)
                : formatCountdown(t.next_rotation_at, now);
              return (
                <Panel key={i} title={t.tournament_name}>
                  <div className="mb-3 flex flex-wrap items-center gap-2">
                    <TournamentBadge type={t.tournament_type} />
                    {isEvent
                      ? <span className="text-[13px] font-semibold text-neon-amber">{EVENT_STATE_LABEL[t.event_state ?? ''] ?? 'Event'}</span>
                      : <StatusBadge status="ACTIVE" />}
                  </div>
                  <div className="mb-3 flex min-w-0 items-center gap-3">
                    {t.game_image_url && <img src={t.game_image_url} alt="" className="h-10 w-10 flex-shrink-0 rounded object-cover" />}
                    <h4 className="min-w-0 text-lg font-bold wrap-anywhere">{t.game_name ?? (isEvent ? 'No round scheduled' : '')}</h4>
                  </div>
                  {isEvent && t.round_no != null && (
                    <p className="mb-3 text-sm" data-testid="event-round-line">{eventRoundLine(t, roomTz)}</p>
                  )}
                  <StatTiles tiles={[
                    { label: 'Players', value: t.participants ?? 0 },
                    { label: 'Time left', value: countdown ?? '—' },
                  ]} />
                  {t.leader_name && (
                    <div className="mt-4 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 rounded bg-raised/60 px-3 py-2 text-sm">
                      <span className="min-w-0 text-muted wrap-anywhere">Leader: <span className="text-primary">{t.leader_name}</span></span>
                      {t.leader_score != null && <ScoreDisplay score={t.leader_score} size="sm" />}
                    </div>
                  )}
                </Panel>
              );
            })}
          </div>
        </section>
      )}

      {data && data.recentWinners.length > 0 && (
        <Panel title="Recent winners">
          <ul className="m-0 list-none space-y-2 p-0">
            {data.recentWinners.slice(0, 5).map((w, i) => (
              <li key={i} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded bg-raised/60 px-3 py-2">
                <div className="min-w-0 wrap-anywhere">
                  <span className="text-sm font-semibold text-primary">{w.winner_name}</span>
                  <span className="block text-[13px] text-muted">{w.game_name}</span>
                </div>
                <div className="flex items-center gap-3">
                  <ScoreDisplay score={w.winner_score} size="sm" />
                  <span className="text-[13px] text-muted">{parseServerDate(w.end_date)?.toLocaleDateString()}</span>
                </div>
              </li>
            ))}
          </ul>
        </Panel>
      )}

      {data && data.activeTournaments.length === 0 && !error && (
        <Panel title="Nothing is running">
          <p className="mb-4 text-sm text-muted">Set up a tournament and it shows here while it runs.</p>
          <ButtonLink to={`/${room.roomSlug}/admin/tournaments`} size="sm">Go to Tournaments</ButtonLink>
        </Panel>
      )}
      </div>
    </PageShell>
  );
}
