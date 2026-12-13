import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { EvidenceDetails, type EvidenceFacts } from '../components/IntegrityPanel';
import LoadFailedNotice from '../components/LoadFailedNotice';
import Button from '../components/parts/Button';
import EmptyState from '../components/parts/EmptyState';
import { TextArea } from '../components/parts/Field';
import PageShell from '../components/parts/PageShell';
import PageTitle from '../components/parts/PageTitle';
import Panel from '../components/parts/Panel';
import { SkeletonRows } from '../components/parts/Skeleton';
import { useRetryingLoad } from '../hooks/useRetryingLoad';
import { api, ApiError, getToken } from '../lib/api';
import { formatScore } from '../lib/format';
import { appealDateText, APPEAL_NOTE_MAX } from '../lib/standings';

/**
 * Super-admin -> Appeals (B32.3, ADR 0044 decision 5): a player says a score
 * the Arcaid standard left out of Witness only should count. Upheld, it counts
 * there; the score itself is never touched, and a decision is final.
 */

interface Appeal {
    id: number;
    status: 'pending' | 'upheld' | 'denied';
    sent_at: string;
    note: string | null;
    reasons: string[];
    passes_now: boolean;
    score_gone: boolean;
    player: string;
    global_game_id: string;
    game: string;
    score: number;
    played_at: string | null;
    device: string | null;
    evidence: EvidenceFacts | null;
    logs: { id: string; size_bytes: number; ready_at: string; expires_at: string } | null;
    decided_at: string | null;
    decided_by: string | null;
    decision_reason: string | null;
}

const sizeText = (bytes: number) =>
    bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
    return (
        <div className="min-w-0">
            <dt className="text-xs text-faint">{label}</dt>
            <dd className="text-sm text-primary break-words">{children}</dd>
        </div>
    );
}

