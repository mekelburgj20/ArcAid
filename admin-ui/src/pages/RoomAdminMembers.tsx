import { useCallback, useEffect, useRef, useState } from 'react';
import PlayerNameLink from '../components/PlayerNameLink';
import { PlayerAvatar } from '../components/ScoreboardComponents';
import ConfirmModal from '../components/ConfirmModal';
import { Dialog } from '../components/parts/Dialog';
import Button from '../components/parts/Button';
import { TextInput } from '../components/parts/Field';
import PageShell from '../components/parts/PageShell';
import PageTitle from '../components/parts/PageTitle';
import Panel from '../components/parts/Panel';
import { SkeletonRows } from '../components/parts/Skeleton';
import { useToast } from '../components/Toast';
import { useRoom } from '../contexts/RoomContext';
import { getPortal } from '../lib/portal';
import { api } from '../lib/api';
import { parseServerDate, relativeTimeFrom } from '../lib/format';
import { nameOrPlayer } from '../lib/nameOrId';
import { useDepsChanged } from '../hooks/useDepsChanged';
import { BAN_DELETE_TEXT, BAN_HIDE_TEXT, banLiftedText, type LiftResult } from '../lib/banText';

/**
 * Room-admin Members page (v2.49.1, docs/contracts/members-admin-move-contract.md).
 *
 * v2.49.0 put Ban/Unban on the PUBLIC `/:slug/members` page behind a
 * cosmetic client-side admin check (`resolveViewerClaims`). Server gating on
 * the bans endpoints was and is correct (`requireAuth + requireRoomAccess`),
 * but admin controls belong in the admin area — this page moves the working
 * ban UI here and drops the client-side admin-detection dance entirely: this
 * page only ever renders inside `RoomAdminLayout` (route below `/:slug/admin`),
 * whose own `isAuthenticated()` gate + every read/write's server-side
 * `requireRoomAccess` are the real authorization boundary. The public roster
 * page (`RoomMembers.tsx`) went back to being a plain public roster.
 */

interface MemberEntry {
  userId: string;
  displayName: string;
  username: string | null;
  iscoredUsername: string | null;
  avatarHash: string | null;
  avatarUrl: string | null;
  joinedAt?: string;
  firstSeenAt?: string;
  lastSeenAt?: string;
  scoreCount?: number;
  isOwner?: boolean;
  isAdmin?: boolean;
}

interface RoomBanRow {
  id: string;
  discord_user_id: string;
  reason: string | null;
  banned_by: string;
  banned_at: string;
  expires_at: string | null;
  lifted_at: string | null;
  lifted_by: string | null;
  game_room_id: string | null;
  discord_user_display_name: string | null;
  discord_user_username: string | null;
}

/** What a ban does with the player's existing scores and comments in this room. */
const BAN_CONTENT_CHOICES = [
  { value: 'hide', label: 'Hide their existing content', text: BAN_HIDE_TEXT },
  { value: 'delete', label: 'Delete', text: BAN_DELETE_TEXT },
  { value: 'leave', label: 'Leave visible', text: 'No change — their existing scores and comments stay up.' },
] as const;

interface RoomAdminRow {
  discord_user_id: string;
}

function formatDate(iso: string): string {
  return parseServerDate(iso)?.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) ?? '';
}

const formatRelative = relativeTimeFrom;

const bannedName = (b: RoomBanRow) => nameOrPlayer(b.discord_user_display_name || b.discord_user_username, b.discord_user_id);

