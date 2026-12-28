import { useEffect, useRef, useState } from 'react';
import { v4 as uuidv4 } from 'uuid';
import { api, getToken } from '../lib/api';
import { useRoom } from '../contexts/RoomContext';
import { useConfirm } from '../hooks/useConfirm';
import { useToast } from '../components/Toast';
import NeonCard from '../components/NeonCard';
import NeonButton from '../components/NeonButton';
import { Dialog } from '../components/parts/Dialog';
import Button from '../components/parts/Button';
import { TextInput } from '../components/parts/Field';
import TournamentBadge from '../components/TournamentBadge';
import DataTable from '../components/DataTable';
import LoadingState from '../components/LoadingState';
import CardStyleEditorSheet from '../components/scoreboard/CardStyleEditorSheet';
import TournamentFormFields from '../components/TournamentForm';
import { useTournamentForm, getPlatformRuleConflicts, defaultFormStateFor } from '../components/tournamentFormState';
import { useRoomTimezone } from '../hooks/useRoomTimezone';
import { toPayload, tournamentToFormState, lockedRoundNumbers, isSeasonTournament, isPollTournament, type Tournament } from '../lib/tournamentFormPayload';
import { getSeasonErrors } from '../lib/seasonForm';
import { getPollErrors } from '../lib/pollForm';
import { deriveEventState, eventStateLabel, eventShapeLabel, currentOrNextRound, formatRelative, roundTableNames } from '../lib/eventDisplay';
import { hasRoundErrors } from '../lib/eventTime';
import EventRoundsPanel from '../components/EventRoundsPanel';
import SeasonPanel from '../components/SeasonPanel';
import IntegrityPanel from '../components/IntegrityPanel';
import RosterPanel from '../components/RosterPanel';
import { getIntegrityErrors } from '../lib/integrityForm';
import { relativeTimeFrom } from '../lib/format';
import { formatInZone } from '../lib/timezone';

export type { Tournament };

type RunInfo = {
  lastRun: { outcome: string; summary: string | null; finishedAt: string } | null;
  nextFireAt: string | null;
};

const formatRunAgo = relativeTimeFrom;

function formatNextFire(iso: string, tz?: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const opts: Intl.DateTimeFormatOptions = { weekday: 'short', hour: '2-digit', minute: '2-digit' };
  // Render in the tournament's configured timezone (+ abbreviation) so this
  // matches the Schedule column instead of the viewer's browser-local tz.
  if (tz) { opts.timeZone = tz; opts.timeZoneName = 'short'; }
  return d.toLocaleString([], opts);
}

function formatCadenceDisplay(cadenceJson: string): string {
  try {
    const c = JSON.parse(cadenceJson);
    const cron = c.cron || '';
    const parts = cron.split(' ');
    if (parts.length !== 5) return cron;
    const min = parts[0]; const hr = parts[1]; const dom = parts[2]; const dow = parts[4];
    const time = `${hr.padStart(2, '0')}:${min.padStart(2, '0')}`;
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const tz = c.timezone ? ` ${c.timezone.split('/').pop()?.replace(/_/g, ' ')}` : '';
    if (dom === 'L') return `Last day of month at ${time}${tz}`;
    if (dom !== '*') return `${ordinal(parseInt(dom))} of month at ${time}${tz}`;
    if (dow !== '*') return `${days[parseInt(dow)] || dow} at ${time}${tz}`;
    return `Daily at ${time}${tz}`;
  } catch { return 'Not set'; }
}

