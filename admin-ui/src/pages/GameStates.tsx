import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { useRoom } from '../contexts/RoomContext';
import { useRoomTimezone } from '../hooks/useRoomTimezone';
import { useDepsChanged } from '../hooks/useDepsChanged';
import { formatInZone } from '../lib/timezone';
import { useToast } from '../components/Toast';
import { chipClass } from '../lib/chipClass';
import { nameOrPlayer } from '../lib/nameOrId';
import PageShell from '../components/parts/PageShell';
import PageTitle from '../components/parts/PageTitle';
import Panel, { PanelGroup } from '../components/parts/Panel';
import { SkeletonRows } from '../components/parts/Skeleton';
import type { JumpItem } from '../components/parts/JumpList';
import { ConfirmDialog, Dialog } from '../components/parts/Dialog';
import Button from '../components/parts/Button';
import GamesToIdentify from '../components/GamesToIdentify';
import AdminPickOnBehalf from '../components/AdminPickOnBehalf';
import RotationLogPanel from '../components/RotationLogPanel';
import { deletionSentence, iscoredGameLabel, joinGameNames } from '../lib/iscoredReconcile';
import { AlertTriangle } from 'lucide-react';

interface GameState {
  id: string;
  name: string;
  status: string;
  iscored_id: string | null;
  picker_discord_id: string | null;
  picker_type: string | null;
  picker_name: string | null;
  picker_designated_at: string | null;
  reminder_count: number;
  won_game_id: string | null;
  start_date: string | null;
  end_date: string | null;
  queue_order: number | null;
  /** On hold: the rotation skips it until its cooldown ends (A6: or until an admin allows it once). */
  queue_held_at?: string | null;
  cooldown_override_granted_at?: string | null;
  cooldown_overrides_enabled?: number;
  style_id: string | null;
  tournament_name: string;
  tournament_type: string;
  tournament_id: string;
}

interface ReconcileEntry {
  id: string;
  name: string;
  hidden: boolean;
  locked: boolean;
  tags: string[];
  localName: string | null;
  localStatuses: string[];
}

interface ReconcilePlan {
  keep: ReconcileEntry[];
  orphans: ReconcileEntry[];
  unmanaged: ReconcileEntry[];
}

// v2.123.2 — link check. Which of this room's iScored links still resolve to a
// live entry on the board? A link that does not is silent until a score push
// fails, so surface it here.
interface LinkCheckEntry {
  gameId: string;
  name: string;
  iscoredId: string;
  status: string;
  present: boolean;
}

interface LinkCheckResult {
  games: LinkCheckEntry[];
  missingCount: number;
}

type StatusFilter = 'ALL' | 'ACTIVE' | 'SCHEDULED' | 'QUEUED' | 'COMPLETED' | 'ARCHIVED';

// ALL is "currently meaningful states" — explicitly excludes ARCHIVED
// (post-cleanup historical anchors). ARCHIVED has its own chip so the page
// can still surface them, but the default rescue-page view stays focused.

const STATUS_BADGES: Record<string, { label: string; color: string }> = {
  ACTIVE:    { label: 'Active', color: 'bg-neon-green/15 text-neon-green border-neon-green/40' },
  // v2.135.0 (ADR 0017) — a pre-created Live Event round. Distinct from QUEUED:
  // it is not in anyone's pick queue and the engine, not a player, opens it.
  SCHEDULED: { label: 'Scheduled', color: 'bg-neon-cyan/15 text-neon-cyan border-neon-cyan/40' },
  QUEUED:    { label: 'Queued', color: 'bg-neon-amber/15 text-neon-amber border-neon-amber/40' },
  COMPLETED: { label: 'Completed', color: 'bg-raised text-muted border-border' },
  ARCHIVED:  { label: 'Archived', color: 'bg-raised text-muted border-border' },
};
const FILTERS: StatusFilter[] = ['ALL', 'ACTIVE', 'SCHEDULED', 'QUEUED', 'COMPLETED', 'ARCHIVED'];

const PICKER_LABEL: Record<string, string> = { WINNER: 'winner', RUNNER_UP: 'runner-up' };

const JUMP: JumpItem[] = [
  { id: 'states-games', title: 'Games', tone: 'cyan' },
  { id: 'states-rotation', title: 'Rotation', tone: 'pink' },
  { id: 'states-iscored', title: 'iScored', tone: 'violet' },
];

/** Admin timestamps render in the ROOM's zone, labelled (`ROOM_TIMEZONE`). */
function formatDate(iso: string | null, timeZone: string): string {
  return formatInZone(iso, timeZone);
}

