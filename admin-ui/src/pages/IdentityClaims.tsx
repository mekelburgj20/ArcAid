import { useCallback, useEffect, useState } from 'react';
import { useRoom } from '../contexts/RoomContext';
import { api } from '../lib/api';
import Button from '../components/parts/Button';
import { ListRow, ListRows } from '../components/parts/ListRow';
import PageShell from '../components/parts/PageShell';
import PageTitle from '../components/parts/PageTitle';
import Panel from '../components/parts/Panel';
import { SkeletonRows } from '../components/parts/Skeleton';
import { useToast } from '../components/Toast';
import { relativeTimeFrom } from '../lib/format';
import { nameOrPlayer } from '../lib/nameOrId';

/**
 * Identity claim review queue (identity arc P4, 2026-08-18), built like
 * JoinRequests.tsx.
 *
 * A claim only reaches this queue when it did NOT match a name the claimant
 * already answers to (auto-approval is case-insensitive EXACT, nothing more).
 * So every row here is a judgement call, and the one fact that makes it
 * judgeable is `scoresInRoom` — how much history the requested name carries
 * here. Zero scores is a harmless housekeeping request; a hundred is handing
 * someone a leaderboard.
 *
 * Approving grants the alias GLOBALLY, because `user_mappings` has no room
 * scope. That is not a regression: a room admin could already do exactly this
 * with /map-user, and unlike /map-user this path is reviewed and audited.
 */

interface ClaimEntry {
  id: number;
  claimant_user_id: string;
  iscored_username: string;
  requested_at: string;
  display_name: string | null;
  username: string | null;
  scores_in_room: number;
}

export default function IdentityClaims() {
  const { roomId } = useRoom();
  const { toast } = useToast();
  const [claims, setClaims] = useState<ClaimEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<number | null>(null);

  // State is set in the promise callbacks, after the read answers (X8.2).
  const load = useCallback(async () => {
    if (!roomId) return;
    await api.get<{ requests: ClaimEntry[] }>(`/rooms/${roomId}/admin/identity-claims`)
      .then(res => setClaims(res.requests ?? []))
      .catch(() => { toast('Could not load identity claims', 'error'); })
      .finally(() => setLoading(false));
  }, [roomId, toast]);

  useEffect(() => { load(); }, [load]);

  const resolve = async (id: number, action: 'approve' | 'reject') => {
    if (!roomId) return;
    setBusyId(id);
    try {
      await api.post(`/rooms/${roomId}/admin/identity-claims/${id}/${action}`, {});
      toast(action === 'approve' ? 'Claim approved' : 'Claim rejected', 'success');
      await load();
    } catch (err) {
      // The service re-checks availability and the alias cap at approval time,
      // so a stale queue produces a real message rather than a silent no-op.
      toast(err instanceof Error ? err.message : 'Could not resolve that claim', 'error');
    }
    setBusyId(null);
  };

  const sub = 'Players asking to link an iScored name that does not match their account.';
  return (
    <PageShell width="admin">
      <PageTitle title="Identity Claims" sub={sub} />
      <Panel className="mt-6" title={loading ? 'Waiting for review' : `Waiting for review (${claims.length})`}>
        <p className="mb-4 text-sm text-muted">
          Approving credits that name&apos;s scores to them on every leaderboard, so check the score count first.
        </p>
        {loading ? (
          <SkeletonRows count={3} label="Loading identity claims" />
        ) : claims.length === 0 ? (
          <p className="text-sm text-muted">No claims waiting for review.</p>
        ) : (
          <ListRows label="Identity claims">
            {claims.map(c => {
              const who = nameOrPlayer(c.display_name ?? c.username, c.claimant_user_id);
              return (
                <ListRow
                  key={c.id}
                  name={`${who} wants ${c.iscored_username}`}
                  below={(
                    <p className="text-[13px] text-muted">
                      {c.scores_in_room === 0
                        ? 'No scores under that name in this room.'
                        : `${c.scores_in_room} score${c.scores_in_room === 1 ? '' : 's'} under that name in this room.`}
                      {' '}Asked {relativeTimeFrom(c.requested_at)}.
                    </p>
                  )}
                  trailing={(
                    <span className="flex gap-2">
                      <Button size="sm" aria-label={`Approve ${c.iscored_username} for ${who}`} disabled={busyId === c.id} onClick={() => resolve(c.id, 'approve')}>Approve</Button>
                      <Button size="sm" variant="danger" aria-label={`Reject ${c.iscored_username} for ${who}`} disabled={busyId === c.id} onClick={() => resolve(c.id, 'reject')}>Reject</Button>
                    </span>
                  )}
                />
              );
            })}
          </ListRows>
        )}
      </Panel>
    </PageShell>
  );
}
