import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { useRoom } from '../contexts/RoomContext';
import { useRoomTimezone } from '../hooks/useRoomTimezone';
import { useDepsChanged } from '../hooks/useDepsChanged';
import { formatInZone } from '../lib/timezone';
import NeonCard from '../components/NeonCard';
import NeonButton from '../components/NeonButton';
import LoadingState from '../components/LoadingState';
import GamesToIdentify from '../components/GamesToIdentify';
import AdminPickOnBehalf from '../components/AdminPickOnBehalf';
import RotationLogPanel from '../components/RotationLogPanel';
import { deletionSentence, iscoredGameLabel, joinGameNames } from '../lib/iscoredReconcile';
import { AlertTriangle, Trash2, XCircle, RefreshCw, Play, Lock, EyeOff, Plus, Zap, Recycle, Link2Off, TicketCheck } from 'lucide-react';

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

const STATUS_BADGES: Record<string, { color: string }> = {
  ACTIVE:    { color: 'bg-neon-green/20 text-neon-green border-neon-green/30' },
  // v2.135.0 (ADR 0017) — a pre-created Live Event round. Distinct from QUEUED:
  // it is not in anyone's pick queue and the engine, not a player, opens it.
  SCHEDULED: { color: 'bg-neon-cyan/20 text-neon-cyan border-neon-cyan/30' },
  QUEUED:    { color: 'bg-neon-amber/20 text-neon-amber border-neon-amber/30' },
  COMPLETED: { color: 'bg-muted/20 text-muted border-border' },
  ARCHIVED:  { color: 'bg-faint/15 text-faint border-faint/30' },
};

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
  const [message, setMessage] = useState<{ text: string; type: 'success' | 'error' } | null>(null);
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
    .catch(() => setMessage({ text: 'Failed to load games', type: 'error' }))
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

  const showMsg = (text: string, type: 'success' | 'error') => {
    setMessage({ text, type });
    setTimeout(() => setMessage(null), 4000);
  };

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
          : `${res.missingCount} game${res.missingCount === 1 ? '' : 's'} missing on iScored — use Re-create to repair`,
        res.missingCount === 0 ? 'success' : 'error',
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
      setReconcile({ loading: false, plan, selected: new Set(plan.orphans.map(e => e.id)), running: false });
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
        ? `⚠ "${game.name}" is currently ACTIVE. Deleting it removes the live game mid-round and orphans its scores. For a normal end-of-round, use Deactivate on the Tournaments page instead. This cannot be undone.`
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

  if (loading) return <LoadingState message="Loading game states..." />;

  const phantomCount = games.filter(g => g.name === '[Pending Pick]').length;

  return (
    <div>
      <div className="flex items-center justify-between mb-6 flex-wrap gap-3">
        <h1 className="font-display text-2xl font-bold text-primary">Game States</h1>
        <div className="flex gap-2 flex-wrap">
          {phantomCount > 0 && (
            <button
              onClick={cleanPhantoms}
              className="flex items-center gap-1.5 text-xs px-3 py-1.5 rounded border border-neon-amber/40 text-neon-amber bg-neon-amber/10 hover:bg-neon-amber/20 transition-colors cursor-pointer"
            >
              <AlertTriangle size={14} />
              Clean {phantomCount} Phantom{phantomCount > 1 ? 's' : ''}
            </button>
          )}
          <button
            onClick={runLinkCheck}
            disabled={linkChecking}
            title="Check every iScored link in this room and flag games whose iScored entry is gone"
            className="flex items-center gap-1.5 text-xs px-3 py-1.5 rounded border border-neon-cyan/40 text-neon-cyan bg-neon-cyan/10 hover:bg-neon-cyan/20 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-wait"
          >
            <Link2Off size={14} />
            {linkChecking ? 'Checking...' : 'Check iScored links'}
          </button>
          <button
            onClick={openReconcile}
            title="Find games on your iScored that Arcaid has not linked, and DELETE the ones you tick (with their scores). iScored has no undo."
            className="flex items-center gap-1.5 text-xs px-3 py-1.5 rounded border border-neon-purple/40 text-neon-purple bg-neon-purple/10 hover:bg-neon-purple/20 transition-colors cursor-pointer"
          >
            <Recycle size={14} />
            Reconcile iScored
          </button>
          <button
            onClick={() => { setLoading(true); fetchGames(); }}
            className="flex items-center gap-1.5 text-xs px-3 py-1.5 rounded border border-border text-muted hover:text-primary hover:border-neon-cyan/40 transition-colors cursor-pointer"
          >
            <RefreshCw size={14} />
            Refresh
          </button>
        </div>
      </div>

      {/* Message toast */}
      {message && (
        <div className={`mb-4 px-4 py-2 rounded text-sm ${message.type === 'success' ? 'bg-neon-green/10 text-neon-green border border-neon-green/30' : 'bg-red-500/10 text-red-400 border border-red-500/30'}`}>
          {message.text}
        </div>
      )}

      {/* Filter bar */}
      <div className="flex gap-2 mb-4 flex-wrap">
        {(['ALL', 'ACTIVE', 'SCHEDULED', 'QUEUED', 'COMPLETED', 'ARCHIVED'] as StatusFilter[]).map(f => {
          const count = f === 'ALL'
            ? games.filter(g => g.status !== 'ARCHIVED').length
            : games.filter(g => g.status === f).length;
          return (
            <button
              key={f}
              onClick={() => setFilter(f)}
              className={`text-xs px-3 py-1.5 rounded border transition-colors cursor-pointer ${
                filter === f
                  ? 'border-neon-cyan text-neon-cyan bg-neon-cyan/10'
                  : 'border-border text-muted hover:border-neon-cyan/40'
              }`}
            >
              {f} ({count})
            </button>
          );
        })}
      </div>

      {/* Force Maintenance */}
      {tournaments.length > 0 && (
        <NeonCard className="mb-4">
          <div className="flex items-center gap-3 flex-wrap">
            <span className="text-xs text-muted font-display uppercase tracking-wider">Force Maintenance:</span>
            {tournaments.map(t => (
              <button
                key={t.id}
                onClick={() => forceMaintenance(t.id, t.name)}
                className="flex items-center gap-1 text-xs px-3 py-1.5 rounded border border-neon-purple/40 text-neon-purple bg-neon-purple/10 hover:bg-neon-purple/20 transition-colors cursor-pointer"
              >
                <Zap size={12} />
                {t.name}
              </button>
            ))}
          </div>
        </NeonCard>
      )}

      <GamesToIdentify roomId={room.roomId} />

      {/* Pick on behalf of a player (v2.121.0) */}
      <AdminPickOnBehalf
        roomId={room.roomId}
        tournaments={tournaments.filter(t => t.is_active !== 0 && t.is_active !== false).map(t => ({ id: t.id, name: t.name }))}
      />

      {/* Rotation log (v2.146.0) — who or what picked what, and what triggered
          it. Sits under the maintenance controls because that is where an
          admin lands when a rotation did something they did not expect. */}
      <RotationLogPanel
        roomId={room.roomId}
        roomTimezone={roomTz}
        tournaments={tournaments.map(t => ({ id: t.id, name: t.name }))}
      />

      {/* Games table */}
      <NeonCard>
        {displayedGames.length === 0 ? (
          <p className="text-muted text-sm py-8 text-center">No games found.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border/50 text-xs text-faint font-display uppercase tracking-wider">
                  <th className="text-left py-2 px-2">Status</th>
                  <th className="text-left py-2 px-2">Game</th>
                  <th className="text-left py-2 px-2">Tournament</th>
                  <th className="text-left py-2 px-2">iScored</th>
                  <th className="text-left py-2 px-2">Picker</th>
                  <th className="text-left py-2 px-2">Date</th>
                  <th className="text-right py-2 px-2">Actions</th>
                </tr>
              </thead>
              <tbody>
                {displayedGames.map(game => {
                  const badge = STATUS_BADGES[game.status] || STATUS_BADGES.COMPLETED;
                  const isPhantom = game.name === '[Pending Pick]';
                  const isLoading = actionLoading === game.id;
                  // Only rows the check actually covered can be "missing":
                  // an id absent from the map was never looked at.
                  const linkMissing = !!game.iscored_id && linkCheck != null && linkCheck[game.id] === false;

                  return (
                    <tr
                      key={game.id}
                      className={`border-b border-border/20 hover:bg-raised/50 transition-colors ${isPhantom ? 'opacity-60' : ''} ${isLoading ? 'opacity-50' : ''}`}
                    >
                      {/* Status */}
                      <td className="py-2.5 px-2">
                        <span className={`text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded border ${badge.color}`}>
                          {game.status}
                        </span>
                      </td>

                      {/* Name */}
                      <td className="py-2.5 px-2">
                        <span className={`text-primary ${isPhantom ? 'italic text-faint' : ''}`}>
                          {game.name}
                        </span>
                        {game.queue_order != null && game.status === 'QUEUED' && !isPhantom && (
                          <span className="text-faint text-xs ml-1.5">#{game.queue_order}</span>
                        )}
                        {game.status === 'QUEUED' && game.queue_held_at && !isPhantom && (
                          game.cooldown_override_granted_at
                            ? <span className="block text-xs text-neon-green">Allowed once, plays at their next turn</span>
                            : <span className="block text-xs text-neon-amber">On hold for its cooldown</span>
                        )}
                      </td>

                      {/* Tournament */}
                      <td className="py-2.5 px-2 text-muted text-xs">{game.tournament_name}</td>

                      {/* iScored */}
                      <td className="py-2.5 px-2">
                        {game.iscored_id ? (
                          <span className={`text-xs font-mono ${linkMissing ? 'text-red-400 line-through' : 'text-neon-cyan'}`}>
                            {game.iscored_id.slice(0, 8)}...
                          </span>
                        ) : (
                          <span className="text-xs text-faint">none</span>
                        )}
                        {linkMissing && (
                          <span className="ml-1.5 text-[10px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded border bg-red-500/15 text-red-400 border-red-500/40 whitespace-nowrap">
                            missing on iScored
                          </span>
                        )}
                      </td>

                      {/* Picker */}
                      <td className="py-2.5 px-2">
                        {game.picker_discord_id ? (
                          <div className="flex items-center gap-1 min-w-0">
                            <span className="text-xs text-primary break-words min-w-0" title={game.picker_discord_id}>
                              {game.picker_name || game.picker_discord_id}
                            </span>
                            {game.picker_type && (
                              <span className="text-[10px] text-neon-amber uppercase tracking-wider whitespace-nowrap">{game.picker_type}</span>
                            )}
                            <span className="text-[10px] text-faint whitespace-nowrap" title="Pick reminders sent">({game.reminder_count}r)</span>
                          </div>
                        ) : (
                          <span className="text-faint text-xs">--</span>
                        )}
                      </td>

                      {/* Date */}
                      <td className="py-2.5 px-2 text-xs text-muted">
                        {game.status === 'ACTIVE' ? formatDate(game.start_date, roomTz) :
                         game.status === 'COMPLETED' ? formatDate(game.end_date, roomTz) :
                         formatDate(game.picker_designated_at, roomTz)}
                      </td>

                      {/* Actions */}
                      <td className="py-2.5 px-2">
                        <div className="flex items-center justify-end gap-1 flex-wrap">
                          {/* Status transitions.
                              A SCHEDULED row is a Live Event round, and forcing
                              it ACTIVE here would open a round whose WINDOW has
                              not started — the submission gate would then refuse
                              every score posted to it, which looks like the app
                              is broken. Rounds are started from the event's own
                              Rounds panel, which moves the window with them. */}
                          {game.status !== 'ACTIVE' && game.status !== 'SCHEDULED' && !isPhantom && (
                            <ActionBtn icon={<Play size={13} />} title="Force Active" onClick={() => changeStatus(game, 'ACTIVE')} color="green" />
                          )}
                          {game.status === 'ACTIVE' && (
                            <ActionBtn icon={<Lock size={13} />} title="Force Complete" onClick={() => changeStatus(game, 'COMPLETED')} color="muted" />
                          )}
                          {game.status === 'SCHEDULED' && (
                            <span className="text-xs text-faint mr-1" title="Live Event round — start or end it from the tournament's Rounds panel.">event round</span>
                          )}

                          {/* A6 */}
                          {game.status === 'QUEUED' && game.queue_held_at && !game.cooldown_override_granted_at
                            && !!game.cooldown_overrides_enabled && game.picker_discord_id && !isPhantom && (
                            <ActionBtn icon={<TicketCheck size={13} />} title="Allow once" onClick={() => allowOnce(game)} color="green" />
                          )}

                          {/* Picker */}
                          {game.picker_discord_id && (
                            <ActionBtn icon={<XCircle size={13} />} title="Clear Picker" onClick={() => clearPicker(game)} color="amber" />
                          )}

                          {/* iScored sync */}
                          {game.iscored_id && game.status === 'ACTIVE' && (
                            <ActionBtn icon={<Lock size={13} />} title="Lock on iScored" onClick={() => syncIScored(game, 'lock')} color="muted" />
                          )}
                          {game.iscored_id && game.status !== 'ACTIVE' && (
                            <ActionBtn icon={<Play size={13} />} title="Unlock on iScored" onClick={() => syncIScored(game, 'unlock')} color="cyan" />
                          )}
                          {game.iscored_id && (
                            <ActionBtn icon={<EyeOff size={13} />} title="Hide on iScored" onClick={() => syncIScored(game, 'hide')} color="muted" />
                          )}
                          {/* Repair / create. Both go through 'recreate': it
                              refuses to duplicate a game still on iScored and
                              replays the Arcaid scores, which 'create' did not. */}
                          {!isPhantom && (!game.iscored_id || linkMissing) && (
                            <ActionBtn
                              icon={<Plus size={13} />}
                              title={linkMissing ? 'Re-create on iScored' : 'Create on iScored'}
                              onClick={() => recreateOnIScored(game)}
                              color={linkMissing ? 'amber' : 'cyan'}
                            />
                          )}

                          {/* Delete */}
                          <ActionBtn icon={<Trash2 size={13} />} title="Delete" onClick={() => deleteGame(game)} color="red" />
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </NeonCard>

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
    </div>
  );
}

// Small action button component
function ActionBtn({ icon, title, onClick, color }: { icon: React.ReactNode; title: string; onClick: () => void; color: string }) {
  const colorMap: Record<string, string> = {
    green: 'text-neon-green hover:bg-neon-green/10',
    amber: 'text-neon-amber hover:bg-neon-amber/10',
    cyan: 'text-neon-cyan hover:bg-neon-cyan/10',
    red: 'text-red-400 hover:bg-red-500/10',
    muted: 'text-muted hover:bg-raised',
  };
  return (
    <button
      onClick={onClick}
      title={title}
      aria-label={title}
      className={`p-1.5 rounded transition-colors cursor-pointer ${colorMap[color] || colorMap.muted}`}
    >
      {icon}
    </button>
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
  const toDelete = plan ? [...plan.orphans, ...plan.unmanaged].filter(e => selected.has(e.id)) : [];
  const toggle = (id: string) => { setConfirming(false); onToggle(id); };
  const row = (e: ReconcileEntry, kind: 'orphan' | 'unmanaged') => (
    <label key={e.id} className="flex items-start gap-2 py-1.5 px-2 rounded hover:bg-raised cursor-pointer text-sm">
      <input type="checkbox" checked={selected.has(e.id)} onChange={() => toggle(e.id)} className="accent-red-400 mt-1" disabled={running} />
      <span className="text-primary flex-1 break-words">{iscoredGameLabel(e)}</span>
      {e.tags.length > 0 && <span className="text-[10px] text-muted shrink-0 mt-1">{e.tags.join(', ')}</span>}
      <span className="text-[10px] text-faint shrink-0 mt-1">{kind === 'orphan' ? `Arcaid: ${e.localStatuses.join('/').toLowerCase()}` : 'not linked'}</span>
    </label>
  );
  const candidates = plan ? plan.orphans.length + plan.unmanaged.length : 0;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-deep/80 backdrop-blur-sm" onClick={running ? undefined : onCancel}>
      <div className="bg-surface border border-border rounded-lg shadow-2xl p-6 max-w-lg w-full mx-4 max-h-[85vh] flex flex-col" onClick={e => e.stopPropagation()}>
        <h3 className="font-display font-bold text-primary mb-1">Reconcile iScored</h3>
        {loading ? (
          <p className="text-sm text-muted py-6">Checking which of your iScored games Arcaid has linked…</p>
        ) : !plan ? (
          <p className="text-sm text-red-400 py-6">Could not load the iScored game list.</p>
        ) : (
          <>
            {candidates > 0 && (
              <div role="alert" className="flex gap-2 rounded-md border border-red-500/50 bg-red-500/10 p-3 mb-3 text-sm text-red-400">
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
              <span className="text-red-400">{plan.orphans.length} finished in Arcaid</span> ·{' '}
              <span className="text-neon-amber">{plan.unmanaged.length} not linked</span>
            </p>
            <div className="overflow-y-auto flex-1 -mx-2 px-2 space-y-3">
              {plan.orphans.length > 0 && (
                <div>
                  <div className="text-[10px] uppercase tracking-wider text-red-400 mb-1">Finished in Arcaid, still on iScored</div>
                  {plan.orphans.map(e => row(e, 'orphan'))}
                </div>
              )}
              {plan.unmanaged.length > 0 && (
                <div>
                  <div className="text-[10px] uppercase tracking-wider text-neon-amber mb-1">Not linked to Arcaid (tick only if you are sure)</div>
                  {plan.unmanaged.map(e => row(e, 'unmanaged'))}
                </div>
              )}
              {candidates === 0 && (
                <p className="text-sm text-neon-green py-4">Nothing to clean up — every game on your iScored is linked to Arcaid. 🎉</p>
              )}
            </div>
            {candidates > 0 && (
              <p className={`text-sm mt-3 ${toDelete.length > 0 ? 'text-red-400 font-bold' : 'text-muted'}`}>
                {deletionSentence(toDelete)}
              </p>
            )}
            {confirming && toDelete.length > 0 ? (
              <div className="mt-3 pt-3 border-t border-border">
                <div role="alert" className="rounded-md border border-red-500/60 bg-red-500/15 p-3 text-sm text-red-400 mb-3">
                  Permanently delete {toDelete.length === 1 ? 'this game' : `these ${toDelete.length} games`} from
                  iScored? {deletionSentence(toDelete)}
                </div>
                <div className="flex justify-end gap-2">
                  <button onClick={() => setConfirming(false)} disabled={running} className="text-xs px-3 py-1.5 rounded border border-border text-muted hover:text-primary cursor-pointer disabled:opacity-40">Back</button>
                  <button
                    onClick={onRun}
                    disabled={running}
                    className="text-xs px-3 py-1.5 rounded border border-red-500 text-white bg-red-600 hover:bg-red-700 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    {running ? 'Deleting…' : `Yes, delete ${toDelete.length === 1 ? 'it' : `all ${toDelete.length}`}`}
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex justify-end gap-2 mt-4 pt-3 border-t border-border">
                <button onClick={onCancel} className="text-xs px-3 py-1.5 rounded border border-border text-muted hover:text-primary cursor-pointer">Cancel</button>
                <button
                  onClick={() => setConfirming(true)}
                  disabled={toDelete.length === 0}
                  className="text-xs px-3 py-1.5 rounded border border-red-500/40 text-red-400 bg-red-500/10 hover:bg-red-500/20 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  {`Delete ${toDelete.length} from iScored…`}
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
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
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-deep/80 backdrop-blur-sm" onClick={onCancel}>
      <div className="bg-surface border border-border rounded-lg shadow-2xl p-6 max-w-md w-full mx-4" onClick={e => e.stopPropagation()}>
        <h3 className="font-display font-bold text-primary mb-2">{title}</h3>
        {/* whitespace-pre-line so a multi-line description (the re-create
            explainer's bullet list) keeps its line breaks. */}
        <p className="text-sm text-muted mb-4 whitespace-pre-line">{description}</p>

        {options && options.length > 0 && (
          <div className="space-y-2 mb-4">
            {options.map(opt => (
              <label key={opt.key} className="flex items-center gap-2 text-sm text-muted cursor-pointer">
                <input
                  type="checkbox"
                  checked={optionValues[opt.key] ?? false}
                  onChange={e => setOptionValues(v => ({ ...v, [opt.key]: e.target.checked }))}
                  className="rounded border-border"
                />
                {opt.label}
              </label>
            ))}
          </div>
        )}

        <div className="flex justify-end gap-3">
          <button
            onClick={onCancel}
            className="px-4 py-2 text-sm text-muted hover:text-primary border border-border rounded transition-colors cursor-pointer"
          >
            Cancel
          </button>
          <NeonButton
            onClick={() => onConfirm(optionValues)}
            className={danger ? '!bg-red-500/20 !text-red-400 !border-red-500/40 hover:!bg-red-500/30' : ''}
          >
            Confirm
          </NeonButton>
        </div>
      </div>
    </div>
  );
}
