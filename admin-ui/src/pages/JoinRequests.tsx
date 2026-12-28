import { useCallback, useEffect, useState } from 'react';
import { Check, X, Clock } from 'lucide-react';
import { useRoom } from '../contexts/RoomContext';
import { api } from '../lib/api';
import { PlayerAvatar } from '../components/ScoreboardComponents';
import Button from '../components/parts/Button';
import { ListRow, ListRows } from '../components/parts/ListRow';
import PageShell from '../components/parts/PageShell';
import PageTitle from '../components/parts/PageTitle';
import Panel from '../components/parts/Panel';
import { SkeletonRows } from '../components/parts/Skeleton';
import { useToast } from '../components/Toast';
import { relativeTimeFrom } from '../lib/format';
import { nameOrPlayer } from '../lib/nameOrId';
import { useDepsChanged } from '../hooks/useDepsChanged';

/**
 * Approval-rooms (v2.39.0) — room-admin join-request queue: a pending list
 * with Approve/Deny, resolved history below. On the shared parts since G22.
 */

interface JoinRequestEntry {
  id: number;
  userId: string;
  status: 'pending' | 'approved' | 'denied';
  requestedAt: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
  displayName: string | null;
  /** v2.40.0 (D1) — fallback below displayName. */
  username: string | null;
  avatarUrl: string | null;
  avatarHash: string | null;
}

const requesterName = (entry: JoinRequestEntry) => nameOrPlayer(entry.displayName || entry.username, entry.userId);

// Never the id (D27): the login name under a chosen name, and when somebody
// has no name at all, when they asked, so two of them can be told apart.
function requesterDetail(entry: JoinRequestEntry): string | null {
  const label = requesterName(entry);
  if (label !== (entry.displayName || entry.username)) return `Asked ${relativeTimeFrom(entry.requestedAt)}`;
  const login = nameOrPlayer(entry.username, entry.userId);
  return entry.username === login && login !== label ? login : null;
}

const requesterTile = (entry: JoinRequestEntry) => (
  <PlayerAvatar username={requesterName(entry)} discordUserId={entry.userId} avatarHash={entry.avatarHash} avatarUrl={entry.avatarUrl} size={40} />
);

export default function JoinRequests() {
  const { roomId } = useRoom();
  const { toast } = useToast();
  const [pending, setPending] = useState<JoinRequestEntry[]>([]);
  const [resolved, setResolved] = useState<JoinRequestEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [actingOn, setActingOn] = useState<number | null>(null);

  // The read sets state in its promise callbacks (X8.2). A new room is
  // loading from the render that names it; a reload after an action shows
  // the loading state again.
  const readRequests = useCallback(async () => {
    if (!roomId) return;
    await Promise.all([
      api.get<JoinRequestEntry[]>(`/rooms/${roomId}/admin/join-requests?status=pending`),
      api.get<JoinRequestEntry[]>(`/rooms/${roomId}/admin/join-requests?status=resolved`),
    ])
      .then(([p, r]) => {
        setPending(p);
        setResolved(r);
      })
      .catch(() => { toast('Could not load join requests', 'error'); })
      .finally(() => setLoading(false));
  }, [roomId, toast]);
  const refresh = async () => {
    if (!roomId) return;
    setLoading(true);
    await readRequests();
  };
  const roomChanged = useDepsChanged([roomId, toast]);
  if (roomChanged && roomId) setLoading(true);

  useEffect(() => { readRequests(); }, [readRequests]);

  const handleApprove = async (entry: JoinRequestEntry) => {
    setActingOn(entry.id);
    try {
      await api.post(`/rooms/${roomId}/admin/join-requests/${entry.id}/approve`, {});
      toast(`Approved ${requesterName(entry)}`, 'success');
      await refresh();
    } catch {
      toast('Failed to approve', 'error');
    } finally {
      setActingOn(null);
    }
  };

  const handleDeny = async (entry: JoinRequestEntry) => {
    setActingOn(entry.id);
    try {
      await api.post(`/rooms/${roomId}/admin/join-requests/${entry.id}/deny`, {});
      toast(`Denied ${requesterName(entry)}`, 'success');
      await refresh();
    } catch {
      toast('Failed to deny', 'error');
    } finally {
      setActingOn(null);
    }
  };

  const sub = 'People waiting to join this room. Approving lets them in at once.';
  if (loading) {
    return (
      <PageShell width="admin">
        <PageTitle title="Join Requests" sub={sub} />
        <div className="mt-6"><SkeletonRows count={4} label="Loading join requests" /></div>
      </PageShell>
    );
  }

  return (
    <PageShell width="admin">
      <PageTitle title="Join Requests" sub={sub} />

      <div className="mt-6 grid gap-5">
        <Panel title={`Pending (${pending.length})`}>
          {pending.length === 0 ? (
            <p className="text-sm text-muted">No pending requests.</p>
          ) : (
            <ListRows label="Pending requests">
              {pending.map(entry => {
                const detail = requesterDetail(entry);
                const asked = `Asked ${relativeTimeFrom(entry.requestedAt)}`;
                return (
                  <ListRow
                    key={entry.id}
                    tile={requesterTile(entry)}
                    name={requesterName(entry)}
                    below={<p className="text-[13px] text-muted wrap-anywhere">{detail && detail !== asked ? `${detail} · ${asked}` : asked}</p>}
                    trailing={(
                      <span className="flex gap-2">
                        <Button size="sm" aria-label={`Approve ${requesterName(entry)}`} onClick={() => handleApprove(entry)} disabled={actingOn === entry.id}>
                          Approve
                        </Button>
                        <Button size="sm" variant="danger" aria-label={`Deny ${requesterName(entry)}`} onClick={() => handleDeny(entry)} disabled={actingOn === entry.id}>
                          Deny
                        </Button>
                      </span>
                    )}
                  />
                );
              })}
            </ListRows>
          )}
        </Panel>

        <Panel title="Resolved">
          {resolved.length === 0 ? (
            <p className="text-sm text-muted">No resolved requests yet.</p>
          ) : (
            <ListRows label="Resolved requests">
              {resolved.map(entry => (
                <ListRow
                  key={entry.id}
                  tile={requesterTile(entry)}
                  name={requesterName(entry)}
                  below={requesterDetail(entry) && <p className="text-[13px] text-muted wrap-anywhere">{requesterDetail(entry)}</p>}
                  trailing={(
                    <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
                      {entry.status === 'approved' ? (
                        <span className="flex items-center gap-1 text-neon-green">
                          <Check size={14} aria-hidden="true" />
                          {/* v2.80.0 — AUTO_APPROVE_GUILD_MEMBERS resolves the request
                              instantly, tagging it 'auto:guild' instead of an admin's
                              user id. Called out explicitly so this queue still reads
                              as a full audit trail. */}
                          {entry.resolvedBy === 'auto:guild' ? 'Auto-approved (Discord member)' : 'Approved'}
                        </span>
                      ) : (
                        <span className="flex items-center gap-1 text-neon-coral">
                          <X size={14} aria-hidden="true" /> Denied
                        </span>
                      )}
                      {entry.resolvedAt && (
                        <span className="flex items-center gap-1 text-muted">
                          <Clock size={12} aria-hidden="true" /> {relativeTimeFrom(entry.resolvedAt)}
                        </span>
                      )}
                    </span>
                  )}
                />
              ))}
            </ListRows>
          )}
        </Panel>
      </div>
    </PageShell>
  );
}