function MemberRow({
  slug, mode, entry, canBan, onBan,
}: {
  slug: string;
  mode: 'approval' | 'open';
  entry: MemberEntry;
  canBan: boolean;
  onBan: (entry: MemberEntry) => void;
}) {
  const secondary = mode === 'approval'
    ? (entry.joinedAt ? `Member since ${formatDate(entry.joinedAt)}` : null)
    : `${entry.scoreCount ?? 0} score${(entry.scoreCount ?? 0) === 1 ? '' : 's'} · last active ${entry.lastSeenAt ? formatRelative(entry.lastSeenAt) : '—'}`;

  const badge = entry.isOwner ? 'Owner' : entry.isAdmin ? 'Admin' : null;

  const nameBlock = (
    <>
      <span className="text-sm font-semibold text-primary wrap-anywhere">{entry.displayName}</span>
      {badge && (
        <span className={`text-xs uppercase tracking-wider px-1.5 py-0.5 rounded flex-shrink-0 ${
          entry.isOwner ? 'bg-neon-amber/15 text-neon-amber' : 'bg-neon-cyan/15 text-neon-cyan'
        }`}>
          {badge}
        </span>
      )}
    </>
  );

  return (
    <div className="flex min-w-0 items-center gap-3 rounded bg-raised/60 px-3 py-2" data-testid="member-row">
      <PlayerAvatar
        username={entry.displayName}
        discordUserId={entry.userId}
        avatarHash={entry.avatarHash}
        avatarUrl={entry.avatarUrl}
        size={32}
      />
      <div className="min-w-0 flex-1">
        {entry.iscoredUsername ? (
          <PlayerNameLink
            slug={slug}
            entry={{
              iscored_username: entry.iscoredUsername,
              display_name: entry.displayName,
              discord_user_id: entry.userId,
            }}
            className="flex items-center gap-2 no-underline hover:opacity-90"
          >
            {nameBlock}
          </PlayerNameLink>
        ) : (
          <div className="flex items-center gap-2">{nameBlock}</div>
        )}
        {secondary && <p className="mt-0.5 text-[13px] text-muted">{secondary}</p>}
      </div>
      {canBan && (
        <Button variant="danger" size="xs" className="shrink-0" aria-label={`Ban ${entry.displayName}`} onClick={() => onBan(entry)}>
          Ban
        </Button>
      )}
    </div>
  );
}

