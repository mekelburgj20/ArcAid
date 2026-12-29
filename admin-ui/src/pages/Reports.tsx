import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../lib/api';
import { useDepsChanged } from '../hooks/useDepsChanged';
import PageShell from '../components/parts/PageShell';
import PageTitle from '../components/parts/PageTitle';
import Panel from '../components/parts/Panel';
import Switch from '../components/parts/Switch';
import { RailTabs } from '../components/parts/Tabs';
import { tabPanelProps } from '../components/parts/tabPanel';
import { SkeletonRows } from '../components/parts/Skeleton';
import ConfirmModal from '../components/ConfirmModal';
import { Dialog } from '../components/parts/Dialog';
import Button, { ButtonLink } from '../components/parts/Button';
import { TextInput } from '../components/parts/Field';
import { useToast } from '../components/Toast';
import { parseServerDate, relativeTimeFrom } from '../lib/format';
import { nameOrId } from '../lib/nameOrId';
import { BAN_DELETE_TEXT, BAN_HIDE_TEXT, banLiftedText, type LiftResult } from '../lib/banText';

/**
 * S22 content moderation — super-admin Reports queue.
 *
 * Phase 1 (v2.43.0): three tabs — Rooms | Player Names (both backed by the
 * content_reports table via ContentReportService) | Scores (the
 * pre-existing score_reports admin endpoints, wired to a UI for the first
 * time). Modeled on JoinRequests.tsx's structure (pending list + resolved
 * history, NeonCard/NeonButton) plus GlobalCatalogue.tsx's feedback-queue
 * pattern (open/resolved toggle, per-row resolution note).
 *
 * Phase 2 (v2.44.0) adds the remediation "teeth": a fourth Bans tab (list +
 * add-ban form + lift, backed by the Phase-1 bans endpoints which had no UI
 * consumer yet), a "Suspend room" quick action on room-report rows, and
 * "Reset display name" / "Ban identity" quick actions on player-name rows.
 *
 * v2.47.0 (S22 follow-ups Workstream 2) adds a fifth Comments tab — flagged
 * `game_comments` rows (CommentReportService), super-admin-only per contract
 * decision 6 (room-admin visibility is future work). Actions: Dismiss (no
 * content action) / Remove (deletes the comment, confirm dialog first).
 */

type ReportTab = 'rooms' | 'names' | 'scores' | 'bans' | 'comments';

interface ContentReportRow {
  id: number;
  target_type: 'room' | 'player_name';
  target_key: string;
  game_room_id: string | null;
  target_user_id: string | null;
  target_name: string | null;
  reporter_user_id: string;
  reason: string | null;
  created_at: string;
  resolved_at: string | null;
  resolved_by: string | null;
  resolved_by_name: string | null;
  resolution: string | null;
  room_name: string | null;
  room_slug: string | null;
  /** S22 Phase 2 (v2.44.0) — hides "Suspend room" once already suspended. */
  room_suspended_at: string | null;
  reporter_display_name: string | null;
  reporter_username: string | null;
  target_display_name: string | null;
  target_username: string | null;
}

interface ScoreReportRow {
  id: string;
  score_id: string;
  reporter_discord_id: string;
  reason: string | null;
  created_at: string;
  resolved_at: string | null;
  resolved_by: string | null;
  resolved_by_name: string | null;
  resolution: string | null;
  global_game_id: string | null;
  player_id: string | null;
  iscored_username: string | null;
  score: number | null;
  origin_type: string | null;
  score_deleted_at: string | null;
  game_name: string | null;
  /** v2.49.0 — resolved via user_profiles. */
  reporter_display_name: string | null;
  reporter_username: string | null;
  /** S23.6 — which table `score_id` points at. 'global' for every pre-S23 row. */
  score_source: 'global' | 'room_history';
  /** S23.6 — the reporting room for 'room_history' rows; null for global. */
  game_room_id: string | null;
  room_name: string | null;
}

/** v2.47.0 (S22 follow-ups Workstream 2) — mirrors CommentReportEnriched. */
interface CommentReportRow {
  id: number;
  comment_id: number;
  reporter_discord_id: string;
  reason: string | null;
  created_at: string;
  resolved_at: string | null;
  resolved_by: string | null;
  resolved_by_name: string | null;
  resolution: string | null;
  /** D6 - the words as reported; the author may have edited or deleted them since. */
  reported_body: string | null;
  /** As it reads now; null once deleted. */
  comment_body: string | null;
  comment_edited_at: string | null;
  comment_deleted_at: string | null;
  comment_type: 'comment' | 'tip' | null;
  comment_display_name: string | null;
  comment_user_id: string | null;
  game_name: string | null;
  game_room_id: string | null;
  room_name: string | null;
  room_slug: string | null;
  /** v2.49.0 — resolved via user_profiles. */
  reporter_display_name: string | null;
  reporter_username: string | null;
}

/** S22 Phase 2 (v2.44.0) — mirrors ScoreReportService's UserBan shape.
 *  v2.49.0: game_room_id + resolved display fields (UserBanEnriched). */
