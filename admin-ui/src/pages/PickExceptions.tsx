import { useCallback, useEffect, useState } from 'react';
import { useRoom } from '../contexts/RoomContext';
import { api, ApiError } from '../lib/api';
import { relativeTimeFrom } from '../lib/format';
import { useToast } from '../components/Toast';
import PageShell from '../components/parts/PageShell';
import PageTitle from '../components/parts/PageTitle';
import Panel from '../components/parts/Panel';
import Button from '../components/parts/Button';
import EmptyState from '../components/parts/EmptyState';
import { ListRow, ListRows } from '../components/parts/ListRow';
import { SkeletonRows } from '../components/parts/Skeleton';

/**
 * A6: players asking to play a queued game once before its cooldown ends.
 * The same request sits in the room's Discord picks channel; the first admin
 * to answer wins, and a later one is told who that was.
 */
interface ExceptionRequest {
  id: string;
  gameName: string;
  tournamentName: string;
  playerName: string;
  daysLeft: number;
  requestedAt: string;
  closesAt: string;
}

const days = (n: number) => `${n} day${n === 1 ? '' : 's'}`;

export default function PickExceptions() {
  const { roomId } = useRoom();
  const { toast } = useToast();
  const [requests, setRequests] = useState<ExceptionRequest[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  // State is set in the promise callbacks, after the read answers (X8.2).
  const load = useCallback(async () => {
    if (!roomId) return;
    await api.get<{ requests: ExceptionRequest[] }>(`/rooms/${roomId}/admin/pick-exceptions`)
      .then(res => {
        setRequests(res.requests ?? []);
        setFailed(false);
      })
      .catch(() => setFailed(true));
  }, [roomId]);
  useEffect(() => { void load(); }, [load]);

  const decide = async (r: ExceptionRequest, decision: 'allow' | 'deny') => {
    setBusyId(r.id);
    try {
      const res = await api.post<{ started: boolean }>(`/rooms/${roomId}/admin/pick-exceptions/${r.id}/decide`, { decision });
      toast(
        decision === 'deny' ? `Denied. ${r.gameName} stays in their queue until its cooldown ends.`
          : res.started ? `Allowed. ${r.gameName} is live now in ${r.tournamentName}.`
          : `Allowed once. ${r.gameName} plays at their next turn.`,
        'success',
      );
    } catch (err) {
      // Somebody else was first, or the request closed: the server says which.
      toast(err instanceof Error ? err.message : 'Could not save your answer', err instanceof ApiError && err.status === 409 ? 'info' : 'error');
    }
    await load();
    setBusyId(null);
  };

  return (
    <PageShell width="column" className="space-y-6">
      <PageTitle
        title="Pick exceptions"
        sub="Players asking to play a queued game once before its cooldown ends."
      />
      <Panel title="Waiting for an answer" wide>
        {requests === null ? (
          failed ? (
            <EmptyState title="Could not load the requests" action={<Button onClick={() => void load()}>Try again</Button>} />
          ) : <SkeletonRows count={2} label="Loading the requests" />
        ) : requests.length === 0 ? (
          <EmptyState title="No requests waiting">
            When a player asks for an exception, it shows here and in the room&rsquo;s Discord picks channel.
          </EmptyState>
        ) : (
          <>
            <p className="text-sm text-muted mb-3">
              Allow once: it plays at their next turn, and the game that is running now is not touched.
              Deny: it stays in their queue until the cooldown ends. The first answer counts.
            </p>
            <ListRows label="Requests" testId="pick-exceptions">
              {requests.map(r => (
                <ListRow
                  key={r.id}
                  testId={`pick-exception-${r.id}`}
                  name={r.gameName}
                  below={(
                    <div className="text-sm text-muted space-y-0.5 break-words">
                      <p><span className="text-primary font-medium">{r.playerName}</span> asks, for {r.tournamentName}</p>
                      <p>Cooldown: {days(r.daysLeft)} left</p>
                      <p className="text-xs text-faint">
                        Asked {relativeTimeFrom(r.requestedAt)}. Closes by itself on {new Date(r.closesAt).toLocaleDateString()}.
                      </p>
                    </div>
                  )}
                  trailing={(
                    <span className="flex gap-2">
                      <Button size="sm" disabled={busyId !== null} onClick={() => decide(r, 'allow')} aria-label={`Allow ${r.gameName} once`}>Allow once</Button>
                      <Button size="sm" variant="secondary" disabled={busyId !== null} onClick={() => decide(r, 'deny')} aria-label={`Deny ${r.gameName}`}>Deny</Button>
                    </span>
                  )}
                />
              ))}
            </ListRows>
          </>
        )}
      </Panel>
    </PageShell>
  );
}