export default function RoomAdminMembers() {
  const { roomId, roomSlug } = useRoom();
  const { toast } = useToast();
  const [members, setMembers] = useState<MemberEntry[]>([]);
  const [mode, setMode] = useState<'approval' | 'open'>('open');
  const [loading, setLoading] = useState(true);

  const [currentDiscordId, setCurrentDiscordId] = useState<string | null>(null);
  const [roomAdminIds, setRoomAdminIds] = useState<Set<string>>(new Set());
  const [bans, setBans] = useState<RoomBanRow[]>([]);
  const [banTarget, setBanTarget] = useState<MemberEntry | null>(null);
  const [banDurationDays, setBanDurationDays] = useState('');
  const [banReason, setBanReason] = useState('');
  // Ban → content cascade (ROADMAP "Player Self-Service + Moderation" §C).
  // Default mirrors the server default (ScoreReportService.ban/banUser).
  const [banContentAction, setBanContentAction] = useState<'hide' | 'delete' | 'leave'>('hide');
  const [banning, setBanning] = useState(false);
  const banDurationRef = useRef<HTMLInputElement>(null);
  const [unbanTarget, setUnbanTarget] = useState<RoomBanRow | null>(null);
  const [unbanning, setUnbanning] = useState(false);

  // Viewer identity for the "hide Ban on self" rule — this page renders only
  // inside RoomAdminLayout (admin JWT already established), so `/auth/me` is
  // the source of the acting admin's own discordId (mirrors the layout's own
  // `/auth/me` call for the sidebar's currentUser display).
  useEffect(() => {
    api.get<{ discordId: string | null }>('/auth/me')
      .then((data) => setCurrentDiscordId(data.discordId ?? null))
      .catch(() => setCurrentDiscordId(null));
  }, []);

  // The read sets state in its promise callbacks (X8.2). Another room is
  // loading from the render that names it; a reload after an action shows
  // the loading state again.
  const readMembers = useCallback(() => {
    if (!roomId) return;
    Promise.all([
      api.get<MemberEntry[]>(`/rooms/${roomId}/members`).catch(() => []),
      roomSlug
        ? getPortal(roomSlug).then(p => p.join_policy ?? 'open').catch(() => 'open' as const)
        : Promise.resolve('open' as const),
      api.get<{ discordAdmins?: RoomAdminRow[] }>(`/rooms/${roomId}/admins`).catch(() => ({ discordAdmins: [] })),
      api.get<RoomBanRow[]>(`/rooms/${roomId}/admin/bans`).catch(() => []),
    ])
      .then(([m, policy, admins, banRows]) => {
        setMembers((m || []).map(e => ({ ...e, displayName: nameOrPlayer(e.displayName, e.userId) })));
        setMode(policy === 'approval' ? 'approval' : 'open');
        setRoomAdminIds(new Set((admins.discordAdmins || []).map(a => a.discord_user_id)));
        setBans(banRows || []);
      })
      .finally(() => setLoading(false));
  }, [roomId, roomSlug]);
  const refresh = () => {
    if (!roomId) return;
    setLoading(true);
    readMembers();
  };
  const roomChanged = useDepsChanged([roomId, roomSlug]);
  if (roomChanged && roomId) setLoading(true);

  useEffect(() => { readMembers(); }, [readMembers]);

  const openBanModal = (entry: MemberEntry) => {
    setBanTarget(entry);
    setBanDurationDays('');
    setBanReason('');
    setBanContentAction('hide');
  };

  const handleBan = async () => {
    if (!roomId || !banTarget) return;
    setBanning(true);
    try {
      await api.post(`/rooms/${roomId}/admin/bans`, {
        discordUserId: banTarget.userId,
        durationDays: banDurationDays ? parseInt(banDurationDays, 10) : null,
        reason: banReason.trim() || undefined,
        contentAction: banContentAction,
      });
      toast(`${banTarget.displayName} banned from this room`, 'success');
      setBanTarget(null);
      setMembers(prev => prev.filter(m => m.userId !== banTarget.userId));
      refresh();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to ban member', 'error');
    } finally {
      setBanning(false);
    }
  };

  const handleUnban = async () => {
    if (!roomId || !unbanTarget) return;
    setUnbanning(true);
    try {
      const result = await api.post<LiftResult>(
        `/rooms/${roomId}/admin/bans/${unbanTarget.id}/lift`, {}
      );
      toast(banLiftedText(result), 'success');
      setUnbanTarget(null);
      refresh();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to lift ban', 'error');
    } finally {
      setUnbanning(false);
    }
  };

  // eslint-disable-next-line react-hooks/purity -- a ban's expiry is checked against the clock at each render; no tick is wanted for a list that refetches on every change
  const activeBans = bans.filter(b => !b.lifted_at && (!b.expires_at || (parseServerDate(b.expires_at)?.getTime() ?? Infinity) > Date.now()));
  const activeBanUserIds = new Set(activeBans.map(b => b.discord_user_id));

  const canBanMember = (entry: MemberEntry): boolean => {
    if (currentDiscordId && entry.userId === currentDiscordId) return false;
    if (roomAdminIds.has(entry.userId)) return false;
    // The roster endpoint excludes actively-banned users server-side already;
    // kept as a defensive double-check against a stale/cached roster so a
    // re-ban attempt can't surface here.
    if (activeBanUserIds.has(entry.userId)) return false;
    return true;
  };

  const sub = 'Who is in this room, and who is banned from it.';
  if (loading) {
    return (
      <PageShell width="admin">
        <PageTitle title="Members" sub={sub} />
        <div className="mt-6"><SkeletonRows count={6} label="Loading members" /></div>
      </PageShell>
    );
  }

  return (
    <PageShell width="admin">
      <PageTitle title="Members" sub={sub} />

      <div className="mt-6 grid gap-5">
        <Panel title={`Members (${members.length})`}>
          {members.length === 0 ? (
            <p className="text-sm text-muted">No members yet.</p>
          ) : (
            <div className="grid gap-2 lg:grid-cols-2">
              {members.map(m => (
                <MemberRow
                  key={m.userId}
                  slug={roomSlug}
                  mode={mode}
                  entry={m}
                  canBan={canBanMember(m)}
                  onBan={openBanModal}
                />
              ))}
            </div>
          )}
        </Panel>

        <Panel title={`Active bans (${activeBans.length})`}>
          <p className="mb-4 text-sm text-muted">
            A ban removes a player from the room and stops them joining or asking to join while it lasts.
            It is Arcaid only: nothing happens on Discord.
          </p>
          {activeBans.length === 0 ? (
            <p className="text-sm text-muted">No active bans in this room.</p>
          ) : (
            <div className="grid gap-2">
              {activeBans.map(b => (
                <div key={b.id} className="flex items-center justify-between gap-3 rounded bg-raised/60 px-3 py-2">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-primary wrap-anywhere">{bannedName(b)}</p>
                    <p className="mt-0.5 text-[13px] text-muted wrap-anywhere">
                      Banned {formatRelative(b.banned_at)}
                      {b.expires_at ? ` · expires ${formatDate(b.expires_at)}` : ' · permanent'}
                      {b.reason ? ` · "${b.reason}"` : ''}
                    </p>
                  </div>
                  <Button variant="secondary" size="xs" className="shrink-0" aria-label={`Unban ${bannedName(b)}`} onClick={() => setUnbanTarget(b)}>
                    Unban
                  </Button>
                </div>
              ))}
            </div>
          )}
        </Panel>
      </div>

      {banTarget && (
        <Dialog
          open
          onOpenChange={next => { if (!next && !banning) setBanTarget(null); }}
          tone="red"
          label="Ban"
          title={`Ban ${banTarget.displayName} from this room?`}
          description="This removes them from the room's member list and blocks re-joining (or requesting to join again) while the ban is active. This is Arcaid-side only — it does not affect their Discord account or server membership. Leave duration blank for a permanent ban."
          initialFocusRef={banDurationRef}
          footer={(
            <>
              <Button variant="secondary" onClick={() => setBanTarget(null)} disabled={banning}>Cancel</Button>
              <Button variant="danger" onClick={handleBan} disabled={banning} aria-busy={banning || undefined}>
                {banning ? 'Banning...' : 'Ban'}
              </Button>
            </>
          )}
        >
          <TextInput
            ref={banDurationRef}
            id="ban-duration-days"
            label="Duration in days"
            optional
            type="number"
            min={1}
            value={banDurationDays}
            onChange={(e) => setBanDurationDays(e.target.value)}
            placeholder="Permanent"
          />
          <TextInput
            id="ban-reason"
            className="mt-4"
            label="Reason"
            optional
            value={banReason}
            onChange={(e) => setBanReason(e.target.value)}
            maxLength={500}
          />
          <fieldset className="mt-4">
            <legend className="mb-1 text-sm font-semibold text-primary">Their existing scores &amp; comments in this room</legend>
            {BAN_CONTENT_CHOICES.map(choice => (
              <label key={choice.value} className="flex min-h-11 cursor-pointer items-start gap-3 py-1.5 text-sm">
                <input
                  type="radio"
                  name="banContentAction"
                  className="mt-1 shrink-0 accent-neon-cyan"
                  checked={banContentAction === choice.value}
                  onChange={() => setBanContentAction(choice.value)}
                />
                <span>
                  <span className="text-primary">{choice.label}</span>
                  <span className="block text-xs text-muted">{choice.text}</span>
                </span>
              </label>
            ))}
          </fieldset>
        </Dialog>
      )}

      {unbanTarget && (
        <ConfirmModal
          title="Lift this ban?"
          message={`${bannedName(unbanTarget)} will be able to re-join this room. Scores and comments the ban hid are shown again, unless another ban is still active. Their membership does not come back by itself.`}
          confirmLabel={unbanning ? 'Lifting...' : 'Lift ban'}
          onConfirm={handleUnban}
          onCancel={() => setUnbanTarget(null)}
        />
      )}
    </PageShell>
  );
}
