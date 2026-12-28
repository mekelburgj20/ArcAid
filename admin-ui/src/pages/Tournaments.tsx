import { useEffect, useRef, useState, type ReactNode } from 'react';
import { v4 as uuidv4 } from 'uuid';
import { api, getToken } from '../lib/api';
import { useRoom } from '../contexts/RoomContext';
import { useConfirm } from '../hooks/useConfirm';
import { useToast } from '../components/Toast';
import { Dialog } from '../components/parts/Dialog';
import Button from '../components/parts/Button';
import { TextInput } from '../components/parts/Field';
import PageShell from '../components/parts/PageShell';
import PageTitle from '../components/parts/PageTitle';
import Panel, { PanelGroup } from '../components/parts/Panel';
import { SkeletonRows } from '../components/parts/Skeleton';
import Switch from '../components/parts/Switch';
import type { JumpItem } from '../components/parts/JumpList';
import { SettingSwitchRow } from '../components/SettingRow';
import TournamentBadge from '../components/TournamentBadge';
import CardStyleEditorSheet from '../components/scoreboard/CardStyleEditorSheet';
import TournamentFormFields from '../components/TournamentForm';
import { useTournamentForm, getPlatformRuleConflicts, defaultFormStateFor } from '../components/tournamentFormState';
import { useRoomTimezone } from '../hooks/useRoomTimezone';
import { toPayload, tournamentToFormState, lockedRoundNumbers, isSeasonTournament, isPollTournament, type Tournament } from '../lib/tournamentFormPayload';
import { getSeasonErrors } from '../lib/seasonForm';
import { getPollErrors } from '../lib/pollForm';
import { deriveEventState, eventStateLabel, eventRoundCount, currentOrNextRound, formatRelative, roundTableNames } from '../lib/eventDisplay';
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

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** "3 rounds", or "1 round, 2 tables" when a round holds more than one. */
function roundsInWords(t: Tournament): string {
  const rounds = eventRoundCount(t);
  const tables = t.rounds?.length ?? 0;
  return tables > rounds ? `${count(rounds, 'round')}, ${count(tables, 'table')}` : count(rounds, 'round');
}

const hasStarted = (iso: string) => Date.now() >= Date.parse(iso);

const CHIP = 'rounded border px-2 py-0.5 text-xs whitespace-nowrap';

/** One labelled fact in a row's second line. */
function Fact({ label, children }: { label: string; children: ReactNode }) {
  return <span className="min-w-0 wrap-anywhere">{label}: <span className="text-primary">{children}</span></span>;
}

/** A tournament or a game (G22): the name and its marks, the facts, the buttons. Everything wraps, so a phone never scrolls sideways. */
function Row({ name, marks, facts, actions }: { name: string; marks?: ReactNode; facts: ReactNode; actions: ReactNode }) {
  return (
    <li className="flex min-w-0 flex-col gap-3 rounded bg-raised/60 px-3 py-3 2xl:flex-row 2xl:items-center 2xl:justify-between">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-semibold text-primary wrap-anywhere">{name}</span>
          {marks}
        </div>
        <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[13px] text-muted">{facts}</div>
      </div>
      <div role="group" aria-label={`Actions for ${name}`} className="flex flex-wrap gap-2 2xl:shrink-0 2xl:flex-nowrap">{actions}</div>
    </li>
  );
}