function ordinal(n: number): string {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

interface ActiveGame {
  id: string;
  name: string;
  display_name: string | null;
  tournament_id: string;
  tournament_name: string;
  tournament_type: string;
  iscored_id: string | null;
  start_date: string;
  catalogue_style_id: string | null;
  style_header_disabled: number;
  /** v2.115.0 — per-game background framing (null = unframed). */
  bg_zoom: number | null;
  bg_pos_x: number | null;
  bg_pos_y: number | null;
}

interface RetainedCompletedGame {
  id: string;
  name: string;
  display_name: string | null;
  tournament_id: string;
  tournament_name: string;
  tournament_type: string;
  iscored_id: string | null;
  status: 'COMPLETED';
  end_date: string;
}

/** Minimal shape used by the Delete dialog — both ActiveGame and
 *  RetainedCompletedGame are structurally compatible. */
type DeletableGame = { id: string; name: string; tournament_name: string };

export default function Tournaments() {
  const room = useRoom();
  const { toast } = useToast();
  const [tournaments, setTournaments] = useState<Tournament[]>([]);
  const [runInfo, setRunInfo] = useState<Record<string, RunInfo>>({});
  const [loading, setLoading] = useState(true);
  const [deleteTarget, setDeleteTarget] = useState<Tournament | null>(null);
  const [editTarget, setEditTarget] = useState<Tournament | null>(null);
  /** v2.135.0 — the run-an-event panel (rounds + check-in roster). */
  const [roundsTarget, setRoundsTarget] = useState<Tournament | null>(null);
  // Create-on-save: tick it on an event form and the AtGames private
  // tournament is created right after the event saves, then its join code is
  // shown in a dialog (players type it on their cabinet).
  const [createOnAtGames, setCreateOnAtGames] = useState(false);
  const [atgamesCode, setAtgamesCode] = useState<{ name: string; code: string | null } | null>(null);
  const [seasonTarget, setSeasonTarget] = useState<Tournament | null>(null);
  /** v2.166.0 (ADR 0027) — required tables + the Castcade evidence trail. */
  const [integrityTarget, setIntegrityTarget] = useState<Tournament | null>(null);
  // v2.179.0 (W39) — the invite-only roster panel.
  const [rosterTarget, setRosterTarget] = useState<Tournament | null>(null);
  const [platforms, setPlatforms] = useState<string[]>([]);
  const [activeGames, setActiveGames] = useState<ActiveGame[]>([]);
  const [retainedCompleted, setRetainedCompleted] = useState<RetainedCompletedGame[]>([]);
  const [deactivateTarget, setDeactivateTarget] = useState<ActiveGame | null>(null);
  const [deactivating, setDeactivating] = useState(false);
  const [deleteGameTarget, setDeleteGameTarget] = useState<DeletableGame | null>(null);
  const [deleteGameConfirm, setDeleteGameConfirm] = useState('');
  const [deletingGame, setDeletingGame] = useState(false);
  const [reordering, setReordering] = useState(false);
  const [editSaving, setEditSaving] = useState(false);
  const [styleTarget, setStyleTarget] = useState<ActiveGame | null>(null);
  const [libraryHasDefault, setLibraryHasDefault] = useState(false);
  const [displayNameTarget, setDisplayNameTarget] = useState<ActiveGame | null>(null);
  const [displayNameInput, setDisplayNameInput] = useState('');
  const [displayNameSaving, setDisplayNameSaving] = useState(false);
  const [reloadingScheduler, setReloadingScheduler] = useState(false);
  // Per-row pause/resume busy flag (per-id, not a bare boolean, so only the
  // toggled row shows the busy label while other rows stay clickable).
  const [pausingId, setPausingId] = useState<string | null>(null);
  // Upgraded tournament-delete modal state: blocker list (ACTIVE/QUEUED games
  // returned by the BE 409), the auto-deactivate opt-in, and a busy flag.
  const [deleteBlockers, setDeleteBlockers] = useState<{ id: string; name: string; status: string }[]>([]);
  const [autoDeactivate, setAutoDeactivate] = useState(false);
  const [deletingTournament, setDeletingTournament] = useState(false);
  // Where each pop-up's focus starts: Cancel for a question, the field for a form.
  const cancelDeactivateRef = useRef<HTMLButtonElement>(null);
  const cancelDeleteRef = useRef<HTMLButtonElement>(null);
  const deleteGameRef = useRef<HTMLInputElement>(null);
  const displayNameRef = useRef<HTMLInputElement>(null);

  const handleReloadScheduler = async () => {
    setReloadingScheduler(true);
    try {
      await api.post(`/rooms/${room.roomId}/scheduler/reload`, {});
      toast('Schedules refreshed', 'success');
    } catch {
      toast('Failed to refresh schedules', 'error');
    } finally {
      setReloadingScheduler(false);
    }
  };

  const createForm = useTournamentForm();
  const editForm = useTournamentForm();
  // What Edit is compared with on close. The form fills in some values itself
  // once it is up (the schedule builder rewrites its cron), so the copy follows
  // the form until the admin first presses or types in it.
  const editOpenedAs = useRef(editForm.state);
  const editTouched = useRef(false);
  useEffect(() => { if (!editTouched.current) editOpenedAs.current = editForm.state; }, [editForm.state]);
  const markEditTouched = () => { editTouched.current = true; };
  const [askDiscard, discardDialog] = useConfirm();
  const { timezone: roomTz, loaded: roomTzLoaded } = useRoomTimezone(room.roomId);

  // Seed the create form with the ROOM's zone once the settings read lands
  // (right after mount, before an admin has typed). Only the zone fields are
  // touched, so anything already typed survives a slow read.
  useEffect(() => {
    if (!roomTzLoaded) return;
    createForm.set('schedule', { ...createForm.state.schedule, timezone: roomTz });
    createForm.set('event', { ...createForm.state.event, timezone: roomTz });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomTz, roomTzLoaded]);

  // These reads set state in their promise callbacks, after they answer (X8.2).
  const fetchTournaments = () => api.get<Tournament[]>(`/rooms/${room.roomId}/tournaments`)
    .then(rows => setTournaments(rows))
    .catch(() => { toast('Failed to load tournaments', 'error'); })
    .finally(() => setLoading(false))
    // Last-run outcome + next-fire per tournament (S10) — best-effort; never
    // block the tournaments table on the health endpoint.
    .then(() => api.get<{ maintenance: Array<{ tournamentId: string } & RunInfo> }>(
      `/rooms/${room.roomId}/admin/health`,
    ))
    .then(health => {
      const map: Record<string, RunInfo> = {};
      for (const m of health.maintenance) map[m.tournamentId] = { lastRun: m.lastRun, nextFireAt: m.nextFireAt };
      setRunInfo(map);
    })
    .catch(() => { /* best-effort */ });

  // Catalogue-derived list of platforms available in this room. Replaces the
  // legacy `game_room_settings.PLATFORMS` static list (often drifted from the
  // catalogue, hence the "No platforms configured" empty state on the create
  // form when the setting was unset). The endpoint returns canonical IDs;
  // TournamentFormFields folds them into engine + device chip lists (ADR 0016
  // P2 §2) — the catalogue is still a legacy-id list, the rules no longer are.
  const fetchPlatforms = () => api.get<{ platforms: string[] }>(`/rooms/${room.roomId}/platforms/available`)
    .then(data => setPlatforms(data.platforms || []))
    // Silent fail keeps the create form responsive even if the endpoint hiccups.
    .catch(() => {});

  const fetchActiveGames = () => api.get<ActiveGame[]>(`/rooms/${room.roomId}/games/active`)
    .then(rows => setActiveGames(rows))
    .catch(() => { /* best effort: the list stays as it was */ });

  const fetchRetainedCompleted = () => api.get<RetainedCompletedGame[]>(`/rooms/${room.roomId}/games/retained-completed`)
    .then(rows => setRetainedCompleted(rows))
    .catch(() => { /* best effort: the list stays as it was */ });


  const handleReorderLineup = async () => {
    setReordering(true);
    try {
      await api.post(`/rooms/${room.roomId}/tournaments/reorder-lineup`, {});
      toast('iScored lineup reordered', 'success');
    } catch (err) {
      toast((err as Error).message || 'Failed to reorder lineup', 'error');
    } finally {
      setReordering(false);
    }
  };

  // Pause/Resume a tournament by flipping is_active via the dedicated PATCH
  // endpoint. The BE reloads the scheduler so a paused tournament's cron stops
  // firing immediately. Re-fetch after so the row's badge/label reflect the
  // new value (fetch-after-mutate pattern used by every handler here).
  const handlePauseToggle = async (t: Tournament) => {
    const next = t.is_active !== 0 ? false : true; // currently active -> pause
    setPausingId(t.id);
    try {
      await api.patch(`/rooms/${room.roomId}/tournaments/${t.id}/active`, { is_active: next });
      toast(next ? 'Tournament resumed' : 'Tournament paused', 'success');
    } catch (err) {
      toast((err as Error).message || 'Failed to update tournament', 'error');
    } finally {
      setPausingId(null);
      await fetchTournaments();
    }
  };

  const handleDeactivate = async (dbOnly: boolean = false) => {
    if (!deactivateTarget) return;
    setDeactivating(true);
    try {
      const result = await api.post<{
        success: boolean;
        gameName: string;
        tournamentName: string;
        iscoredStatus?: 'locked' | 'open' | 'failed' | 'shared' | 'skipped';
        iscoredError?: string;
        finalSyncedScores?: number;
      }>(`/rooms/${room.roomId}/games/${deactivateTarget.id}/deactivate`, { dbOnly });
      const name = deactivateTarget.name;
      const captured = result.finalSyncedScores ?? 0;
      const capturedSuffix = captured > 0 ? ` (captured ${captured} late score${captured === 1 ? '' : 's'})` : '';
      if (dbOnly) {
        toast(`${name} deactivated (DB only — iScored untouched)`, 'success');
      } else if (result.iscoredStatus === 'locked') {
        toast(`${name} deactivated and locked on iScored${capturedSuffix}`, 'success');
      } else if (result.iscoredStatus === 'open') {
        toast(`${name} deactivated and left open on iScored${capturedSuffix}`, 'success');
      } else if (result.iscoredStatus === 'shared') {
        toast(`${name} deactivated (iScored game still active in another tournament — left unlocked)`, 'success');
      } else if (result.iscoredStatus === 'failed') {
        toast(`${name} deactivated locally — iScored lock failed (${result.iscoredError ?? 'unknown'}). Lock it manually on iScored or use Delete.`, 'error');
      } else {
        toast(`${name} deactivated (iScored not configured)`, 'success');
      }
      setDeactivateTarget(null);
      await fetchActiveGames();
      await fetchTournaments();
    } catch (err) {
      toast((err as Error).message || 'Failed to deactivate game', 'error');
    } finally {
      setDeactivating(false);
    }
  };

  // Destructive variant of Deactivate. Use only when the game was activated
  // for the wrong tournament (or otherwise should never have existed). Final-
  // syncs scores, deletes from iScored, orphans local scores (preserves
  // player history per ADR 0005), DELETEs the games row.
  const handleDeleteGame = async () => {
    if (!deleteGameTarget) return;
    setDeletingGame(true);
    try {
      const result = await api.delete<{
        success: boolean;
        gameName: string;
        tournamentName: string | null;
        iscoredStatus?: 'deleted' | 'failed' | 'shared' | 'skipped';
        iscoredError?: string;
        finalSyncedScores?: number;
        scoresOrphaned?: { submissions: number; scoreHistory: number; globalScores: number };
      }>(`/rooms/${room.roomId}/games/${deleteGameTarget.id}`);
      const name = deleteGameTarget.name;
      const captured = result.finalSyncedScores ?? 0;
      const capturedSuffix = captured > 0 ? ` (captured ${captured} late score${captured === 1 ? '' : 's'})` : '';
      const orphaned = result.scoresOrphaned;
      const orphanSuffix = orphaned && (orphaned.submissions || orphaned.scoreHistory || orphaned.globalScores)
        ? ` Orphaned ${orphaned.submissions}/${orphaned.scoreHistory}/${orphaned.globalScores} score rows (sub/hist/global) — player history preserved.`
        : '';
      if (result.iscoredStatus === 'deleted') {
        toast(`${name} deleted from Arcaid and iScored${capturedSuffix}.${orphanSuffix}`, 'success');
      } else if (result.iscoredStatus === 'shared') {
        toast(`${name} deleted from Arcaid (iScored game still active in another tournament — left in place).${orphanSuffix}`, 'success');
      } else if (result.iscoredStatus === 'failed') {
        toast(`${name} deleted from Arcaid — iScored delete failed (${result.iscoredError ?? 'unknown'}). Remove it manually on iScored.`, 'error');
      } else {
        toast(`${name} deleted from Arcaid (iScored not configured).${orphanSuffix}`, 'success');
      }
      setDeleteGameTarget(null);
      setDeleteGameConfirm('');
      await fetchActiveGames();
      await fetchRetainedCompleted();
      await fetchTournaments();
    } catch (err) {
      toast((err as Error).message || 'Failed to delete game', 'error');
    } finally {
      setDeletingGame(false);
    }
  };

  useEffect(() => { fetchTournaments(); fetchPlatforms(); fetchActiveGames(); fetchRetainedCompleted(); }, []);

  const handleCreate = async () => {
    if (!createForm.state.name.trim() || !createForm.state.tag.trim()) return;
    const id = uuidv4();
    const name = createForm.state.name.trim();
    const alsoAtGames = createForm.state.format === 'event' && createOnAtGames && createForm.state.maxAttempts == null;
    // v2.233.0 (A34): AtGames lets the room's account own ONE running or
    // upcoming tournament, so ask before saving an event it could not link.
    // An unknown answer (AtGames unreachable) does not block; the create says why.
    if (alsoAtGames) {
      try {
        const check = await api.get<{ status: 'free' | 'busy' | 'no_account' | 'unknown'; tournament?: { name: string; end: string | null } | null; error?: string }>(
          `/rooms/${room.roomId}/admin/atgames/owned-open`,
        );
        if (check.status === 'busy' && check.tournament) {
          const until = check.tournament.end ? ` until ${new Date(check.tournament.end).toLocaleString()}` : '';
          toast(`This room's AtGames account already runs "${check.tournament.name}"${until}, and AtGames allows one at a time. Untick "Also create it on AtGames" to save without it, or wait until it ends.`, 'error');
          return;
        }
        if (check.status === 'no_account') {
          toast('This room has no AtGames account yet. Add it under Settings → AtGames, or untick "Also create it on AtGames".', 'error');
          return;
        }
      } catch { /* the create itself reports any refusal */ }
    }
    try {
      await api.post(`/rooms/${room.roomId}/tournaments`, toPayload(createForm.state, { id, is_active: true }));
      createForm.reset(defaultFormStateFor(roomTz));
      setCreateOnAtGames(false);
      toast('Tournament created', 'success');
      fetchTournaments();
    } catch (err) {
      // An event save can fail for a reason the admin can actually act on
      // (rounds overlap, check-in after round 1, the game is live in a rotation
      // tournament). `api.ts` surfaces the server's `error` string as the
      // Error message, so show it rather than a generic failure.
      toast((err as Error)?.message || 'Failed to create tournament', 'error');
      return;
    }
    if (!alsoAtGames) return;
    // The event is saved either way; an AtGames refusal (no account, a table
    // with no AtGames match) leaves it unlinked, and Rounds → Create on AtGames
    // retries once the cause is fixed.
    try {
      const res = await api.post<{ atgamesTournamentId: string; inviteCode: string | null }>(
        `/rooms/${room.roomId}/admin/tournaments/${id}/atgames-create`, {},
      );
      setAtgamesCode({ name, code: res.inviteCode });
      fetchTournaments();
    } catch (err) {
      // Not "AtGames said no": most refusals are Arcaid's own checks (no room
      // account, a table with no AtGames match) and never reach AtGames.
      toast(`Event saved, but the AtGames tournament was not created: ${(err as Error)?.message || 'unknown error'}. Fix it, then use Rounds → Create on AtGames.`, 'error');
    }
  };

  const copyText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast('Join code copied', 'success');
    } catch {
      toast(`Could not copy — the code is ${text}`, 'info');
    }
  };

  // Tournament delete. The shared `api.delete` helper flattens non-OK responses
  // to `throw new Error(error.error)` and DISCARDS the structured `games[]`
  // array the BE returns on a 409 block (api.ts:99-103). We can't touch api.ts
  // here, so this path uses a raw fetch to read the full 409 body (the
  // ACTIVE/QUEUED blocker list) and keep the modal open showing it. When
  // `autoDeactivate` is set we pass the flag so the BE deactivates the live
  // game(s) first, then drops the tournament.
  const handleDelete = async () => {
    if (!deleteTarget) return;
    setDeletingTournament(true);
    try {
      const token = getToken();
      const res = await fetch(`/api/rooms/${room.roomId}/tournaments/${deleteTarget.id}`, {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ autoDeactivate }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        if (res.status === 409 && Array.isArray(err.games)) {
          // Block: live games present and auto-deactivate not requested. Surface
          // the blocker list + the now-required checkbox; keep the modal open.
          setDeleteBlockers(err.games);
          toast(err.error || 'Tournament still has live games', 'error');
        } else {
          toast(err.error || 'Failed to delete tournament', 'error');
        }
        return;
      }
      toast('Tournament deleted', 'success');
      setDeleteTarget(null);
      setDeleteBlockers([]);
      setAutoDeactivate(false);
      // Auto-deactivate may have flipped a game to COMPLETED, so refresh the
      // active + retained-completed tables too.
      await fetchTournaments();
      await fetchActiveGames();
      await fetchRetainedCompleted();
    } catch (err) {
      toast((err as Error).message || 'Failed to delete tournament', 'error');
    } finally {
      setDeletingTournament(false);
    }
  };

  const openEdit = (t: Tournament) => {
    const loaded = tournamentToFormState(t, roomTz);
    editTouched.current = false;
    editOpenedAs.current = loaded;
    setEditTarget(t);
    editForm.reset(loaded);
  };

  // Escape, a press outside, the × and Cancel all come here; saving does not.
  const requestCloseEdit = async () => {
    if (editSaving) return;
    if (JSON.stringify(editForm.state) !== JSON.stringify(editOpenedAs.current) && !await askDiscard({
      title: 'Discard your changes?', message: 'Your edits to this tournament are not saved.', confirmLabel: 'Discard changes', tone: 'pink',
    })) return;
    setEditTarget(null);
  };

  const handleEditSave = async () => {
    if (!editTarget || !editForm.state.name.trim() || !editForm.state.tag.trim()) return;
    setEditSaving(true);
    try {
      await api.put(
        `/rooms/${room.roomId}/tournaments/${editTarget.id}`,
        toPayload(editForm.state, {
          guild_id: editTarget.guild_id || '',
          discord_role_id: editTarget.discord_role_id || '',
          // Preserve the row's paused/active state. Without this the PUT would
          // re-assert is_active and silently resume a paused tournament.
          is_active: editTarget.is_active !== 0,
        })
      );
      toast('Tournament updated', 'success');
      setEditTarget(null);
      fetchTournaments();
    } catch (err) {
      toast((err as Error)?.message || 'Failed to update tournament', 'error');
    } finally {
      setEditSaving(false);
    }
  };

  if (loading) return <LoadingState message="Loading tournaments..." />;

  // W33: a finished event takes no scores, so it is listed apart from the live ones.
  const finishedTournaments = tournaments.filter(t => !!t.event_finished_at);
  const liveTournaments = tournaments.filter(t => !t.event_finished_at);

  return (
    <div>
      <h1 className="font-display text-2xl font-bold mb-6">Tournaments</h1>

      {/* Tournament List */}
      <NeonCard className="mb-6">
        <div className="flex items-center justify-between mb-4">
          <h3 className="font-display text-sm font-bold uppercase tracking-wider text-muted">Active Tournaments</h3>
          <NeonButton variant="ghost" onClick={handleReorderLineup} disabled={reordering} className="text-xs px-3 py-1">
            {reordering ? 'Reordering...' : 'Sync iScored Lineup'}
          </NeonButton>
        </div>
        <DataTable<Tournament>
          columns={[
            { key: 'name', header: 'Name', render: t => {
              const state = deriveEventState(t);
              const chip = state ? eventStateLabel(state, t) : null;
              const tone = chip?.tone === 'live' ? 'bg-neon-magenta/15 text-neon-magenta border-neon-magenta/40'
                : chip?.tone === 'soon' ? 'bg-neon-cyan/15 text-neon-cyan border-neon-cyan/40'
                : chip?.tone === 'done' ? 'bg-border/30 text-muted border-border'
                : 'bg-neon-amber/15 text-neon-amber border-neon-amber/40';
              return (
                <span>
                  <span className={t.is_active === 0 && !chip ? 'font-medium opacity-50' : 'font-medium'}>{t.name}</span>
                  {/* An event is `is_active = 0` once it FINISHES, which is not
                      the same thing as an admin pausing it. Showing "Paused"
                      there would read as a mistake the admin needs to fix. */}
                  {t.is_active === 0 && !chip && (
                    <span className="ml-2 text-xs px-2 py-0.5 rounded bg-border/30 text-muted border border-border opacity-60">Paused</span>
                  )}
                  {chip && (
                    <span className={`ml-2 text-xs px-2 py-0.5 rounded border ${tone}`}>{chip.text}</span>
                  )}
                  {t.format === 'event' && t.atgames_invite_code && (
                    <button
                      type="button" onClick={() => copyText(t.atgames_invite_code!)}
                      title="AtGames join code — players type it on their cabinet. Click to copy."
                      className="ml-2 text-xs px-2 py-0.5 rounded border bg-neon-cyan/10 text-neon-cyan border-neon-cyan/40 hover:bg-neon-cyan/20 whitespace-nowrap"
                    >AtGames code <span className="font-mono font-bold">{t.atgames_invite_code}</span></button>
                  )}
                  {t.season && t.season.table_count != null && (
                    <span className="ml-2 text-xs px-2 py-0.5 rounded border bg-neon-purple/15 text-neon-purple border-neon-purple/40 whitespace-nowrap">
                      {t.season.finished
                        ? 'Season finished'
                        : `Season ${Math.min((t.season.tables_done ?? 0) + 1, t.season.table_count)}/${t.season.table_count}${t.season.paused ? ' · paused' : ''}`}
                    </span>
                  )}
                  {t.season && t.season.table_count == null && t.season.poll_picks && (
                    <span className="ml-2 text-xs px-2 py-0.5 rounded border bg-neon-purple/15 text-neon-purple border-neon-purple/40 whitespace-nowrap">Poll</span>
                  )}
                </span>
              );
            }},
            { key: 'type', header: 'Tag', render: t => <TournamentBadge type={t.type} /> },
            { key: 'mode', header: 'Mode', render: t => (
              <span className={`text-xs px-2 py-0.5 rounded ${t.mode === 'pinball' ? 'bg-neon-amber/15 text-neon-amber' : 'bg-neon-cyan/15 text-neon-cyan'}`}>
                {t.mode === 'pinball' ? 'Pinball' : 'Video Game'}
              </span>
            )},
            { key: 'display_order', header: 'Pos', render: t => (
              <span className="text-sm text-muted font-mono">{t.display_order ?? 0}</span>
            )},
            { key: 'max_active_games', header: 'Slots', render: t => (
              <span className="text-sm text-muted font-mono">
                {t.format === 'event' ? eventShapeLabel(t) : (t.max_active_games ?? 1)}
              </span>
            )},
            { key: 'cadence', header: 'Schedule', render: t => {
              if (t.format !== 'event') {
                return <span className="text-sm text-neon-amber">{formatCadenceDisplay(t.cadence)}</span>;
              }
              // An event has no cron to display — `formatCadenceDisplay` would
              // render an empty or nonsense schedule. Show the round that
              // matters instead.
              const round = currentOrNextRound(t);
              if (!round) return <span className="text-xs text-muted">All rounds done</span>;
              const live = Date.now() >= Date.parse(round.scheduled_start_at);
              return (
                <span className="text-sm text-neon-amber" title={roundTableNames(t, round.round_no)}>
                  R{round.round_no} {live ? 'ends' : 'starts'}{' '}
                  {formatRelative(live ? round.scheduled_end_at : round.scheduled_start_at)}
                </span>
              );
            }},
            { key: 'lastRun', header: 'Last run', render: t => {
              // Rotation maintenance never runs an event (W33); an old row from
              // before that fix would read as a daily "Skipped".
              if (t.format === 'event') return <span className="text-faint text-xs">—</span>;
              const info = runInfo[t.id];
              if (!info?.lastRun) return <span className="text-faint text-xs">—</span>;
              const o = info.lastRun.outcome;
              const color = o === 'error' ? 'text-neon-coral' : o === 'skipped' ? 'text-muted' : 'text-neon-green';
              const label = o === 'error' ? 'Error' : o === 'skipped' ? 'Skipped' : 'OK';
              return (
                <span className={`text-xs ${color}`} title={info.lastRun.summary || undefined}>
                  {label} · {formatRunAgo(info.lastRun.finishedAt)}
                </span>
              );
            }},
            { key: 'nextFire', header: 'Next fire', render: t => {
              // Events do not fire maintenance at all — their clock is the
              // per-minute EventScheduler, already shown in the Schedule column.
              if (t.format === 'event') return <span className="text-faint text-xs">—</span>;
              if (t.is_active === 0) return <span className="text-faint text-xs">paused</span>;
              const info = runInfo[t.id];
              if (!info?.nextFireAt) return <span className="text-faint text-xs">—</span>;
              let tz: string | undefined;
              try { tz = JSON.parse(t.cadence)?.timezone; } catch { /* fall back to browser-local */ }
              return <span className="text-xs text-muted">{formatNextFire(info.nextFireAt, tz)}</span>;
            }},
            { key: 'actions', header: '', render: t => (
              <div className="flex gap-2 justify-end">
                {/* Pause/Resume drives the maintenance cron, which an event does
                    not have — and resuming a FINISHED event would unfreeze its
                    result. Events get Rounds instead. */}
                {t.format === 'event' ? (
                  <NeonButton variant="ghost" onClick={() => setRoundsTarget(t)} className="text-xs px-2 py-1">Rounds</NeonButton>
                ) : (
                  <NeonButton variant="ghost" onClick={() => handlePauseToggle(t)} disabled={pausingId === t.id} className="text-xs px-2 py-1">
                    {pausingId === t.id ? '...' : (t.is_active === 0 ? 'Resume' : 'Pause')}
                  </NeonButton>
                )}
                {(isSeasonTournament(t) || isPollTournament(t)) && (
                  <NeonButton variant="ghost" onClick={() => setSeasonTarget(t)} className="text-xs px-2 py-1">{isSeasonTournament(t) ? 'Season' : 'Polls'}</NeonButton>
                )}
                <NeonButton variant="ghost" onClick={() => setIntegrityTarget(t)} className="text-xs px-2 py-1"
                  title={t.integrity_mode === 'sanctioned' ? 'Sanctioned play — required tables and evidence' : 'Open play — required tables and evidence'}>
                  Integrity
                </NeonButton>
                {t.entry_mode === 'invited' && (
                  <NeonButton variant="ghost" onClick={() => setRosterTarget(t)} className="text-xs px-2 py-1"
                    title="Invite-only — the roster, invite link and requests to join">
                    Roster
                  </NeonButton>
                )}
                <NeonButton variant="ghost" onClick={() => openEdit(t)} className="text-xs px-2 py-1">Edit</NeonButton>
                <NeonButton variant="danger" onClick={() => { setDeleteTarget(t); setDeleteBlockers([]); setAutoDeactivate(false); }} className="text-xs px-2 py-1">Delete</NeonButton>
              </div>
            ), className: 'text-right' },
          ]}
          data={liveTournaments}
          keyExtractor={t => t.id}
          emptyMessage={finishedTournaments.length > 0 ? 'No active tournaments.' : 'No tournaments configured yet.'}
        />
      </NeonCard>

      {/* W33: a FINISHED event is not an active tournament. It takes no scores
          (the open-card rule, src/utils/openCard.ts), so listing it beside the
          live ones read as "still running". */}
      {finishedTournaments.length > 0 && (
        <NeonCard className="mb-6 opacity-75">
          <section aria-labelledby="finished-tournaments-heading">
          <h3 id="finished-tournaments-heading" className="font-display text-sm font-bold uppercase tracking-wider text-muted mb-4">Finished</h3>
          <DataTable<Tournament>
            columns={[
              { key: 'name', header: 'Name', render: t => <span className="font-medium text-muted">{t.name}</span> },
              { key: 'type', header: 'Tag', render: t => <TournamentBadge type={t.type} /> },
              { key: 'rounds', header: 'Rounds', render: t => (
                <span className="text-sm text-muted font-mono">{eventShapeLabel(t)}</span>
              )},
              { key: 'ended', header: 'Status', render: t => {
                let tz = roomTz;
                try { tz = JSON.parse(t.cadence)?.timezone || roomTz; } catch { /* room zone */ }
                return (
                  <span className="text-xs text-muted">
                    Ended {formatInZone(t.event_finished_at, tz)} — not accepting scores
                  </span>
                );
              }},
              { key: 'actions', header: '', render: t => (
                <div className="flex gap-2 justify-end">
                  <NeonButton variant="ghost" onClick={() => setRoundsTarget(t)} className="text-xs px-2 py-1">Rounds</NeonButton>
                  <NeonButton variant="ghost" onClick={() => setIntegrityTarget(t)} className="text-xs px-2 py-1">Integrity</NeonButton>
                  <NeonButton variant="danger" onClick={() => { setDeleteTarget(t); setDeleteBlockers([]); setAutoDeactivate(false); }} className="text-xs px-2 py-1">Delete</NeonButton>
                </div>
              ), className: 'text-right' },
            ]}
            data={finishedTournaments}
            keyExtractor={t => t.id}
            emptyMessage=""
          />
          </section>
        </NeonCard>
      )}

      {/* Active Games */}
      <NeonCard title="Active Games" className="mb-6">
        <DataTable<ActiveGame>
          columns={[
            { key: 'name', header: 'Game', render: g => (
              <div>
                <span className="font-medium">{g.display_name || g.name}</span>
                {g.display_name && <span className="text-xs text-faint ml-1">({g.name})</span>}
              </div>
            )},
            { key: 'tournament_name', header: 'Tournament', render: g => (
              <div className="flex items-center gap-2">
                <TournamentBadge type={g.tournament_type} />
                <span className="text-muted">{g.tournament_name}</span>
              </div>
            )},
            { key: 'start_date', header: 'Started', render: g => (
              <span className="text-sm text-muted">{g.start_date ? new Date(g.start_date).toLocaleString() : '—'}</span>
            )},
            { key: 'iscored_id', header: 'iScored', render: g => (
              <span className={`text-xs ${g.iscored_id ? 'text-neon-green' : 'text-faint'}`}>{g.iscored_id ? 'Linked' : 'No'}</span>
            )},
            { key: 'style', header: 'Style', render: g => (
              <span className={`text-xs ${g.catalogue_style_id ? 'text-neon-green' : 'text-faint'}`}>
                {g.catalogue_style_id ? 'Set' : 'None'}
              </span>
            )},
            { key: 'actions', header: '', render: g => (
              <div className="flex justify-end gap-1">
                <NeonButton variant="ghost" onClick={() => {
                  setDisplayNameTarget(g);
                  setDisplayNameInput(g.display_name || '');
                }} className="text-xs px-2 py-1">Edit</NeonButton>
                <NeonButton variant="secondary" onClick={async () => {
                  try {
                    const libStyle = await api.get<{ catalogueStyleId: string | null }>(`/rooms/${room.roomId}/game_library/${encodeURIComponent(g.name)}/style`);
                    setLibraryHasDefault(!!libStyle.catalogueStyleId);
                  } catch { setLibraryHasDefault(false); }
                  setStyleTarget(g);
                }} className="text-xs px-2 py-1">Style</NeonButton>
                <NeonButton variant="danger" onClick={() => setDeactivateTarget(g)} className="text-xs px-2 py-1">Deactivate</NeonButton>
                <NeonButton variant="danger" onClick={() => { setDeleteGameTarget(g); setDeleteGameConfirm(''); }} className="text-xs px-2 py-1">Delete</NeonButton>
              </div>
            ), className: 'text-right' },
          ]}
          data={activeGames}
          keyExtractor={g => g.id}
          emptyMessage="No active games."
        />
      </NeonCard>

      {/* Retained Completed Games — sit on the public leaderboard until the
          tournament's cleanup_rule fires (mode='scheduled' or 'retain' count>0).
          Surfaces them so admins can Delete one before the scheduled cleanup. */}
      <NeonCard title="Retained Completed Games" className="mb-6">
        <p className="text-xs text-muted mb-3">
          Completed games still visible on the public leaderboard. They'll be removed automatically by the tournament's scheduled cleanup; use Delete to remove one now (e.g. an end-of-round game with no scores you'd rather not display).
        </p>
        <DataTable<RetainedCompletedGame>
          columns={[
            { key: 'name', header: 'Game', render: g => (
              <div>
                <span className="font-medium">{g.display_name || g.name}</span>
                {g.display_name && <span className="text-xs text-faint ml-1">({g.name})</span>}
              </div>
            )},
            { key: 'tournament_name', header: 'Tournament', render: g => (
              <div className="flex items-center gap-2">
                <TournamentBadge type={g.tournament_type} />
                <span className="text-muted">{g.tournament_name}</span>
              </div>
            )},
            { key: 'end_date', header: 'Ended', render: g => (
              <span className="text-sm text-muted">{g.end_date ? new Date(g.end_date).toLocaleString() : '—'}</span>
            )},
            { key: 'iscored_id', header: 'iScored', render: g => (
              <span className={`text-xs ${g.iscored_id ? 'text-neon-green' : 'text-faint'}`}>{g.iscored_id ? 'Linked (locked)' : 'Cleared'}</span>
            )},
            { key: 'actions', header: '', render: g => (
              <div className="flex justify-end gap-1">
                <NeonButton variant="danger" onClick={() => { setDeleteGameTarget(g); setDeleteGameConfirm(''); }} className="text-xs px-2 py-1">Delete</NeonButton>
              </div>
            ), className: 'text-right' },
          ]}
          data={retainedCompleted}
          keyExtractor={g => g.id}
          emptyMessage="No retained completed games on the public leaderboard."
        />
      </NeonCard>

      {/* Create Form */}
      <NeonCard glowColor="cyan" title="Create New Tournament">
        <TournamentFormFields
          state={createForm.state}
          set={createForm.set}
          platforms={platforms}
          roomId={room.roomId}
          roomTimezone={roomTz}
        />
        {createForm.state.format === 'event' && (
          <label className="flex items-start gap-2 mb-4 text-sm cursor-pointer">
            <input
              type="checkbox" className="mt-1"
              checked={createOnAtGames && createForm.state.maxAttempts == null}
              disabled={createForm.state.maxAttempts != null}
              onChange={e => setCreateOnAtGames(e.target.checked)}
            />
            <span>
              <span className="text-primary">Also create it on AtGames</span>
              <span className="block text-xs text-faint">
                {createForm.state.maxAttempts != null
                  ? 'Not available with limited attempts — AtGames cannot report game starts, so its scores are refused on a limited event.'
                  : "Creates the AtGames private tournament when you save, from these rounds' tables and times, and shows the join code players type on their cabinet. Uses this room's AtGames account (Settings → Integrations); every table needs an AtGames match."}
              </span>
            </span>
          </label>
        )}
        <NeonButton
          onClick={handleCreate}
          disabled={
            !createForm.state.name.trim()
            || !createForm.state.tag.trim()
            || getPlatformRuleConflicts(createForm.state.platformRules).length > 0
            // A misconfigured round can only be rejected server-side, so gate
            // here rather than letting the admin discover it on save.
            || (createForm.state.format === 'event' && hasRoundErrors(createForm.state.event))
            || (createForm.state.format === 'rotation' && (getSeasonErrors(createForm.state.season).length > 0 || getPollErrors(createForm.state.poll, createForm.state.schedule.cron).length > 0))
            || getIntegrityErrors(createForm.state.integrityMode, createForm.state.sanctionedRules).length > 0
          }
        >
          Create Tournament
        </NeonButton>
      </NeonCard>

      <div className="flex justify-end mt-4 mb-6">
        <NeonButton variant="ghost" onClick={handleReloadScheduler} disabled={reloadingScheduler} className="text-xs">
          {reloadingScheduler ? 'Refreshing...' : 'Refresh Schedules'}
        </NeonButton>
      </div>

      {/* Deactivate Confirm */}
      {deactivateTarget && (
        <Dialog
          open
          onOpenChange={next => { if (!next && !deactivating) setDeactivateTarget(null); }}
          tone="red"
          size="md"
          label="Deactivate"
          title="Deactivate Game"
          description={(
            <>
              Deactivate <span className="text-primary font-medium">"{deactivateTarget.name}"</span> from {deactivateTarget.tournament_name}? Scores are kept. The game stays on iScored and is locked there, unless this room leaves finished games open (Room Settings, iScored).
            </>
          )}
          initialFocusRef={cancelDeactivateRef}
          footer={(
            <>
              <Button ref={cancelDeactivateRef} variant="secondary" onClick={() => setDeactivateTarget(null)} disabled={deactivating}>
                Cancel
              </Button>
              <Button variant="secondary" onClick={() => handleDeactivate(true)} disabled={deactivating}>
                DB Only (don't touch iScored)
              </Button>
              <Button variant="danger" onClick={() => handleDeactivate(false)} disabled={deactivating}>
                {deactivating ? 'Deactivating...' : 'Deactivate'}
              </Button>
            </>
          )}
        />
      )}

      {/* Delete Game Confirm — destructive, type-to-confirm */}
      {deleteGameTarget && (
        <Dialog
          open
          onOpenChange={next => { if (!next && !deletingGame) { setDeleteGameTarget(null); setDeleteGameConfirm(''); } }}
          tone="red"
          label="Delete"
          title="Delete Game"
          description={(
            <>
              Permanently remove <span className="text-primary font-medium">"{deleteGameTarget.name}"</span> from <span className="text-primary font-medium">{deleteGameTarget.tournament_name}</span>?
            </>
          )}
          initialFocusRef={deleteGameRef}
          footer={(
            <>
              <Button variant="secondary" onClick={() => { setDeleteGameTarget(null); setDeleteGameConfirm(''); }} disabled={deletingGame}>
                Cancel
              </Button>
              <Button
                variant="danger"
                onClick={handleDeleteGame}
                disabled={deletingGame || deleteGameConfirm !== deleteGameTarget.name}
              >
                {deletingGame ? 'Deleting...' : 'Delete game permanently'}
              </Button>
            </>
          )}
        >
          <ul className="text-xs text-muted list-disc ml-5 mb-4 space-y-1">
            <li>Late iScored scores (if any) are pulled into Arcaid first.</li>
            <li>The game is removed from iScored (unless another active tournament shares it).</li>
            <li>The games row is deleted from Arcaid; player score rows are orphaned (kept for personal history).</li>
          </ul>
          <p className="text-xs text-muted mb-4">Use this only when the game was activated in the wrong tournament. For a normal end-of-round, use Deactivate.</p>
          {/* The name stays out of the field's label: labels are drawn in capitals and the match is exact. */}
          <p id="delete-game-how" className="text-sm mb-2">Type <span className="font-mono text-neon-coral break-words">{deleteGameTarget.name}</span> to confirm:</p>
          <TextInput
            ref={deleteGameRef}
            id="delete-game-confirm"
            label="Game name"
            aria-describedby="delete-game-how"
            autoComplete="off"
            value={deleteGameConfirm}
            onChange={e => setDeleteGameConfirm(e.target.value)}
            placeholder={deleteGameTarget.name}
          />
        </Dialog>
      )}

      {/* v2.124.0 (C3) — the card-art editor, replacing `StylePicker`'s
          "Select Art Pack" modal. This page edits ONE ACTIVATED GAME
          (`games.*`), with the optional library twin the modal already had, so
          the target is the game row and "Set as this game's room default" is
          kept exactly as before. */}
      {styleTarget && (
        <CardStyleEditorSheet
          roomId={room.roomId}
          slug={room.roomSlug}
          roomName={room.roomName}
          target={{ kind: 'game', gameId: styleTarget.id, gameName: styleTarget.name }}
          source={{
            gameName: styleTarget.name,
            displayName: styleTarget.display_name,
            catalogueStyleId: styleTarget.catalogue_style_id,
            styleHeaderDisabled: styleTarget.style_header_disabled === 1,
            bgZoom: styleTarget.bg_zoom,
            bgPosX: styleTarget.bg_pos_x,
            bgPosY: styleTarget.bg_pos_y,
            tournamentName: styleTarget.tournament_name,
            tournamentType: styleTarget.tournament_type,
          }}
          showDefaultOption
          libraryHasDefault={libraryHasDefault}
          toast={toast}
          onApplied={fetchActiveGames}
          onClose={() => setStyleTarget(null)}
        />
      )}

      {/* Display Name Edit Modal */}
      {displayNameTarget && (
        <Dialog
          open
          onOpenChange={next => { if (!next && !displayNameSaving) setDisplayNameTarget(null); }}
          label="Display name"
          title="Edit Display Name"
          description={`Game: ${displayNameTarget.name}`}
          initialFocusRef={displayNameRef}
          footer={(
            <>
              <Button variant="secondary" onClick={() => setDisplayNameTarget(null)} disabled={displayNameSaving}>Cancel</Button>
              <Button disabled={displayNameSaving} onClick={async () => {
                setDisplayNameSaving(true);
                try {
                  await api.patch(`/rooms/${room.roomId}/admin/games/${displayNameTarget.id}/display-name`, {
                    displayName: displayNameInput.trim() || null,
                  });
                  toast(displayNameInput.trim() ? 'Display name updated' : 'Display name cleared', 'success');
                  fetchActiveGames();
                  setDisplayNameTarget(null);
                } catch (err) {
                  toast((err as Error).message, 'error');
                } finally {
                  setDisplayNameSaving(false);
                }
              }}>
                {displayNameSaving ? 'Saving...' : 'Save'}
              </Button>
            </>
          )}
        >
          <TextInput
            ref={displayNameRef}
            id="edit-display-name"
            label="Display name"
            hint="Leave empty to use game name"
            value={displayNameInput}
            onChange={e => setDisplayNameInput(e.target.value)}
            placeholder={displayNameTarget.name}
          />
        </Dialog>
      )}

      {/* AtGames join code, shown once right after create-on-save */}
      {atgamesCode && (
        <Dialog
          open
          onOpenChange={next => { if (!next) setAtgamesCode(null); }}
          label="AtGames"
          title="Created on AtGames"
          description={atgamesCode.code ? (
            <>
              Players join <span className="text-primary font-medium">{atgamesCode.name}</span> on their cabinet with this code:
            </>
          ) : 'The tournament was created, but AtGames did not return a join code. Look it up on atgames.net.'}
          footer={(
            <>
              <Button variant="secondary" onClick={() => setAtgamesCode(null)}>Done</Button>
              {atgamesCode.code && (
                <Button onClick={() => copyText(atgamesCode.code!)}>Copy code</Button>
              )}
            </>
          )}
        >
          {atgamesCode.code && (
            <div className="text-center">
              <p className="font-mono font-bold text-4xl tracking-widest text-neon-cyan mb-4 select-all break-all">{atgamesCode.code}</p>
              <p className="text-xs text-faint">It also stays on the tournament's row in the list below — click it to copy.</p>
            </div>
          )}
        </Dialog>
      )}

      {/* Run-an-event panel (v2.135.0) */}
      {roundsTarget && (
        <EventRoundsPanel
          roomId={room.roomId}
          roomSlug={room.roomSlug}
          tournament={roundsTarget}
          onClose={() => setRoundsTarget(null)}
          onChanged={fetchTournaments}
          toast={toast}
        />
      )}

      {/* Integrity panel (v2.166.0, ADR 0027) — required tables + evidence */}
      {integrityTarget && (
        <IntegrityPanel
          roomId={room.roomId}
          tournament={integrityTarget}
          onClose={() => setIntegrityTarget(null)}
          toast={toast}
        />
      )}

      {/* Roster (v2.179.0, W39, ADR 0033 §6) — invite-only entry */}
      {rosterTarget && (
        <RosterPanel
          roomId={room.roomId}
          tournament={rosterTarget}
          onClose={() => setRosterTarget(null)}
          toast={toast}
        />
      )}

      {/* Season poll queue (docs/season-format-plan.md §8.2) */}
      {seasonTarget && (
        <SeasonPanel
          roomId={room.roomId}
          tournament={seasonTarget}
          onClose={() => setSeasonTarget(null)}
          onChanged={fetchTournaments}
          toast={toast}
          roomTimezone={roomTz}
        />
      )}

      {/* Edit Modal */}
      {editTarget && (
        <Dialog
          open
          onOpenChange={next => { if (!next) void requestCloseEdit(); }}
          size="lg"
          label="Tournament"
          title="Edit Tournament"
          footer={(
            <>
              <Button variant="secondary" onClick={() => void requestCloseEdit()} disabled={editSaving}>Cancel</Button>
              <Button
                onClick={handleEditSave}
                disabled={
                  editSaving
                  || !editForm.state.name.trim()
                  || !editForm.state.tag.trim()
                  || getPlatformRuleConflicts(editForm.state.platformRules).length > 0
                  || (editForm.state.format === 'event' && hasRoundErrors(editForm.state.event))
                  || (editForm.state.format === 'rotation' && (getSeasonErrors(editForm.state.season).length > 0 || getPollErrors(editForm.state.poll, editForm.state.schedule.cron).length > 0))
                  || getIntegrityErrors(editForm.state.integrityMode, editForm.state.sanctionedRules).length > 0
                }
              >
                {editSaving ? 'Saving...' : 'Save Changes'}
              </Button>
            </>
          )}
        >
          {/* Escape in a table search's open list closes that list, not the whole form (the dialog listens on the document). */}
          <div
            onKeyDown={e => { if (e.key === 'Escape' && (e.target as HTMLElement).getAttribute('aria-expanded') === 'true') e.stopPropagation(); }}
            onPointerDownCapture={markEditTouched}
            onKeyDownCapture={markEditTouched}
            onClickCapture={markEditTouched}
            onChangeCapture={markEditTouched}
          >
            <TournamentFormFields
              state={editForm.state}
              set={editForm.set}
              platforms={platforms}
              roomId={room.roomId}
              roomTimezone={roomTz}
              lockedRounds={lockedRoundNumbers(editTarget)}
              formatLocked
            />
          </div>
          {discardDialog}
        </Dialog>
      )}

      {/* Delete Tournament Confirm — lists ACTIVE/QUEUED blockers (from the BE
          409) and offers an explicit auto-deactivate opt-in. Default behavior
          (checkbox off) is the block-with-listing; ticking it tells the BE to
          deactivate the live game(s) first, then delete. */}
      {deleteTarget && (
        <Dialog
          open
          onOpenChange={next => { if (!next && !deletingTournament) { setDeleteTarget(null); setDeleteBlockers([]); setAutoDeactivate(false); } }}
          tone="red"
          label="Delete"
          title="Delete Tournament"
          description={(
            <>
              Permanently delete <span className="text-primary font-medium">"{deleteTarget.name}"</span>? This cannot be undone.
            </>
          )}
          initialFocusRef={cancelDeleteRef}
          footer={(
            <>
              <Button
                ref={cancelDeleteRef}
                variant="secondary"
                onClick={() => { setDeleteTarget(null); setDeleteBlockers([]); setAutoDeactivate(false); }}
                disabled={deletingTournament}
              >
                Cancel
              </Button>
              <Button
                variant="danger"
                onClick={handleDelete}
                disabled={deletingTournament || (deleteBlockers.length > 0 && !autoDeactivate)}
              >
                {deletingTournament ? 'Deleting...' : 'Delete tournament'}
              </Button>
            </>
          )}
        >
          {deleteBlockers.length > 0 && (
            <>
              <p className="text-xs uppercase tracking-wider text-muted mb-1">This tournament still has live games:</p>
              <ul className="text-xs text-muted list-disc ml-5 mb-3 space-y-1">
                {deleteBlockers.map(g => (
                  <li key={g.id}>
                    {g.name}
                    <span className={`ml-1 text-xs px-1.5 py-0.5 rounded ${g.status === 'ACTIVE' ? 'bg-neon-green/15 text-neon-green' : 'bg-neon-amber/15 text-neon-amber'}`}>{g.status}</span>
                  </li>
                ))}
              </ul>
              <label className="flex items-start gap-2 text-xs text-muted cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoDeactivate}
                  onChange={e => setAutoDeactivate(e.target.checked)}
                  className="mt-0.5"
                />
                <span>Deactivate the active game(s) first, then delete this tournament. Without this, deletion is blocked.</span>
              </label>
            </>
          )}
        </Dialog>
      )}
    </div>
  );
}