export default function GameStates() {
  const room = useRoom();
  const { timezone: roomTz } = useRoomTimezone(room.roomId);
  const [games, setGames] = useState<GameState[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<StatusFilter>('ALL');
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const { toast } = useToast();
  const [confirmAction, setConfirmAction] = useState<{
    title: string;
    description: string;
    onConfirm: (optionValues?: Record<string, boolean>) => void;
    danger?: boolean;
    options?: { label: string; key: string; checked: boolean }[];
  } | null>(null);

  // Tournament list for force-maintenance + the pick-on-behalf panel (which
  // only offers ACTIVE tournaments — the queue endpoint requires is_active).
  const [tournaments, setTournaments] = useState<{ id: string; name: string; is_active?: number | boolean }[]>([]);

  // iScored reconcile modal state
  const [reconcile, setReconcile] = useState<{ loading: boolean; plan: ReconcilePlan | null; selected: Set<string>; running: boolean } | null>(null);

  // Link check (v2.123.2): local game id -> is its iScored entry still there?
  // Empty until the admin presses "Check iScored links" — the check costs a
  // Playwright session, so it is never run on page load.
  const [linkCheck, setLinkCheck] = useState<Record<string, boolean> | null>(null);
  const [linkChecking, setLinkChecking] = useState(false);

  // Always pull every status; filter chips operate client-side so the
  // count next to each chip is accurate regardless of the active filter.
  // State is set in the promise callbacks, after the read answers (X8.2).
  const fetchGames = () => api.get<GameState[]>(`/rooms/${room.roomId}/admin/game-states`)
    .then(data => setGames(data))
    .catch(() => toast('Failed to load games', 'error'))
    .finally(() => setLoading(false));

  // Another room's games are loading from the render that names the room.
  const roomChanged = useDepsChanged([room.roomId]);
  if (roomChanged) setLoading(true);

  useEffect(() => {
    fetchGames();
  }, [room.roomId]);

  // ALL excludes ARCHIVED (post-cleanup historical anchors). The ARCHIVED
  // chip is the way in if the admin wants to see them.
  const displayedGames = filter === 'ALL'
    ? games.filter(g => g.status !== 'ARCHIVED')
    : games.filter(g => g.status === filter);

  useEffect(() => {
    api.get<{ id: string; name: string; is_active?: number | boolean }[]>(`/rooms/${room.roomId}/tournaments`)
      .then(data => setTournaments(data))
      .catch(() => {});
  }, [room.roomId]);

  const showMsg = (text: string, type: 'success' | 'error' | 'info') => toast(text, type);

  // --- iScored link check (v2.123.2) ---

  const runLinkCheck = async () => {
    setLinkChecking(true);
    try {
      const res = await api.get<LinkCheckResult>(`/rooms/${room.roomId}/admin/game-states/iscored-link-check`);
      const map: Record<string, boolean> = {};
      for (const g of res.games) map[g.gameId] = g.present;
      setLinkCheck(map);
      showMsg(
        res.missingCount === 0
          ? `All ${res.games.length} iScored link${res.games.length === 1 ? '' : 's'} are healthy`
          : `${res.missingCount} game${res.missingCount === 1 ? '' : 's'} missing on iScored. Use Re-create on iScored in the list to repair.`,
        res.missingCount === 0 ? 'success' : 'info',
      );
    } catch (err) {
      showMsg((err as Error).message || 'Link check failed', 'error');
    } finally {
      setLinkChecking(false);
    }
  };

  // --- iScored reconcile ---

  const openReconcile = async () => {
    setReconcile({ loading: true, plan: null, selected: new Set(), running: false });
    try {
      const plan = await api.get<ReconcilePlan>(`/rooms/${room.roomId}/admin/game-states/iscored-reconcile`);
      // Pre-select orphans (safe deletes); unmanaged stay unchecked (opt-in).
      // Closed while the list was loading: it stays closed.
      setReconcile(r => (r ? { loading: false, plan, selected: new Set(plan.orphans.map(e => e.id)), running: false } : r));
    } catch (err) {
      setReconcile(null);
      showMsg((err as Error).message || 'Failed to load the iScored game list', 'error');
    }
  };

  const toggleReconcile = (id: string) => {
    setReconcile(r => {
      if (!r) return r;
      const selected = new Set(r.selected);
      if (selected.has(id)) selected.delete(id); else selected.add(id);
      return { ...r, selected };
    });
  };

  const runReconcile = async () => {
    const gameIds = reconcile ? [...reconcile.selected] : [];
    if (gameIds.length === 0) return;
    setReconcile(r => (r ? { ...r, running: true } : r));
    try {
      const res = await api.post<{ deletedCount: number }>(
        `/rooms/${room.roomId}/admin/game-states/iscored-reconcile`,
        { gameIds },
      );
      showMsg(`Reconcile: deleted ${res.deletedCount} of ${gameIds.length} from iScored`, 'success');
      setReconcile(null);
      await fetchGames();
    } catch (err) {
      showMsg((err as Error).message || 'Reconcile failed', 'error');
      setReconcile(r => (r ? { ...r, running: false } : r));
    }
  };

  // --- Actions ---

  const changeStatus = (game: GameState, newStatus: string) => {
    const options = [
      { label: 'Sync to iScored', key: 'syncIScored', checked: !!game.iscored_id },
    ];
    setConfirmAction({
      title: `Change Status: ${game.name}`,
      description: `${game.status} \u2192 ${newStatus}`,
      options: game.iscored_id ? options : undefined,
      onConfirm: async (optionValues) => {
        const syncIScored = game.iscored_id ? (optionValues?.syncIScored ?? false) : false;
        setActionLoading(game.id);
        try {
          await api.patch(`/rooms/${room.roomId}/admin/game-states/${game.id}/status`, {
            status: newStatus,
            syncIScored,
            confirm: true,
          });
          showMsg(`${game.name}: ${game.status} \u2192 ${newStatus}`, 'success');
          await fetchGames();
        } catch (err) {
          showMsg((err as Error).message || 'Failed', 'error');
        } finally {
          setActionLoading(null);
        }
      },
    });
  };

  /** A6: let a queued pick on hold play once before its cooldown ends. */
  const allowOnce = (game: GameState) => {
    setConfirmAction({
      title: `Allow once: ${game.name}`,
      description: `${game.picker_name || 'The player'} may play this in ${game.tournament_name} once before its cooldown ends. It plays at their next turn, or at once if they hold an open pick now. The game that is running is not touched.`,
      onConfirm: async () => {
        setActionLoading(game.id);
        try {
          const res = await api.post<{ started: boolean }>(`/rooms/${room.roomId}/admin/queued-picks/${game.id}/allow-once`, {});
          showMsg(res.started ? `${game.name} is live now` : `${game.name} is allowed once and plays at their next turn`, 'success');
          await fetchGames();
        } catch (err) {
          showMsg(err instanceof Error ? err.message : 'Failed', 'error');
        } finally {
          setActionLoading(null);
        }
      },
    });
  };

  const clearPicker = (game: GameState) => {
    setConfirmAction({
      title: `Clear Picker: ${game.name}`,
      description: `Cancel the ${game.picker_type} pick timer for this game slot. The timeout will stop.`,
      onConfirm: async () => {
        setActionLoading(game.id);
        try {
          await api.patch(`/rooms/${room.roomId}/admin/game-states/${game.id}/clear-picker`, { confirm: true });
          showMsg(`Picker cleared for ${game.name}`, 'success');
          await fetchGames();
        } catch (err) {
          showMsg((err as Error).message || 'Failed', 'error');
        } finally {
          setActionLoading(null);
        }
      },
    });
  };

  const deleteGame = (game: GameState) => {
    const isActive = game.status === 'ACTIVE';
    const options = game.iscored_id
      ? [{ label: 'Also delete from iScored', key: 'deleteFromIScored', checked: false }]
      : undefined;
    setConfirmAction({
      title: `Delete: ${game.name}`,
      description: isActive
        ? `"${game.name}" is currently ACTIVE. Deleting it removes the live game mid-round and orphans its scores. For a normal end-of-round, use Deactivate on the Tournaments page instead. This cannot be undone.`
        : `This will permanently remove this game entry and all its submissions. This cannot be undone.`,
      danger: true,
      options,
      onConfirm: async (optionValues) => {
        const deleteFromIScored = game.iscored_id ? (optionValues?.deleteFromIScored ?? false) : false;
        setActionLoading(game.id);
        try {
          await api.delete(`/rooms/${room.roomId}/admin/game-states/${game.id}`, {
            deleteFromIScored,
            confirm: true,
            force: isActive,
          });
          showMsg(`Deleted: ${game.name}`, 'success');
          await fetchGames();
        } catch (err) {
          showMsg((err as Error).message || 'Failed', 'error');
        } finally {
          setActionLoading(null);
        }
      },
    });
  };

  const syncIScored = (game: GameState, action: string) => {
    setConfirmAction({
      title: `iScored: ${action} - ${game.name}`,
      description: `This will ${action} the game on iScored.`,
      onConfirm: async () => {
        setActionLoading(game.id);
        try {
          await api.post(`/rooms/${room.roomId}/admin/game-states/${game.id}/sync-iscored`, { action });
          showMsg(`iScored ${action}: ${game.name}`, 'success');
          await fetchGames();
        } catch (err) {
          showMsg((err as Error).message || 'Failed', 'error');
        } finally {
          setActionLoading(null);
        }
      },
    });
  };

  // Repair a broken (or absent) iScored link. Replaces the old bare 'create'
  // button: 'recreate' refuses to duplicate a game that IS still on iScored,
  // and it puts the Arcaid scores back, which 'create' never did.
  const recreateOnIScored = (game: GameState) => {
    setConfirmAction({
      title: `Re-create on iScored: ${game.name}`,
      description:
        `This creates a NEW entry for "${game.name}" on iScored and points Arcaid at it.\n\n`
        + `• The game gets a new iScored ID (the old one${game.iscored_id ? ` — ${game.iscored_id} — ` : ' '}is gone).\n`
        + `• Existing Arcaid scores are replayed as one best per player.\n`
        + `• Score dates on iScored become now — the Arcaid dates are unchanged.\n\n`
        + `If the game still exists on iScored this is refused, so it can never make a duplicate.`,
      onConfirm: async () => {
        setActionLoading(game.id);
        try {
          const res = await api.post<{ newId: string; scoresSubmitted: number; scoresRejected: number }>(
            `/rooms/${room.roomId}/admin/game-states/${game.id}/sync-iscored`,
            { action: 'recreate' },
          );
          showMsg(
            `${game.name}: re-created on iScored (${res.newId}) — ${res.scoresSubmitted} score(s) replayed`
            + (res.scoresRejected ? `, ${res.scoresRejected} rejected` : ''),
            'success',
          );
          setLinkCheck(lc => (lc ? { ...lc, [game.id]: true } : lc));
          await fetchGames();
        } catch (err) {
          showMsg((err as Error).message || 'Failed', 'error');
        } finally {
          setActionLoading(null);
        }
      },
    });
  };

  const forceMaintenance = (tournamentId: string, name: string) => {
    setConfirmAction({
      title: `Force Maintenance: ${name}`,
      description: `This will trigger the full maintenance cycle for this tournament (lock, scrape, rotate). Are you sure?`,
      danger: true,
      onConfirm: async () => {
        try {
          // The endpoint now AWAITS the run and returns the real outcome (S10),
          // so report it directly instead of an optimistic "triggered" + a blind
          // 3s refetch that never reflected whether maintenance actually finished.
          const res = await api.post<{ outcome?: string; summary?: string; message?: string }>(
            `/rooms/${room.roomId}/admin/game-states/force-maintenance`,
            { tournamentId },
          );
          showMsg(res.summary || res.message || `Maintenance complete for ${name}`, res.outcome === 'error' ? 'error' : 'success');
          await fetchGames();
        } catch (err) {
          showMsg((err as Error).message || 'Maintenance failed', 'error');
        }
      },
    });
  };

  const cleanPhantoms = () => {
    const phantoms = games.filter(g => g.name === '[Pending Pick]' || (g.status === 'QUEUED' && !g.name));
    if (phantoms.length === 0) {
      showMsg('No phantom entries found', 'success');
      return;
    }
    setConfirmAction({
      title: `Clean ${phantoms.length} Phantom Entries`,
      description: `Found ${phantoms.length} [Pending Pick] or empty QUEUED entries. Delete them all?`,
      danger: true,
      onConfirm: async () => {
        let deleted = 0;
        for (const p of phantoms) {
          try {
            await api.delete(`/rooms/${room.roomId}/admin/game-states/${p.id}`, { confirm: true, deleteFromIScored: false });
            deleted++;
          } catch { /* skip one that fails: the count reports only the deleted */ }
        }
        showMsg(`Deleted ${deleted} phantom entries`, 'success');
        await fetchGames();
      },
    });
  };

  const sub = 'Every game in the room and where it stands. For putting right a rotation that went wrong.';
  if (loading) {
    return (
      <PageShell width="admin">
        <PageTitle title="Game States" sub={sub} />
        <div className="mt-6"><SkeletonRows count={6} label="Loading game states" /></div>
      </PageShell>
    );
  }

  const phantomCount = games.filter(g => g.name === '[Pending Pick]').length;

  return (
    <PageShell width="admin">
      <PageTitle
        title="Game States"
        sub={sub}
        actions={<Button variant="secondary" size="sm" onClick={() => { setLoading(true); fetchGames(); }}>Refresh</Button>}
      />
      <PageShell width="admin" jump={JUMP} className="mt-6">
        <PanelGroup id="states-games" tone="cyan" title="Games" sub="Change a game's state only when the rotation did not do it for you.">
          <GamesToIdentify roomId={room.roomId} />
          <Panel wide title={`Games (${displayedGames.length})`}>
            <div className="mb-4 flex flex-wrap gap-2" role="group" aria-label="Show">
              {FILTERS.map(f => {
                const count = f === 'ALL'
                  ? games.filter(g => g.status !== 'ARCHIVED').length
                  : games.filter(g => g.status === f).length;
                return (
                  <button key={f} type="button" onClick={() => setFilter(f)} aria-pressed={filter === f} className={chipClass(filter === f)}>
                    {f === 'ALL' ? 'All but archived' : STATUS_BADGES[f].label} ({count})
                  </button>
                );
              })}
            </div>

            {phantomCount > 0 && (
              <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded bg-neon-amber/10 px-3 py-2">
                <p className="min-w-0 text-sm text-neon-amber">
                  {phantomCount === 1 ? 'One slot is' : `${phantomCount} slots are`} held for a pick that has not been made. Remove {phantomCount === 1 ? 'it' : 'them'} only if nobody is about to pick.
                </p>
                <Button variant="danger" size="sm" className="shrink-0" onClick={cleanPhantoms}>
                  Clean {phantomCount} Phantom{phantomCount > 1 ? 's' : ''}
                </Button>
              </div>
            )}

            {displayedGames.length === 0 ? (
              <p className="text-sm text-muted">{filter === 'ALL' ? 'No games yet.' : 'No games in this state.'}</p>
            ) : (
              <ul className="m-0 list-none space-y-2 p-0" aria-label="Games">
                {displayedGames.map(game => {
                  const badge = STATUS_BADGES[game.status] || STATUS_BADGES.COMPLETED;
                  const isPhantom = game.name === '[Pending Pick]';
                  const busy = actionLoading === game.id;
                  // Only rows the check actually covered can be "missing":
                  // an id absent from the map was never looked at.
                  const linkMissing = !!game.iscored_id && linkCheck != null && linkCheck[game.id] === false;
                  const act = (label: string, onClick: () => void, title = label) => (
                    <Button variant="secondary" size="xs" title={title} disabled={busy} onClick={onClick}>{label}</Button>
                  );

                  return (
                    <li key={game.id} className="flex min-w-0 flex-col gap-3 rounded bg-raised/60 px-3 py-3 2xl:flex-row 2xl:items-center 2xl:justify-between">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className={`text-sm font-semibold wrap-anywhere ${isPhantom ? 'italic text-muted' : 'text-primary'}`}>{game.name}</span>
                          <span className={`rounded border px-2 py-0.5 text-xs font-semibold ${badge.color}`}>{badge.label}</span>
                          {linkMissing && (
                            <span className="rounded border border-neon-coral/40 bg-neon-coral/10 px-2 py-0.5 text-xs font-semibold ink-danger">missing on iScored</span>
                          )}
                        </div>
                        {game.status === 'QUEUED' && game.queue_held_at && !isPhantom && (
                          game.cooldown_override_granted_at
                            ? <p className="mt-1 text-[13px] text-neon-green">Allowed once, plays at their next turn</p>
                            : <p className="mt-1 text-[13px] text-neon-amber">On hold for its cooldown</p>
                        )}
                        <div className="mt-1 flex flex-wrap gap-x-4 gap-y-0.5 text-[13px] text-muted">
                          <span className="min-w-0 wrap-anywhere">{game.tournament_name || 'No tournament'}</span>
                          {game.queue_order != null && game.status === 'QUEUED' && !isPhantom && <span>Place in the queue: {game.queue_order}</span>}
                          {game.status === 'ACTIVE' && game.start_date && <span>Started {formatDate(game.start_date, roomTz)}</span>}
                          {game.status === 'COMPLETED' && game.end_date && <span>Ended {formatDate(game.end_date, roomTz)}</span>}
                          {game.picker_discord_id && (
                            <span className="min-w-0 wrap-anywhere">
                              Picker: <span className="text-primary">{nameOrPlayer(game.picker_name, game.picker_discord_id)}</span>
                              {game.picker_type && ` (${PICKER_LABEL[game.picker_type] ?? game.picker_type.toLowerCase()})`}
                              {game.reminder_count > 0 && `, reminded ${game.reminder_count === 1 ? 'once' : `${game.reminder_count} times`}`}
                            </span>
                          )}
                          {game.status !== 'ACTIVE' && game.status !== 'COMPLETED' && game.picker_designated_at && (
                            <span>Asked to pick {formatDate(game.picker_designated_at, roomTz)}</span>
                          )}
                          <span className="min-w-0 wrap-anywhere">iScored: {game.iscored_id ?? 'not linked'}</span>
                        </div>
                        {/* A SCHEDULED row is a Live Event round: forcing it ACTIVE here would open
                            a round whose WINDOW has not started, and the submission gate would then
                            refuse every score. Rounds are started from the event's Rounds panel,
                            which moves the window with them. */}
                        {game.status === 'SCHEDULED' && (
                          <p className="mt-1 text-[13px] text-muted">An event round. Start or end it from Rounds on the Tournaments page.</p>
                        )}
                      </div>
                      <div className="flex flex-wrap gap-2 2xl:max-w-[50%] 2xl:shrink-0 2xl:justify-end" role="group" aria-label={`Actions for ${game.name}`}>
                        {game.status !== 'ACTIVE' && game.status !== 'SCHEDULED' && !isPhantom && act('Force Active', () => changeStatus(game, 'ACTIVE'))}
                        {game.status === 'ACTIVE' && act('Force Complete', () => changeStatus(game, 'COMPLETED'))}
                        {/* A6 */}
                        {game.status === 'QUEUED' && game.queue_held_at && !game.cooldown_override_granted_at
                          && !!game.cooldown_overrides_enabled && game.picker_discord_id && !isPhantom
                          && act('Allow once', () => allowOnce(game))}
                        {game.picker_discord_id && act('Clear Picker', () => clearPicker(game))}
                        {game.iscored_id && (game.status === 'ACTIVE'
                          ? act('Lock on iScored', () => syncIScored(game, 'lock'))
                          : act('Unlock on iScored', () => syncIScored(game, 'unlock')))}
                        {game.iscored_id && act('Hide on iScored', () => syncIScored(game, 'hide'))}
                        {/* Repair / create. Both go through 'recreate': it refuses to duplicate a
                            game still on iScored and replays the Arcaid scores, which 'create' did not. */}
                        {!isPhantom && (!game.iscored_id || linkMissing)
                          && act(linkMissing ? 'Re-create on iScored' : 'Create on iScored', () => recreateOnIScored(game))}
                        <Button variant="danger" size="xs" disabled={busy} onClick={() => deleteGame(game)}>Delete</Button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </Panel>
        </PanelGroup>

        <PanelGroup id="states-rotation" tone="pink" title="Rotation" sub="What the rotation did, and how to step in.">
          {tournaments.length > 0 && (
            <Panel wide title="Force Maintenance">
              <p className="mb-4 text-sm text-muted">
                Ends the running game now, reads its scores and starts the next one, as if the schedule had come round.
              </p>
              <div className="flex flex-wrap gap-2">
                {tournaments.map(t => (
                  <Button key={t.id} variant="secondary" size="sm" onClick={() => forceMaintenance(t.id, t.name)}>{t.name}</Button>
                ))}
              </div>
            </Panel>
          )}
          {/* Pick on behalf of a player (v2.121.0) */}
          <AdminPickOnBehalf
            roomId={room.roomId}
            tournaments={tournaments.filter(t => t.is_active !== 0 && t.is_active !== false).map(t => ({ id: t.id, name: t.name }))}
          />
          {/* Rotation log (v2.146.0): who or what picked what, and what triggered it. */}
          <RotationLogPanel
            roomId={room.roomId}
            roomTimezone={roomTz}
            tournaments={tournaments.map(t => ({ id: t.id, name: t.name }))}
          />
        </PanelGroup>

        <PanelGroup id="states-iscored" tone="violet" title="iScored" sub="Only for a room that sends its games to iScored.">
          <Panel title="Links">
            <p className="mb-4 text-sm text-muted">
              Looks for every linked game on iScored. One that is gone is marked in the list above, with a button to make it again.
            </p>
            <Button variant="secondary" size="sm" onClick={runLinkCheck} disabled={linkChecking}>
              {linkChecking ? 'Checking...' : 'Check iScored links'}
            </Button>
          </Panel>
          <Panel title="Leftover games">
            <p className="mb-4 text-sm text-muted">
              Finds games on your iScored that Arcaid has not linked, and deletes the ones you tick, with their scores. iScored has no undo.
            </p>
            <Button variant="danger" size="sm" onClick={openReconcile}>Reconcile iScored</Button>
          </Panel>
        </PanelGroup>
      </PageShell>

      {/* Confirm Modal */}
      {confirmAction && (
        <ConfirmModal
          title={confirmAction.title}
          description={confirmAction.description}
          danger={confirmAction.danger}
          options={confirmAction.options}
          onConfirm={async (optionValues) => {
            setConfirmAction(null);
            await confirmAction.onConfirm(optionValues);
          }}
          onCancel={() => setConfirmAction(null)}
        />
      )}

      {/* iScored Reconcile Modal */}
      {reconcile && (
        <ReconcileModal
          state={reconcile}
          onToggle={toggleReconcile}
          onRun={runReconcile}
          onCancel={() => setReconcile(null)}
        />
      )}
    </PageShell>
  );
}

// iScored reconcile modal — keep/orphan/not-linked buckets with per-row delete
// opt-in. Reconcile DELETES iScored boards and iScored has no undo, so the
// dialog warns up front, names every not-linked board (a room converting from
// iScored sees its live boards here), states by name what Delete will remove,
// and asks a second time, naming them again.
function ReconcileModal({ state, onToggle, onRun, onCancel }: {
  state: { loading: boolean; plan: ReconcilePlan | null; selected: Set<string>; running: boolean };
  onToggle: (id: string) => void;
  onRun: () => void;
  onCancel: () => void;
}) {
  const { loading, plan, selected, running } = state;
  const [confirming, setConfirming] = useState(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const toDelete = plan ? [...plan.orphans, ...plan.unmanaged].filter(e => selected.has(e.id)) : [];
  const toggle = (id: string) => { setConfirming(false); onToggle(id); };
  const row = (e: ReconcileEntry, kind: 'orphan' | 'unmanaged') => (
    <label key={e.id} className="flex flex-wrap items-start gap-x-2 py-1.5 px-2 rounded hover:bg-white/5 cursor-pointer text-sm">
      <input type="checkbox" checked={selected.has(e.id)} onChange={() => toggle(e.id)} className="accent-neon-coral mt-1" disabled={running} />
      <span className="text-primary flex-1 min-w-40 break-words">{iscoredGameLabel(e)}</span>
      {e.tags.length > 0 && <span className="text-xs text-muted shrink-0 mt-1">{e.tags.join(', ')}</span>}
      <span className="text-xs text-muted shrink-0 mt-1">{kind === 'orphan' ? `Arcaid: ${e.localStatuses.join('/').toLowerCase()}` : 'not linked'}</span>
    </label>
  );
  const candidates = plan ? plan.orphans.length + plan.unmanaged.length : 0;
  return (
    <Dialog
      open
      onOpenChange={next => { if (!next && !running) onCancel(); }}
      tone="red"
      label="iScored"
      title="Reconcile iScored"
      size="md"
      initialFocusRef={cancelRef}
      footer={(
        <>
          <Button ref={cancelRef} variant="secondary" onClick={onCancel} disabled={running}>Cancel</Button>
          {plan && (
            <Button variant="danger" onClick={() => setConfirming(true)} disabled={running || toDelete.length === 0}>
              {`Delete ${toDelete.length} from iScored…`}
            </Button>
          )}
        </>
      )}
    >
      {loading ? (
        <p className="text-sm text-muted py-4">Checking which of your iScored games Arcaid has linked…</p>
      ) : !plan ? (
        <p className="text-sm ink-danger py-4">Could not load the iScored game list.</p>
      ) : (
        <>
          {candidates > 0 && (
            <div role="alert" className="flex gap-2 rounded-md border border-neon-coral/50 bg-neon-coral/10 p-3 mb-3 text-sm ink-danger">
              <AlertTriangle size={18} className="shrink-0 mt-0.5" />
              <div className="space-y-1">
                <p className="font-bold">This deletes games from your iScored room.</p>
                <p>
                  Every game on your iScored that Arcaid has not linked is listed below and can be deleted, along
                  with every score on it. iScored has no undo.
                </p>
              </div>
            </div>
          )}
          {plan.unmanaged.length > 0 && (
            <div className="rounded-md border border-neon-amber/50 bg-neon-amber/10 p-3 mb-3 text-sm text-neon-amber">
              <p className="font-bold mb-1">
                Not linked to Arcaid: {joinGameNames(plan.unmanaged.map(iscoredGameLabel))}.
              </p>
              <p>
                {plan.unmanaged.length === 1 ? 'This may be a board' : 'These may be boards'} you made on iScored
                yourself, or a tournament you still run there. Leave {plan.unmanaged.length === 1 ? 'it' : 'them'} unticked
                unless you are sure.
              </p>
            </div>
          )}
          <p className="text-xs text-muted mb-3">
            {plan.keep.length + candidates} on iScored ·{' '}
            <span className="text-neon-green">{plan.keep.length} linked (kept)</span> ·{' '}
            <span className="ink-danger">{plan.orphans.length} finished in Arcaid</span> ·{' '}
            <span className="text-neon-amber">{plan.unmanaged.length} not linked</span>
          </p>
          <div className="space-y-3">
            {plan.orphans.length > 0 && (
              <div>
                <div className="text-xs uppercase tracking-wider ink-danger mb-1">Finished in Arcaid, still on iScored</div>
                {plan.orphans.map(e => row(e, 'orphan'))}
              </div>
            )}
            {plan.unmanaged.length > 0 && (
              <div>
                <div className="text-xs uppercase tracking-wider text-neon-amber mb-1">Not linked to Arcaid (tick only if you are sure)</div>
                {plan.unmanaged.map(e => row(e, 'unmanaged'))}
              </div>
            )}
            {candidates === 0 && (
              <p className="text-sm text-neon-green py-4">Nothing to clean up — every game on your iScored is linked to Arcaid.</p>
            )}
          </div>
          {candidates > 0 && (
            <p className={`text-sm mt-3 ${toDelete.length > 0 ? 'ink-danger font-bold' : 'text-muted'}`}>
              {deletionSentence(toDelete)}
            </p>
          )}
        </>
      )}
      {/* The second question, inside this dialog so base-ui nests it. */}
      <ConfirmDialog
        open={confirming && toDelete.length > 0}
        title={`Permanently delete ${toDelete.length === 1 ? 'this game' : `these ${toDelete.length} games`} from iScored?`}
        message={deletionSentence(toDelete)}
        confirmLabel={running ? 'Deleting…' : `Yes, delete ${toDelete.length === 1 ? 'it' : `all ${toDelete.length}`}`}
        busy={running}
        onConfirm={onRun}
        onCancel={() => { if (!running) setConfirming(false); }}
      />
    </Dialog>
  );
}

// Confirm modal with optional checkboxes
function ConfirmModal({ title, description, danger, options, onConfirm, onCancel }: {
  title: string;
  description: string;
  danger?: boolean;
  options?: { label: string; key: string; checked: boolean }[];
  onConfirm: (optionValues?: Record<string, boolean>) => void;
  onCancel: () => void;
}) {
  // The modal owns checkbox state — `options` only seeds the initial values.
  // Pre-fix, onChange mutated `opt.checked` directly with no state update:
  // React re-rendered from the (unchanged) prop and snapped the checkbox back
  // unchecked, while the mutation silently changed the value the confirm
  // handlers read on submit. The box never visibly checked, and worse, its
  // value could drift from what the label showed.
  const [optionValues, setOptionValues] = useState<Record<string, boolean>>(
    () => Object.fromEntries((options ?? []).map(o => [o.key, o.checked])),
  );
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <Dialog
      open
      onOpenChange={next => { if (!next) onCancel(); }}
      tone={danger ? 'red' : 'cyan'}
      label="Confirm"
      title={title}
      // whitespace-pre-line so a multi-line description (the re-create
      // explainer's bullet list) keeps its line breaks.
      description={<span className="whitespace-pre-line">{description}</span>}
      initialFocusRef={cancelRef}
      footer={(
        <>
          <Button ref={cancelRef} variant="secondary" onClick={onCancel}>Cancel</Button>
          <Button variant={danger ? 'danger' : 'primary'} onClick={() => onConfirm(optionValues)}>Confirm</Button>
        </>
      )}
    >
      {options && options.length > 0 && options.map(opt => (
        <label key={opt.key} className="flex min-h-11 cursor-pointer items-center gap-3 text-sm text-primary">
          <input
            type="checkbox"
            checked={optionValues[opt.key] ?? false}
            onChange={e => setOptionValues(v => ({ ...v, [opt.key]: e.target.checked }))}
            className="h-5 w-5 shrink-0 accent-neon-cyan"
          />
          {opt.label}
        </label>
      ))}
    </Dialog>
  );
}