const ROWS = 'm-0 grid list-none gap-2 p-0';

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
          toast(`This room's AtGames account already runs "${check.tournament.name}"${until}, and AtGames allows one at a time. Turn off "Also create it on AtGames" to save without it, or wait until it ends.`, 'error');
          return;
        }
        if (check.status === 'no_account') {
          toast('This room has no AtGames account yet. Add it under Settings → AtGames, or turn off "Also create it on AtGames".', 'error');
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

  const sub = 'Everything this room runs: rotations, events and the games on the board.';
  if (loading) {
    return (
      <PageShell width="admin">
        <PageTitle title="Tournaments" sub={sub} />
        <div className="mt-6"><SkeletonRows count={5} label="Loading tournaments" /></div>
      </PageShell>
    );
  }

  // W33: a finished event takes no scores, so it is listed apart from the live ones.
  const finishedTournaments = tournaments.filter(t => !!t.event_finished_at);
  const liveTournaments = tournaments.filter(t => !t.event_finished_at);

  const askDelete = (t: Tournament) => { setDeleteTarget(t); setDeleteBlockers([]); setAutoDeactivate(false); };
  const askDeleteGame = (g: DeletableGame) => { setDeleteGameTarget(g); setDeleteGameConfirm(''); };
  const openStyle = async (g: ActiveGame) => {
    try {
      const libStyle = await api.get<{ catalogueStyleId: string | null }>(`/rooms/${room.roomId}/game_library/${encodeURIComponent(g.name)}/style`);
      setLibraryHasDefault(!!libStyle.catalogueStyleId);
    } catch { setLibraryHasDefault(false); }
    setStyleTarget(g);
  };

  const jump: JumpItem[] = [
    { id: 'tournaments-running', title: 'Running', tone: 'cyan' },
    ...(finishedTournaments.length > 0 ? [{ id: 'tournaments-finished', title: 'Finished', tone: 'ice' } as JumpItem] : []),
    { id: 'tournaments-games', title: 'Games', tone: 'pink' },
    { id: 'tournaments-new', title: 'New tournament', tone: 'violet' },
  ];

  const liveRow = (t: Tournament) => {
    const isEvent = t.format === 'event';
    const state = deriveEventState(t);
    const chip = state ? eventStateLabel(state, t) : null;
    const tone = chip?.tone === 'live' ? 'bg-neon-magenta/15 text-neon-magenta border-neon-magenta/40'
      : chip?.tone === 'soon' ? 'bg-neon-cyan/15 text-neon-cyan border-neon-cyan/40'
      : chip?.tone === 'done' ? 'bg-border/30 text-muted border-border'
      : 'bg-neon-amber/15 text-neon-amber border-neon-amber/40';
    const round = isEvent ? currentOrNextRound(t) : null;
    const roundLive = !!round && hasStarted(round.scheduled_start_at);
    const info = runInfo[t.id];
    const outcome = info?.lastRun?.outcome;
    let tz: string | undefined;
    try { tz = JSON.parse(t.cadence)?.timezone; } catch { /* fall back to browser-local */ }
    return (
      <Row
        key={t.id}
        name={t.name}
        marks={(
          <>
            <TournamentBadge type={t.type} />
            {/* An event is `is_active = 0` once it FINISHES, which is not
                the same thing as an admin pausing it. Showing "Paused"
                there would read as a mistake the admin needs to fix. */}
            {t.is_active === 0 && !chip && <span className={`${CHIP} bg-border/30 text-muted border-border`}>Paused</span>}
            {chip && <span className={`${CHIP} ${tone}`}>{chip.text}</span>}
            {t.season && t.season.table_count != null && (
              <span className={`${CHIP} bg-neon-purple/15 text-neon-purple border-neon-purple/40`}>
                {t.season.finished
                  ? 'Season finished'
                  : `Season ${Math.min((t.season.tables_done ?? 0) + 1, t.season.table_count)}/${t.season.table_count}${t.season.paused ? ' · paused' : ''}`}
              </span>
            )}
            {t.season && t.season.table_count == null && t.season.poll_picks && (
              <span className={`${CHIP} bg-neon-purple/15 text-neon-purple border-neon-purple/40`}>Poll</span>
            )}
            {isEvent && t.atgames_invite_code && (
              <Button
                variant="secondary" size="xs" onClick={() => copyText(t.atgames_invite_code!)}
                title="AtGames join code: players type it on their cabinet. Press to copy."
              >AtGames code <span className="font-mono font-bold">{t.atgames_invite_code}</span></Button>
            )}
          </>
        )}
        facts={(
          <>
            <span>{t.mode === 'pinball' ? 'Pinball' : 'Video Game'}</span>
            {/* An event has no cron to display: show the round that matters instead. */}
            {!isEvent ? <Fact label="Schedule">{formatCadenceDisplay(t.cadence)}</Fact>
              : round ? (
                <Fact label={`Round ${round.round_no}`}>
                  {roundLive ? 'ends' : 'starts'} {formatRelative(roundLive ? round.scheduled_end_at : round.scheduled_start_at)}
                  {roundTableNames(t, round.round_no) && ` (${roundTableNames(t, round.round_no)})`}
                </Fact>
              ) : <span>All rounds done</span>}
            {isEvent ? <span>{roundsInWords(t)}</span> : <Fact label="Slots">{t.max_active_games ?? 1}</Fact>}
            <Fact label="Position">{t.display_order ?? 0}</Fact>
            {/* Rotation maintenance never runs an event (W33): its clock is the EventScheduler. */}
            {!isEvent && info?.lastRun && (
              <span className="min-w-0 wrap-anywhere" title={info.lastRun.summary || undefined}>
                Last run: <span className={outcome === 'error' ? 'text-neon-coral' : outcome === 'skipped' ? 'text-primary' : 'text-neon-green'}>
                  {outcome === 'error' ? 'Error' : outcome === 'skipped' ? 'Skipped' : 'OK'} · {formatRunAgo(info.lastRun.finishedAt)}
                </span>
              </span>
            )}
            {!isEvent && t.is_active !== 0 && info?.nextFireAt && <Fact label="Next run">{formatNextFire(info.nextFireAt, tz)}</Fact>}
          </>
        )}
        actions={(
          <>
            {/* Pause/Resume drives the maintenance cron, which an event does
                not have — and resuming a FINISHED event would unfreeze its
                result. Events get Rounds instead. */}
            {isEvent ? (
              <Button variant="secondary" size="sm" onClick={() => setRoundsTarget(t)}>Rounds</Button>
            ) : (
              <Button variant="secondary" size="sm" onClick={() => handlePauseToggle(t)} disabled={pausingId === t.id}>
                {pausingId === t.id ? '...' : (t.is_active === 0 ? 'Resume' : 'Pause')}
              </Button>
            )}
            {(isSeasonTournament(t) || isPollTournament(t)) && (
              <Button variant="secondary" size="sm" onClick={() => setSeasonTarget(t)}>{isSeasonTournament(t) ? 'Season' : 'Polls'}</Button>
            )}
            <Button variant="secondary" size="sm" onClick={() => setIntegrityTarget(t)}
              title={t.integrity_mode === 'sanctioned' ? 'Sanctioned play: required tables and evidence' : 'Open play: required tables and evidence'}>
              Integrity
            </Button>
            {t.entry_mode === 'invited' && (
              <Button variant="secondary" size="sm" onClick={() => setRosterTarget(t)}
                title="Invite-only: the roster, invite link and requests to join">
                Roster
              </Button>
            )}
            <Button variant="secondary" size="sm" onClick={() => openEdit(t)}>Edit</Button>
            <Button variant="danger" size="sm" onClick={() => askDelete(t)}>Delete</Button>
          </>
        )}
      />
    );
  };

  const finishedRow = (t: Tournament) => {
    let tz = roomTz;
    try { tz = JSON.parse(t.cadence)?.timezone || roomTz; } catch { /* room zone */ }
    return (
      <Row
        key={t.id}
        name={t.name}
        marks={<TournamentBadge type={t.type} />}
        facts={(
          <>
            <span>Ended {formatInZone(t.event_finished_at, tz)}, not accepting scores</span>
            <span>{roundsInWords(t)}</span>
          </>
        )}
        actions={(
          <>
            <Button variant="secondary" size="sm" onClick={() => setRoundsTarget(t)}>Rounds</Button>
            <Button variant="secondary" size="sm" onClick={() => setIntegrityTarget(t)}>Integrity</Button>
            <Button variant="danger" size="sm" onClick={() => askDelete(t)}>Delete</Button>
          </>
        )}
      />
    );
  };

  return (
    <PageShell width="admin">
      <PageTitle
        title="Tournaments"
        sub={sub}
        actions={(
          <span className="flex flex-wrap gap-2">
            <Button variant="secondary" size="sm" onClick={handleReorderLineup} disabled={reordering}>
              {reordering ? 'Reordering...' : 'Sync iScored Lineup'}
            </Button>
            <Button variant="secondary" size="sm" onClick={handleReloadScheduler} disabled={reloadingScheduler}>
              {reloadingScheduler ? 'Refreshing...' : 'Refresh Schedules'}
            </Button>
          </span>
        )}
      />

      <PageShell width="admin" jump={jump} className="mt-6">
        <PanelGroup id="tournaments-running" tone="cyan" title="Running" sub="Rotations and events that take scores, or will.">
          <Panel wide title={`Tournaments (${liveTournaments.length})`}>
            {liveTournaments.length === 0 ? (
              <p className="text-sm text-muted">
                {finishedTournaments.length > 0 ? 'Nothing is running.' : 'No tournaments yet.'} Set one up under New tournament.
              </p>
            ) : <ul className={ROWS}>{liveTournaments.map(liveRow)}</ul>}
          </Panel>
        </PanelGroup>

        {/* W33: a FINISHED event is not an active tournament. It takes no scores
            (the open-card rule, src/utils/openCard.ts), so listing it beside the
            live ones read as "still running". */}
        {finishedTournaments.length > 0 && (
          <PanelGroup id="tournaments-finished" tone="ice" title="Finished" sub="Events that have ended.">
            <Panel wide title={`Events (${finishedTournaments.length})`}>
              <ul className={ROWS}>{finishedTournaments.map(finishedRow)}</ul>
            </Panel>
          </PanelGroup>
        )}

        <PanelGroup id="tournaments-games" tone="pink" title="Games" sub="What players see on the scoreboard.">
          <Panel wide title={`Active games (${activeGames.length})`}>
            {activeGames.length === 0 ? (
              <p className="text-sm text-muted">No game is active. A tournament puts one here when its next round starts.</p>
            ) : (
              <ul className={ROWS}>
                {activeGames.map(g => (
                  <Row
                    key={g.id}
                    name={g.display_name || g.name}
                    marks={<TournamentBadge type={g.tournament_type} />}
                    facts={(
                      <>
                        <span className="wrap-anywhere">{g.tournament_name}</span>
                        {g.display_name && <Fact label="Library name">{g.name}</Fact>}
                        {g.start_date && <Fact label="Started">{new Date(g.start_date).toLocaleString()}</Fact>}
                        <Fact label="iScored">{g.iscored_id ? 'Linked' : 'No'}</Fact>
                        <Fact label="Style">{g.catalogue_style_id ? 'Set' : 'None'}</Fact>
                      </>
                    )}
                    actions={(
                      <>
                        <Button variant="secondary" size="sm" onClick={() => {
                          setDisplayNameTarget(g);
                          setDisplayNameInput(g.display_name || '');
                        }}>Edit</Button>
                        <Button variant="secondary" size="sm" onClick={() => void openStyle(g)}>Style</Button>
                        <Button variant="danger" size="sm" onClick={() => setDeactivateTarget(g)}>Deactivate</Button>
                        <Button variant="danger" size="sm" onClick={() => askDeleteGame(g)}>Delete</Button>
                      </>
                    )}
                  />
                ))}
              </ul>
            )}
          </Panel>

          {/* Retained completed games sit on the public leaderboard until the
              tournament's cleanup_rule fires (mode='scheduled' or 'retain' count>0).
              Surfaces them so admins can Delete one before the scheduled cleanup. */}
          <Panel wide title={`Finished games still showing (${retainedCompleted.length})`}>
            <p className="mb-4 text-sm text-muted">
              They leave the scoreboard at the tournament's next cleanup. Delete one to take it off now.
            </p>
            {retainedCompleted.length === 0 ? (
              <p className="text-sm text-muted">No finished games are on the scoreboard.</p>
            ) : (
              <ul className={ROWS}>
                {retainedCompleted.map(g => (
                  <Row
                    key={g.id}
                    name={g.display_name || g.name}
                    marks={<TournamentBadge type={g.tournament_type} />}
                    facts={(
                      <>
                        <span className="wrap-anywhere">{g.tournament_name}</span>
                        {g.display_name && <Fact label="Library name">{g.name}</Fact>}
                        {g.end_date && <Fact label="Ended">{new Date(g.end_date).toLocaleString()}</Fact>}
                        <Fact label="iScored">{g.iscored_id ? 'Linked (locked)' : 'Cleared'}</Fact>
                      </>
                    )}
                    actions={<Button variant="danger" size="sm" onClick={() => askDeleteGame(g)}>Delete</Button>}
                  />
                ))}
              </ul>
            )}
          </Panel>
        </PanelGroup>

        <PanelGroup id="tournaments-new" tone="violet" title="New tournament" sub="A rotation that keeps going, or an event with set rounds.">
          <Panel wide title="Create a tournament">
            <TournamentFormFields
              state={createForm.state}
              set={createForm.set}
              platforms={platforms}
              roomId={room.roomId}
              roomTimezone={roomTz}
            />
            {createForm.state.format === 'event' && (
              <SettingSwitchRow
                className="mb-5"
                label="Also create it on AtGames"
                help={createForm.state.maxAttempts != null
                  ? 'Not available with limited attempts: AtGames cannot report game starts, so its scores are refused on a limited event.'
                  : "Saving also creates the AtGames private tournament and shows the join code players type on their cabinet. It uses this room's AtGames account (Room Settings), and every table needs an AtGames match."}
              >
                <Switch
                  label="Also create it on AtGames"
                  checked={createOnAtGames && createForm.state.maxAttempts == null}
                  disabled={createForm.state.maxAttempts != null}
                  onChange={setCreateOnAtGames}
                />
              </SettingSwitchRow>
            )}
            <Button
              onClick={handleCreate}
              disabled={
                !createForm.state.name.trim()
                || !createForm.state.tag.trim()
                || getPlatformRuleConflicts(createForm.state.platformRules).length > 0
                // A misconfigured round can only be rejected server-side, so gate
                // here rather than letting the admin discover it on save.
                || (createForm.state.format === 'event' && hasRoundErrors(createForm.state.event))
                || (createForm.state.format === 'rotation' && (getSeasonErrors(createForm.state.season).length > 0 || getPollErrors(createForm.state.poll, createForm.state.schedule.cron).length > 0))
                || getIntegrityErrors(createForm.state.sanctionedRules).length > 0
              }
            >
              Create Tournament
            </Button>
          </Panel>
        </PanelGroup>
      </PageShell>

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
              <p className="text-[13px] text-muted">It also stays on the tournament's row on this page. Press it there to copy it.</p>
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
                  || getIntegrityErrors(editForm.state.sanctionedRules).length > 0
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
    </PageShell>
  );
}