interface BanRow {
  id: string;
  discord_user_id: string;
  reason: string | null;
  banned_by: string;
  banned_at: string;
  expires_at: string | null;
  lifted_at: string | null;
  lifted_by: string | null;
  game_room_id: string | null;
  room_name: string | null;
  discord_user_display_name: string | null;
  discord_user_username: string | null;
  banned_by_display_name: string | null;
  banned_by_username: string | null;
  lifted_by_display_name: string | null;
  lifted_by_username: string | null;
}

const timeAgo = relativeTimeFrom;

/** Every resolve records who did it, so a resolved report that names nobody lost its account. */
function resolverLabel(r: { resolved_by: string | null; resolved_by_name: string | null }): string {
  return nameOrId(r.resolved_by_name, null, r.resolved_by || 'DELETED');
}

function reporterLabel(r: ContentReportRow): string {
  return nameOrId(r.reporter_display_name, r.reporter_username, r.reporter_user_id);
}

/**
 * m1 fix (S22 Phase 1 adversarial review): the headline for a player_name
 * report must be the `target_name` SNAPSHOT — the offending string as
 * reported at the time — not the target's current resolved profile
 * identity. A player can rename after being reported; the report is about
 * the name they used, not whoever they are now. The resolved identity (when
 * known) renders as secondary context via `targetCurrentIdentity`.
 */
function targetHeadline(r: ContentReportRow): string {
  return r.target_name || 'Unknown name';
}

/** Current resolved profile identity, if different from the reported snapshot — secondary context only. */
function targetCurrentIdentity(r: ContentReportRow): string | null {
  const current = r.target_display_name || r.target_username || null;
  if (!current || current === r.target_name) return null;
  return current;
}

/** S22 Phase 2 (v2.44.0) — client-side status derivation for the Bans tab. */
function banStatus(b: BanRow): 'active' | 'expired' | 'lifted' {
  if (b.lifted_at) return 'lifted';
  if (b.expires_at && (parseServerDate(b.expires_at)?.getTime() ?? 0) <= Date.now()) return 'expired';
  return 'active';
}

/** v2.49.0 — Bans tab scope column: "Global" or the owning room's name. */
function banScopeLabel(b: BanRow): string {
  return b.game_room_id ? (b.room_name || 'Unknown room') : 'Global';
}

/** S23.6 — Scores tab scope column, mirroring `banScopeLabel`: a report is
 *  either against a Global Scoreboard score or against one room's score. */
function scoreScopeLabel(r: ScoreReportRow): string {
  return r.score_source === 'room_history' ? (r.room_name || 'Unknown room') : 'Global';
}

const TABS: Array<{ id: ReportTab; label: string }> = [
  { id: 'rooms', label: 'Rooms' },
  { id: 'names', label: 'Player Names' },
  { id: 'scores', label: 'Scores' },
  { id: 'comments', label: 'Comments' },
  { id: 'bans', label: 'Bans' },
];

type ConfirmAction =
  | { kind: 'hard-delete'; report: ScoreReportRow }
  | { kind: 'score-ban'; report: ScoreReportRow }
  | { kind: 'suspend-room'; report: ContentReportRow }
  | { kind: 'reset-name'; report: ContentReportRow }
  | { kind: 'ban-identity'; report: ContentReportRow }
  | { kind: 'remove-comment'; report: CommentReportRow }
  | { kind: 'lift-ban'; ban: BanRow };