function AppealCard({ appeal, onDecided }: { appeal: Appeal; onDecided: () => void }) {
    const [reason, setReason] = useState('');
    const [missing, setMissing] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const waiting = appeal.status === 'pending';

    const decide = async (decision: 'uphold' | 'deny') => {
        if (!reason.trim()) { setMissing(true); return; }
        setBusy(true); setError(null);
        try {
            await api.post(`/admin/standings/appeals/${appeal.id}/decision`, { decision, reason: reason.trim() });
            onDecided();
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not save the decision.');
            // Decided in another tab, or the score is gone: show what is true now.
            if (err instanceof ApiError && err.status === 409) onDecided();
        } finally {
            setBusy(false);
        }
    };
    const download = () => {
        setError(null);
        api.download(`/admin/witness/shared-logs/${encodeURIComponent(appeal.logs!.id)}/download`, `appeal-${appeal.id}-logs.tar.gz`)
            .catch((err: Error) => setError(err.message));
    };

    return (
        <Panel title={appeal.game} testId={`appeal-${appeal.id}`} wide>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3 md:grid-cols-4">
                <Fact label="Player">{appeal.player}</Fact>
                <Fact label="Score">
                    <Link to={`/games/${encodeURIComponent(appeal.global_game_id)}`} className="tabular-nums underline">{formatScore(appeal.score)}</Link>
                </Fact>
                <Fact label="Played">{appeal.played_at ? appealDateText(appeal.played_at) : 'Not known'}{appeal.device && ` · ${appeal.device}`}</Fact>
                <Fact label="Appealed">{appealDateText(appeal.sent_at)}</Fact>
            </dl>

            <h4 className="mt-4 mb-1 text-sm font-semibold text-primary">Why it was not verified</h4>
            <ul className="list-disc space-y-1 pl-4 text-sm leading-relaxed text-muted">
                {appeal.reasons.map(r => <li key={r}>{r}</li>)}
            </ul>
            {waiting && appeal.passes_now && (
                <p className="mt-2 text-sm text-primary">The rules have changed since: this score passes by itself now.</p>
            )}

            <h4 className="mt-4 mb-1 text-sm font-semibold text-primary">The player's note</h4>
            <p className="text-sm leading-relaxed text-muted whitespace-pre-wrap break-words">{appeal.note || 'No note.'}</p>

            {appeal.evidence && (
                <details className="mt-4">
                    <summary className="cursor-pointer text-sm font-semibold text-primary">What the device measured</summary>
                    <div className="mt-2"><EvidenceDetails row={appeal.evidence} /></div>
                </details>
            )}

            <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2">
                {appeal.logs ? (
                    <>
                        <Button variant="secondary" size="sm" onClick={download} aria-label={`Download the logs for ${appeal.player}, ${appeal.game}`}>
                            Download the logs
                        </Button>
                        <span className="text-xs text-muted">
                            {sizeText(appeal.logs.size_bytes)}, received {appealDateText(appeal.logs.ready_at)}, kept until {appealDateText(appeal.logs.expires_at)}
                        </span>
                    </>
                ) : (
                    <p className="text-sm text-muted">The logs are gone: their 30 days are over, or the player removed them.</p>
                )}
            </div>

            {waiting ? (
                <div className="mt-5 max-w-2xl">
                    <TextArea
                        id={`appeal-reason-${appeal.id}`}
                        label="Your reason"
                        hint="The player reads this."
                        error={missing ? 'Write a reason first.' : undefined}
                        maxLength={APPEAL_NOTE_MAX}
                        value={reason}
                        onChange={e => { setReason(e.target.value); setMissing(false); }}
                    />
                    <p className="mt-2 text-xs leading-relaxed text-muted">
                        Uphold: the score counts in Witness only. Deny: it stays out. Either way the score itself does not change, and the decision is final.
                    </p>
                    <div className="mt-3 flex flex-wrap gap-2">
                        <Button disabled={busy} onClick={() => void decide('uphold')}>Uphold</Button>
                        <Button variant="danger" disabled={busy} onClick={() => void decide('deny')}>Deny</Button>
                    </div>
                </div>
            ) : (
                <p className="mt-4 text-sm leading-relaxed text-primary">
                    {appeal.status === 'upheld' ? 'Upheld' : 'Denied'}
                    {appeal.decided_at && ` ${appealDateText(appeal.decided_at)}`}{appeal.decided_by && ` by ${appeal.decided_by}`}.
                    {appeal.decision_reason && ` ${appeal.decision_reason}`}
                    {appeal.score_gone && ' The score is no longer on the Global Scoreboard.'}
                </p>
            )}
            {error && <p className="mt-3 text-sm ink-danger" role="alert">{error}</p>}
        </Panel>
    );
}

export default function SuperAdminAppeals() {
    const [lists, setLists] = useState<{ pending: Appeal[]; decided: Appeal[] } | null>(null);
    const { load, phase } = useRetryingLoad(
        () => {
            const token = getToken();
            return fetch('/api/admin/standings/appeals', { headers: token ? { Authorization: `Bearer ${token}` } : {} });
        },
        async res => { setLists(await res.json()); },
        'appeals',
    );
    useEffect(() => { load(); }, [load]);

    return (
        <PageShell>
            <PageTitle title="Appeals" sub="Scores that were not verified, so they earn no points in the Witness only standings, and whose player asks for another look." />
            {!lists ? (
                phase === 'retrying'
                    ? <LoadFailedNotice what="the appeals" onRetry={load} />
                    : <SkeletonRows count={3} label="Loading the appeals" />
            ) : (
                <div className="mt-6">
                    {lists.pending.length === 0
                        ? <EmptyState title="No appeals are waiting">A new one shows up here, and you get a message when operator alerts are on.</EmptyState>
                        : <div className="grid gap-5">{lists.pending.map(a => <AppealCard key={a.id} appeal={a} onDecided={load} />)}</div>}
                    {lists.decided.length > 0 && (
                        <section aria-labelledby="appeals-decided" className="mt-10">
                            <h2 id="appeals-decided" className="mb-3 font-display text-lg text-primary">Decided</h2>
                            <div className="grid gap-5">{lists.decided.map(a => <AppealCard key={a.id} appeal={a} onDecided={load} />)}</div>
                        </section>
                    )}
                </div>
            )}
        </PageShell>
    );
}