export default function Reports() {
  const { toast } = useToast();
  const [tab, setTab] = useState<ReportTab>('rooms');
  const [showResolved, setShowResolved] = useState(false);

  const [contentPending, setContentPending] = useState<ContentReportRow[]>([]);
  const [contentResolved, setContentResolved] = useState<ContentReportRow[]>([]);
  const [scorePending, setScorePending] = useState<ScoreReportRow[]>([]);
  const [scoreResolved, setScoreResolved] = useState<ScoreReportRow[]>([]);
  const [commentPending, setCommentPending] = useState<CommentReportRow[]>([]);
  const [commentResolved, setCommentResolved] = useState<CommentReportRow[]>([]);
  const [bans, setBans] = useState<BanRow[]>([]);

  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  // Rooms and Player Names share one list: only the newest read may fill it.
  const readSeq = useRef(0);
  // One action at a time: every action button waits for the running one, whose end clears this and the question.
  const [actingOn, setActingOn] = useState<string | number | null>(null);
  const [resolutionNotes, setResolutionNotes] = useState<Record<string, string>>({});
  const [confirmTarget, setConfirmTarget] = useState<ConfirmAction | null>(null);
  const suspendReasonRef = useRef<HTMLInputElement>(null);
  // m9 fix (S22 Phase 2 adversarial review) — each confirm-with-input modal
  // (score-ban / suspend-room / ban-identity) gets its OWN reason/duration
  // state. Previously score-ban and ban-identity shared one `banReason` +
  // `banDurationDays` pair, so a duration typed for one report could bleed
  // into a DIFFERENT report's ban if the admin opened a second modal without
  // the first one's `finally` block having cleared it (e.g. via Cancel,
  // which never cleared state at all). Reset explicitly on both open (the
  // "open*" helpers below) and cancel.
  const [scoreBanDurationDays, setScoreBanDurationDays] = useState('');
  const [scoreBanReason, setScoreBanReason] = useState('');
  const [suspendReason, setSuspendReason] = useState('');
  const [banIdentityDurationDays, setBanIdentityDurationDays] = useState('');
  const [banIdentityReason, setBanIdentityReason] = useState('');
  // Inline "done" feedback for Reset display name (contract: "show the
  // result inline" — the report row itself doesn't disappear until
  // separately dismissed/resolved, so this renders next to it).
  const [resetResults, setResetResults] = useState<Record<number, string>>({});

  // Bans tab — standalone add-ban form fields.
  const [banFormId, setBanFormId] = useState('');
  const [banFormDuration, setBanFormDuration] = useState('');
  const [banFormReason, setBanFormReason] = useState('');
  // Ban → content cascade (ROADMAP "Player Self-Service + Moderation" §C).
  // Default mirrors the server default (ScoreReportService.ban/banUser).
  const [banFormContentAction, setBanFormContentAction] = useState<'hide' | 'delete' | 'leave'>('hide');
  const [addingBan, setAddingBan] = useState(false);

  const contentType = tab === 'rooms' ? 'room' : tab === 'names' ? 'player_name' : null;

  // The tab's read sets state in its promise callbacks (X8.2). Another tab
  // is loading from the render that switches to it; a reload after an
  // action keeps the list on screen until the answer arrives.
  const readReports = useCallback(() => {
    const seq = ++readSeq.current;
    const newest = () => seq === readSeq.current;
    let read: Promise<void>;
    if (tab === 'bans') {
      read = api.get<BanRow[]>('/admin/bans').then(list => { if (newest()) setBans(list || []); });
    } else if (tab === 'comments') {
      read = Promise.all([
        api.get<CommentReportRow[]>('/admin/comment-reports?status=pending'),
        api.get<CommentReportRow[]>('/admin/comment-reports?status=resolved'),
      ]).then(([pending, resolved]) => {
        if (!newest()) return;
        setCommentPending(pending || []);
        setCommentResolved(resolved || []);
      });
    } else if (contentType) {
      read = Promise.all([
        api.get<ContentReportRow[]>(`/admin/reports?type=${contentType}&status=pending`),
        api.get<ContentReportRow[]>(`/admin/reports?type=${contentType}&status=resolved`),
      ]).then(([pending, resolved]) => {
        if (!newest()) return;
        setContentPending(pending || []);
        setContentResolved(resolved || []);
      });
    } else {
      read = Promise.all([
        api.get<ScoreReportRow[]>('/admin/score-reports?status=pending'),
        api.get<ScoreReportRow[]>('/admin/score-reports?status=resolved'),
      ]).then(([pending, resolved]) => {
        if (!newest()) return;
        setScorePending(pending || []);
        setScoreResolved(resolved || []);
      });
    }
    return read
      .then(() => { if (newest()) setFailed(false); })
      .catch(() => { if (newest()) setFailed(true); })
      .finally(() => { if (newest()) setLoading(false); });
  }, [tab, contentType]);
  const tabChanged = useDepsChanged([tab]);
  if (tabChanged) setLoading(true);

  useEffect(() => { readReports(); }, [readReports]);

  const handleDismissContent = async (id: number) => {
    setActingOn(id);
    try {
      await api.post(`/admin/reports/${id}/dismiss`, {});
      toast('Report dismissed', 'success');
      await readReports();
    } catch {
      toast('Failed to dismiss report', 'error');
    } finally {
      setActingOn(null);
    }
  };

  const handleResolveContent = async (id: number) => {
    const resolution = resolutionNotes[id]?.trim();
    if (!resolution) {
      toast('Enter a resolution note first', 'error');
      return;
    }
    setActingOn(id);
    try {
      await api.post(`/admin/reports/${id}/resolve`, { resolution });
      toast('Report resolved', 'success');
      setResolutionNotes((prev) => { const next = { ...prev }; delete next[id]; return next; });
      await readReports();
    } catch {
      toast('Failed to resolve report', 'error');
    } finally {
      setActingOn(null);
    }
  };

  const handleScoreAction = async (
    reportId: string,
    action: 'dismiss' | 'soft-delete' | 'hard-delete' | 'ban',
    body?: Record<string, unknown>,
  ) => {
    setActingOn(reportId);
    try {
      await api.post(`/admin/score-reports/${reportId}/${action}`, body || {});
      toast(
        action === 'dismiss' ? 'Report dismissed'
          : action === 'soft-delete' ? 'Score hidden'
          : action === 'hard-delete' ? 'Score permanently deleted'
          : 'Player banned',
        'success',
      );
      await readReports();
    } catch (err) {
      // m6 (S22 Phase 1 adversarial review) — surface the server's actual
      // message (e.g. "Cannot ban an iScored-synced name...") instead of a
      // generic failure toast, so the admin knows WHY the action was rejected.
      toast(err instanceof Error ? err.message : 'Action failed', 'error');
    } finally {
      setActingOn(null);
      setConfirmTarget(null);
      setScoreBanDurationDays('');
      setScoreBanReason('');
    }
  };

  /** S22 Phase 2 (v2.44.0) — "Suspend room" quick action from a room report. */
  const handleSuspendRoom = async (report: ContentReportRow) => {
    if (!report.game_room_id) return;
    setActingOn(report.id);
    try {
      await api.post(`/admin/rooms/${report.game_room_id}/suspend`, { reason: suspendReason.trim() || undefined });
      toast('Room suspended', 'success');
      await readReports();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to suspend room', 'error');
    } finally {
      setActingOn(null);
      setConfirmTarget(null);
      setSuspendReason('');
    }
  };

  /** S22 Phase 2 (v2.44.0) — "Reset display name" quick action from a player_name report. */
  const handleResetDisplayName = async (report: ContentReportRow) => {
    if (!report.target_user_id) return;
    setActingOn(report.id);
    try {
      await api.patch(`/admin/users/${report.target_user_id}/display-name`, { displayName: null });
      setResetResults((prev) => ({ ...prev, [report.id]: 'Display name cleared.' }));
      toast('Display name reset', 'success');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to reset display name', 'error');
    } finally {
      setActingOn(null);
      setConfirmTarget(null);
    }
  };

  /** S22 Phase 2 (v2.44.0) — "Ban identity" quick action from a player_name report. */
  const handleBanIdentity = async (report: ContentReportRow) => {
    if (!report.target_user_id) return;
    setActingOn(report.id);
    try {
      await api.post('/admin/bans', {
        discordUserId: report.target_user_id,
        durationDays: banIdentityDurationDays ? parseInt(banIdentityDurationDays, 10) : null,
        reason: banIdentityReason.trim() || undefined,
      });
      toast('Identity banned', 'success');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to ban identity', 'error');
    } finally {
      setActingOn(null);
      setConfirmTarget(null);
      setBanIdentityDurationDays('');
      setBanIdentityReason('');
    }
  };

  // m9 fix (S22 Phase 2 adversarial review) — dedicated "open" helpers so
  // each confirm-with-input modal starts from a clean slate every time,
  // regardless of what a PREVIOUS open/cancel left behind.
  const openScoreBanModal = (report: ScoreReportRow) => {
    setScoreBanDurationDays('');
    setScoreBanReason('');
    setConfirmTarget({ kind: 'score-ban', report });
  };
  const openSuspendRoomModal = (report: ContentReportRow) => {
    setSuspendReason('');
    setConfirmTarget({ kind: 'suspend-room', report });
  };
  const openBanIdentityModal = (report: ContentReportRow) => {
    setBanIdentityDurationDays('');
    setBanIdentityReason('');
    setConfirmTarget({ kind: 'ban-identity', report });
  };

  /** v2.47.0 (S22 follow-ups Workstream 2) — Comments tab: dismiss (no content action). */
  const handleDismissComment = async (id: number) => {
    setActingOn(id);
    try {
      await api.post(`/admin/comment-reports/${id}/dismiss`, {});
      toast('Report dismissed', 'success');
      await readReports();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to dismiss report', 'error');
    } finally {
      setActingOn(null);
    }
  };

  /** v2.47.0 (S22 follow-ups Workstream 2) — Comments tab: remove (deletes the comment). */
  const handleRemoveComment = async (report: CommentReportRow) => {
    setActingOn(report.id);
    try {
      await api.post(`/admin/comment-reports/${report.id}/remove`, {});
      toast('Comment removed', 'success');
      await readReports();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to remove comment', 'error');
    } finally {
      setActingOn(null);
      setConfirmTarget(null);
    }
  };

  /** S22 Phase 2 (v2.44.0) — Bans tab: lift an active ban. */
  const handleLiftBan = async (ban: BanRow) => {
    setActingOn(ban.id);
    try {
      const result = await api.post<LiftResult>(`/admin/bans/${ban.id}/lift`, {});
      toast(banLiftedText(result), 'success');
      await readReports();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to lift ban', 'error');
    } finally {
      setActingOn(null);
      setConfirmTarget(null);
    }
  };

  /** S22 Phase 2 (v2.44.0) — Bans tab: standalone add-ban form. */
  const handleAddBan = async () => {
    const id = banFormId.trim();
    if (!id) return;
    setAddingBan(true);
    try {
      await api.post('/admin/bans', {
        discordUserId: id,
        durationDays: banFormDuration ? parseInt(banFormDuration, 10) : null,
        reason: banFormReason.trim() || undefined,
        contentAction: banFormContentAction,
      });
      toast('Identity banned', 'success');
      setBanFormId('');
      setBanFormDuration('');
      setBanFormReason('');
      setBanFormContentAction('hide');
      await readReports();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to ban identity', 'error');
    } finally {
      setAddingBan(false);
    }
  };

  const contentRows = showResolved ? contentResolved : contentPending;
  const scoreRows = showResolved ? scoreResolved : scorePending;
  const commentRows = showResolved ? commentResolved : commentPending;
  const busy = actingOn !== null;
  const status = loading ? <SkeletonRows count={3} label="Loading reports" />
    : failed ? <p className="text-sm ink-danger" role="alert">Could not load this list. Reload the page to try again.</p>
    : null;
  const resolvedLine = (r: { resolved_by: string | null; resolved_by_name: string | null; resolution: string | null; resolved_at: string | null }) =>
    showResolved && <Line>Resolved by {resolverLabel(r)} ({r.resolution}) · {r.resolved_at && timeAgo(r.resolved_at)}</Line>;
  const list = (empty: string, rows: ReactNode[]) => (
    <Panel title={showResolved ? 'Resolved' : 'Pending'}>
      {status ?? (rows.length === 0
        ? <p className="text-sm text-muted">{showResolved ? 'No resolved reports yet.' : empty}</p>
        : <ul className="m-0 list-none space-y-2 p-0" aria-label={showResolved ? 'Resolved reports' : 'Pending reports'}>{rows}</ul>)}
    </Panel>
  );

  return (
    <PageShell width="admin">
      <PageTitle title="Reports" sub="What players reported, and who is banned. Dismiss a report that needs nothing; resolve one with a note once you have acted." />
      <div className="mt-6 mb-5 flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div className="min-w-0 flex-1 basis-80"><RailTabs label="Reports" idPrefix="reports" tabs={TABS} value={tab} onChange={id => setTab(id as ReportTab)} /></div>
        {tab !== 'bans' && (
          <div className="flex items-center gap-3">
            <span className="text-sm text-muted">Show resolved</span>
            <Switch label="Show resolved" checked={showResolved} onChange={setShowResolved} />
          </div>
        )}
      </div>

      <div {...tabPanelProps('reports', tab)} className="grid gap-5">
      {tab === 'bans' ? (<>
          <Panel title="Ban an identity">
            <form className="space-y-5" onSubmit={e => { e.preventDefault(); void handleAddBan(); }}>
              <div className="grid gap-x-6 gap-y-5 lg:grid-cols-3">
                <TextInput
                  id="ban-identity" label="Login ID" value={banFormId} placeholder="123456789012345678"
                  hint="A Discord ID, or google: followed by the Google ID. A name that only came from iScored has no login to ban: delete its scores instead."
                  onChange={(e) => setBanFormId(e.target.value)}
                />
                <TextInput
                  id="ban-form-days" label="Days" optional type="number" min={1} value={banFormDuration} placeholder="Permanent"
                  onChange={(e) => setBanFormDuration(e.target.value)}
                />
                <TextInput
                  id="ban-form-reason" label="Reason" optional value={banFormReason} maxLength={500}
                  onChange={(e) => setBanFormReason(e.target.value)}
                />
              </div>
              <fieldset className="mx-0 min-w-0 border-0 p-0">
                <legend className="part-field__label">Their scores in rooms, and their comments</legend>
                <p className="mt-1 text-[13px] text-muted">Whichever you pick, their scores are off the Global Scoreboard until the ban ends.</p>
                <div className="mt-2 space-y-1">
                  {([
                    ['hide', 'Hide their existing content', BAN_HIDE_TEXT],
                    ['delete', 'Delete', BAN_DELETE_TEXT],
                    ['leave', 'Leave visible', 'No change: their existing scores in rooms and their comments stay up.'],
                  ] as const).map(([value, label, about]) => (
                    <label key={value} className="flex min-h-11 cursor-pointer items-start gap-3 py-1.5 text-sm">
                      <input type="radio" name="banFormContentAction" className="mt-1" checked={banFormContentAction === value} onChange={() => setBanFormContentAction(value)} />
                      <span className="min-w-0">
                        <span className="font-semibold text-primary">{label}</span>
                        <span className="block text-[13px] text-muted">{about}</span>
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>
              <Button type="submit" variant="danger" size="sm" disabled={addingBan || !banFormId.trim()}>{addingBan ? 'Banning...' : 'Ban Identity'}</Button>
            </form>
          </Panel>

          <Panel title="All bans">
            {status ?? (bans.length === 0 ? (
              <p className="text-sm text-muted">No bans yet.</p>
            ) : (
              <ul className="m-0 list-none space-y-2 p-0" aria-label="Bans">
                {bans.map((b) => {
                  const state = banStatus(b);
                  const who = nameOrId(b.discord_user_display_name, b.discord_user_username, b.discord_user_id);
                  return (
                    <ReportRow
                      key={b.id} name={who} title={<span title={b.discord_user_id}>{who}</span>}
                      actions={state === 'active' && (
                        <Button variant="secondary" size="xs" onClick={() => setConfirmTarget({ kind: 'lift-ban', ban: b })} disabled={busy}>Lift</Button>
                      )}
                    >
                      <Line>
                        <span className={state === 'active' ? 'ink-danger' : undefined}>{state === 'active' ? 'Active' : state === 'expired' ? 'Expired' : 'Lifted'}</span>
                        {' · '}{banScopeLabel(b)}
                        {b.expires_at ? ` · ${state === 'expired' ? 'ended' : 'until'} ${parseServerDate(b.expires_at)?.toLocaleDateString() ?? ''}` : ' · permanent'}
                      </Line>
                      <Line>Banned by {nameOrId(b.banned_by_display_name, b.banned_by_username, b.banned_by)} · {timeAgo(b.banned_at)}</Line>
                      {b.reason && <Quote>{b.reason}</Quote>}
                      {state === 'lifted' && <Line>Lifted by {nameOrId(b.lifted_by_display_name, b.lifted_by_username, b.lifted_by || 'admin')}</Line>}
                    </ReportRow>
                  );
                })}
              </ul>
            ))}
          </Panel>
      </>) : tab === 'comments' ? list('No pending comment reports.', commentRows.map((r) => {
        const game = r.game_name || 'Unknown game';
        return (
          <ReportRow
            key={r.id} name={game} title={game}
            actions={!showResolved && (<>
              <Button variant="secondary" size="xs" onClick={() => handleDismissComment(r.id)} disabled={busy}>Dismiss</Button>
              {r.comment_body && (
                <Button variant="danger" size="xs" onClick={() => setConfirmTarget({ kind: 'remove-comment', report: r })} disabled={busy}>Remove</Button>
              )}
            </>)}
          >
            <Line>
              {r.comment_type === 'tip' ? 'Tip' : 'Comment'} by {r.comment_display_name || r.comment_user_id || 'Unknown'}
              {r.room_name && <> in {r.room_name}</>}
              {r.room_name && r.room_slug && <> <RoomLink slug={r.room_slug} /></>}
            </Line>
            <Line>
              Reported by <span title={r.reporter_discord_id}>{nameOrId(r.reporter_display_name, r.reporter_username, r.reporter_discord_id)}</span> · {timeAgo(r.created_at)}
            </Line>
            {(r.reported_body ?? r.comment_body) && <Quote>{r.reported_body ?? r.comment_body}</Quote>}
            {r.reported_body && r.comment_body && r.comment_body !== r.reported_body && (<>
              <Line>Its author edited it after this report{r.comment_edited_at && <> · {timeAgo(r.comment_edited_at)}</>}. It now reads:</Line>
              <Quote>{r.comment_body}</Quote>
            </>)}
            {!r.comment_body && (
              <Line>{r.comment_deleted_at ? `Its author deleted it ${timeAgo(r.comment_deleted_at)}. Nobody can see it.` : 'Comment no longer exists.'}</Line>
            )}
            {r.reason && <Line>Reason: "{r.reason}"</Line>}
            {resolvedLine(r)}
          </ReportRow>
        );
      })) : contentType ? list(`No pending ${tab === 'rooms' ? 'room' : 'name'} reports.`, contentRows.map((r) => {
        const what = tab === 'rooms' ? (r.room_name || r.target_name || 'Unknown room') : targetHeadline(r);
        return (
          <ReportRow
            key={r.id} name={what} title={what}
            actions={!showResolved && (<>
              {tab === 'rooms' && r.game_room_id && <ButtonLink variant="secondary" size="xs" to="/admin/rooms">Manage rooms</ButtonLink>}
              {tab === 'rooms' && r.game_room_id && !r.room_suspended_at && (
                <Button variant="danger" size="xs" onClick={() => openSuspendRoomModal(r)} disabled={busy}>Suspend room</Button>
              )}
              {tab === 'names' && r.target_user_id && (<>
                <Button variant="secondary" size="xs" onClick={() => setConfirmTarget({ kind: 'reset-name', report: r })} disabled={busy}>Reset display name</Button>
                {/* An iscored:* id has no login to ban; the server refuses it too (m8). */}
                {!r.target_user_id.startsWith('iscored:') && (
                  <Button variant="danger" size="xs" onClick={() => openBanIdentityModal(r)} disabled={busy}>Ban identity</Button>
                )}
              </>)}
              <Button variant="secondary" size="xs" onClick={() => handleDismissContent(r.id)} disabled={busy}>Dismiss</Button>
            </>)}
            footer={!showResolved && (
              <form
                className="mt-3 flex flex-wrap items-end gap-2"
                onSubmit={e => { e.preventDefault(); void handleResolveContent(r.id); }}
              >
                <TextInput
                  id={`resolution-${r.id}`} label="Resolution note" className="min-w-52 max-w-xl flex-1" placeholder="What you did"
                  value={resolutionNotes[r.id] || ''}
                  onChange={(e) => setResolutionNotes((prev) => ({ ...prev, [r.id]: e.target.value }))}
                />
                <Button type="submit" variant="secondary" disabled={busy}>Resolve</Button>
              </form>
            )}
          >
            {tab === 'rooms' && (r.room_slug || r.room_suspended_at) && (
              <Line>
                {r.room_slug && <RoomLink slug={r.room_slug} />}
                {r.room_suspended_at && <span className="ink-danger">{r.room_slug && ' · '}Suspended</span>}
              </Line>
            )}
            {tab === 'names' && r.room_name && <Line>In {r.room_name}</Line>}
            {tab === 'names' && targetCurrentIdentity(r) && <Line>Currently: {targetCurrentIdentity(r)}</Line>}
            <Line>Reported by {reporterLabel(r)} · {timeAgo(r.created_at)}</Line>
            {r.reason && <Quote>{r.reason}</Quote>}
            {resetResults[r.id] && <p className="mt-1 text-[13px] text-primary" role="status">{resetResults[r.id]}</p>}
            {resolvedLine(r)}
          </ReportRow>
        );
      })) : list('No pending score reports.', scoreRows.map((r) => {
        const what = `${r.game_name || 'Unknown game'} — ${r.iscored_username || r.player_id || 'Unknown player'}`;
        return (
          <ReportRow
            key={r.id} name={what} title={<>{what}{typeof r.score === 'number' && <span className="font-normal text-muted"> · {r.score.toLocaleString()}</span>}</>}
            actions={!showResolved && (<>
              <Button variant="secondary" size="xs" onClick={() => handleScoreAction(r.id, 'dismiss')} disabled={busy}>Dismiss</Button>
              {/* S23.6: a Global score can be hidden (its row stays); a room's score can only be
                  removed outright, so it gets one Delete button. */}
              {r.score_source === 'room_history' ? (
                <Button variant="danger" size="xs" onClick={() => setConfirmTarget({ kind: 'hard-delete', report: r })} disabled={busy}>Delete Score</Button>
              ) : (<>
                <Button variant="secondary" size="xs" onClick={() => handleScoreAction(r.id, 'soft-delete')} disabled={busy}>Hide Score</Button>
                <Button variant="danger" size="xs" onClick={() => setConfirmTarget({ kind: 'hard-delete', report: r })} disabled={busy}>Delete Score</Button>
              </>)}
              <Button variant="danger" size="xs" onClick={() => openScoreBanModal(r)} disabled={busy}>Ban Player</Button>
            </>)}
          >
            <Line>
              {r.score_source === 'room_history' ? 'Room score: ' : ''}<span>{scoreScopeLabel(r)}</span>
              {r.score_deleted_at && <span className="ink-danger"> · score already deleted</span>}
            </Line>
            <Line>
              Reported by <span title={r.reporter_discord_id}>{nameOrId(r.reporter_display_name, r.reporter_username, r.reporter_discord_id)}</span> · {timeAgo(r.created_at)}
            </Line>
            {r.reason && <Quote>{r.reason}</Quote>}
            {resolvedLine(r)}
          </ReportRow>
        );
      }))}
      </div>

      {confirmTarget?.kind === 'hard-delete' && (
        <ConfirmModal
          title="Permanently delete this score?"
          message="This removes the score and its photo permanently. This cannot be undone."
          confirmLabel="Delete Score"
          onConfirm={() => handleScoreAction(confirmTarget.report.id, 'hard-delete')}
          onCancel={() => setConfirmTarget(null)}
        />
      )}

      {confirmTarget?.kind === 'score-ban' && (
        <BanDialog
          busy={actingOn !== null}
          label="Ban Player"
          title="Ban this player?"
          description="Bans the player and deletes the reported score. Their other scores, on the Global Scoreboard and in rooms, and their comments are hidden until the ban ends. Leave duration blank for a permanent ban."
          durationDays={scoreBanDurationDays}
          onDurationDays={setScoreBanDurationDays}
          reason={scoreBanReason}
          onReason={setScoreBanReason}
          onCancel={() => { setConfirmTarget(null); setScoreBanDurationDays(''); setScoreBanReason(''); }}
          onConfirm={() => handleScoreAction(confirmTarget.report.id, 'ban', {
            durationDays: scoreBanDurationDays ? parseInt(scoreBanDurationDays, 10) : null,
            reason: scoreBanReason || undefined,
          })}
        />
      )}

      {confirmTarget?.kind === 'suspend-room' && (
        <Dialog
          open
          onOpenChange={next => { if (!next && actingOn === null) { setConfirmTarget(null); setSuspendReason(''); } }}
          tone="red"
          label="Suspend Room"
          title={`Suspend "${confirmTarget.report.room_name || confirmTarget.report.target_name || 'this room'}"?`}
          description="This hides the room from the public listing and blocks ALL access — including the room's own admins — until you unsuspend it (Game Rooms manager)."
          initialFocusRef={suspendReasonRef}
          footer={(
            <>
              <Button variant="secondary" onClick={() => { setConfirmTarget(null); setSuspendReason(''); }} disabled={actingOn !== null}>Cancel</Button>
              <Button variant="danger" onClick={() => handleSuspendRoom(confirmTarget.report)} disabled={actingOn !== null} aria-busy={actingOn !== null || undefined}>
                {actingOn !== null ? 'Suspending...' : 'Suspend Room'}
              </Button>
            </>
          )}
        >
          <TextInput
            ref={suspendReasonRef}
            id="suspend-reason"
            label="Internal reason"
            optional
            value={suspendReason}
            onChange={(e) => setSuspendReason(e.target.value)}
            placeholder="Why is this room being suspended?"
            maxLength={500}
          />
        </Dialog>
      )}

      {confirmTarget?.kind === 'reset-name' && (
        <ConfirmModal
          title="Reset this player's display name?"
          message="Clears their chosen display name. Renders fall back to their username/id until they set a new one."
          confirmLabel="Reset Name"
          onConfirm={() => handleResetDisplayName(confirmTarget.report)}
          onCancel={() => setConfirmTarget(null)}
        />
      )}

      {confirmTarget?.kind === 'remove-comment' && (
        <ConfirmModal
          title="Remove this comment?"
          message="Permanently deletes the comment. This cannot be undone."
          confirmLabel="Remove"
          onConfirm={() => handleRemoveComment(confirmTarget.report)}
          onCancel={() => setConfirmTarget(null)}
        />
      )}

      {confirmTarget?.kind === 'ban-identity' && (
        <BanDialog
          busy={actingOn !== null}
          label="Ban Identity"
          title="Ban this identity?"
          description="Blocks future logins for this identity (and any linked identity), and hides their scores, on the Global Scoreboard and in rooms, and their comments until the ban ends. Leave duration blank for a permanent ban."
          durationDays={banIdentityDurationDays}
          onDurationDays={setBanIdentityDurationDays}
          reason={banIdentityReason}
          onReason={setBanIdentityReason}
          onCancel={() => { setConfirmTarget(null); setBanIdentityDurationDays(''); setBanIdentityReason(''); }}
          onConfirm={() => handleBanIdentity(confirmTarget.report)}
        />
      )}

      {confirmTarget?.kind === 'lift-ban' && (
        <ConfirmModal
          title="Lift this ban?"
          message={`Ends the ban on ${confirmTarget.ban.discord_user_display_name || confirmTarget.ban.discord_user_username || 'this player'} now. Scores and comments it hid are shown again, unless another ban is still active.`}
          confirmLabel="Lift Ban"
          onConfirm={() => handleLiftBan(confirmTarget.ban)}
          onCancel={() => setConfirmTarget(null)}
        />
      )}
    </PageShell>
  );
}

/** One report or ban: what it is about, its lines, and what can be done. */
function ReportRow({ name, title, actions, footer, children }: {
  /** Names the actions group. */
  name: string; title: ReactNode; actions?: ReactNode; footer?: ReactNode; children: ReactNode;
}) {
  return (
    <li className="min-w-0 rounded bg-raised/60 px-3 py-3">
      <div className="flex flex-col gap-3 xl:flex-row xl:items-start xl:justify-between">
        <div className="min-w-0">
          <p className="text-sm font-semibold text-primary wrap-anywhere">{title}</p>
          {children}
        </div>
        {actions && <div role="group" aria-label={`Actions for ${name}`} className="flex flex-wrap gap-2 xl:shrink-0">{actions}</div>}
      </div>
      {footer}
    </li>
  );
}

const Line = ({ children }: { children: ReactNode }) => <p className="mt-0.5 text-[13px] text-muted wrap-anywhere">{children}</p>;

const Quote = ({ children }: { children: ReactNode }) => (
  <p className="my-1.5 border-l-2 border-border pl-3 text-sm whitespace-pre-wrap text-primary wrap-anywhere">"{children}"</p>
);

const RoomLink = ({ slug }: { slug: string }) => (
  <Link to={`/${slug}`} target="_blank" rel="noreferrer" className="text-neon-cyan underline">/{slug}</Link>
);

/** The ban question with its two optional fields: a player from a score report, an identity from a name report. */
function BanDialog({ busy, label, title, description, durationDays, onDurationDays, reason, onReason, onCancel, onConfirm }: {
  /** The ban is being sent: it cannot be sent again or closed. */
  busy: boolean;
  /** The action's words: the line above the title and the button. */
  label: string;
  title: string;
  description: string;
  durationDays: string;
  onDurationDays: (value: string) => void;
  reason: string;
  onReason: (value: string) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const durationRef = useRef<HTMLInputElement>(null);
  return (
    <Dialog
      open
      onOpenChange={next => { if (!next && !busy) onCancel(); }}
      tone="red"
      label={label}
      title={title}
      description={description}
      initialFocusRef={durationRef}
      footer={(
        <>
          <Button variant="secondary" onClick={onCancel} disabled={busy}>Cancel</Button>
          <Button variant="danger" onClick={onConfirm} disabled={busy} aria-busy={busy || undefined}>{busy ? 'Banning...' : label}</Button>
        </>
      )}
    >
      <TextInput
        ref={durationRef}
        id="ban-duration-days"
        label="Duration in days"
        optional
        type="number"
        min={1}
        value={durationDays}
        onChange={(e) => onDurationDays(e.target.value)}
        placeholder="Permanent"
      />
      <TextInput
        id="ban-reason"
        className="mt-4"
        label="Reason"
        optional
        value={reason}
        onChange={(e) => onReason(e.target.value)}
        maxLength={500}
      />
    </Dialog>
  );
}
