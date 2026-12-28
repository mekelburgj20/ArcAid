import { useCallback, useEffect, useRef, useState } from 'react';
import { Lock, Clock } from 'lucide-react';
import { useRoom } from '../contexts/RoomContext';
import { api } from '../lib/api';
import { Dialog } from '../components/parts/Dialog';
import Button from '../components/parts/Button';
import { TextInput } from '../components/parts/Field';
import type { JumpItem } from '../components/parts/JumpList';
import PageShell from '../components/parts/PageShell';
import PageTitle from '../components/parts/PageTitle';
import Panel, { PanelGroup } from '../components/parts/Panel';
import { SkeletonRows } from '../components/parts/Skeleton';
import { useToast } from '../components/Toast';
import { nameOrPlayer } from '../lib/nameOrId';

/**
 * Sprint 11 — Admin Identity Management (plan §15, docs/contracts/sprint-02-merge-model.md).
 *
 * Two sections:
 *   1. Pending Claims — active anonymous identities in this room, with preview
 *      + merge confirmation flow. Re-runs preview inside a transaction on
 *      confirm; if state drifted, the server returns 409 + refreshed preview.
 *   2. Audit Chain — all merge records, with reverse action and a drill-down
 *      dialog that renders the reversal preview (what moves back, what stays).
 *
 * On the shared parts since G22.
 */

interface QueueEntry {
    id: number;
    serverNickname: string;
    guildId: string | null;
    firstSeenAt: string;
    status: string;
    anonymousScoreCount: number;
    potentialMatch: { discordUserId: string; username: string; avatarHash: string | null } | null;
}

interface FrozenGroup {
    tournamentId: string;
    tournamentName: string;
    completedAt: string;
    rowCount: number;
}

interface MergePreview {
    anonymousIdentityId: number;
    anonymousNickname: string;
    targetDiscordUserId: string;
    willMove: { submissions: string[]; community_scores: number[]; score_history: number[]; global_scores: string[] };
    frozenStay: FrozenGroup[];
    totalMovingRows: number;
    totalFrozenRows: number;
    previewHash: string;
}

interface ReversalPreview {
    mergeId: number;
    mergedAt: string;
    targetDiscordUserId: string;
    anonymousIdentityId: number;
    willReturn: { submissions: string[]; community_scores: number[]; score_history: number[]; global_scores: string[] };
    willStay: FrozenGroup[];
    totalReturningRows: number;
    totalStayingRows: number;
}

interface AuditEntry {
    id: number;
    anonymousIdentityId: number;
    targetDiscordUserId: string;
    adminDiscordUserId: string;
    createdAt: string;
    reversedAt: string | null;
    reversalAdminId: string | null;
    reason: string | null;
    anonymousNickname: string | null;
    anonymousStatus: string | null;
    targetUsername: string | null;
    summary: { moving: number; frozen: number };
}

/** Per-table rows-affected counts returned by the merge-player dry-run + commit. */
interface RenameRowsAffected {
    submissions: number;
    scores: number;
    community_scores: number;
    score_history: number;
    user_mappings: number;
    player_aliases: number;
}

/** Dry-run response from POST /rooms/:roomId/admin/merge-player?dryRun=true */
interface RenamePreview {
    dryRun: true;
    rowsAffected: RenameRowsAffected;
    total: number;
    globalIdentityWillUpdate: boolean;
}

/** Commit response from POST /rooms/:roomId/admin/merge-player */
interface RenameCommitResult {
    success: boolean;
    submissionsUpdated: number;
    scoresUpdated: number;
    rowsAffected: RenameRowsAffected;
    total: number;
    globalIdentityUpdated: boolean;
}

type PreviewModalState =
    | { kind: 'merge'; queueEntry: QueueEntry; preview: MergePreview; targetUserId: string }
    | { kind: 'reverse'; auditEntry: AuditEntry; preview: ReversalPreview }
    | { kind: 'rename'; fromUsername: string; toUsername: string; preview: RenamePreview };

const JUMP: JumpItem[] = [
    { id: 'identity-rename', title: 'Rename', tone: 'cyan' },
    { id: 'identity-claims', title: 'Claims', tone: 'pink' },
    { id: 'identity-history', title: 'History', tone: 'violet' },
];

export default function Identity() {
    const { roomId } = useRoom();
    const { toast } = useToast();
    const [queue, setQueue] = useState<QueueEntry[]>([]);
    const [audit, setAudit] = useState<AuditEntry[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [modal, setModal] = useState<PreviewModalState | null>(null);
    const [reason, setReason] = useState('');
    const [submitting, setSubmitting] = useState(false);
    const [targetInput, setTargetInput] = useState<Record<number, string>>({});
    const [mergeFrom, setMergeFrom] = useState('');
    const [mergeTo, setMergeTo] = useState('');
    const [renaming, setRenaming] = useState(false);

    // Step 1 — DRY-RUN preview. Replaces the old blind window.confirm() commit.
    const previewRenamePlayer = async () => {
        if (!roomId) return;
        const from = mergeFrom.trim();
        const to = mergeTo.trim();
        if (!from || !to) return;
        setError(null);
        setRenaming(true);
        try {
            const preview = await api.post<RenamePreview>(
                `/rooms/${roomId}/admin/merge-player?dryRun=true`,
                { fromUsername: from, toUsername: to },
            );
            setModal({ kind: 'rename', fromUsername: from, toUsername: to, preview });
            setReason('');
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Rename preview failed');
        } finally {
            setRenaming(false);
        }
    };

    // Step 2 — COMMIT the rename after the preview is reviewed.
    const confirmRename = async () => {
        if (!roomId || !modal || modal.kind !== 'rename') return;
        setSubmitting(true);
        try {
            const result = await api.post<RenameCommitResult>(
                `/rooms/${roomId}/admin/merge-player`,
                { fromUsername: modal.fromUsername, toUsername: modal.toUsername, reason: reason || undefined },
            );
            setModal(null);
            setMergeFrom('');
            setMergeTo('');
            toast(
                `Renamed: ${result.submissionsUpdated} submission${result.submissionsUpdated === 1 ? '' : 's'}, ${result.scoresUpdated} score${result.scoresUpdated === 1 ? '' : 's'} updated`,
                'success',
            );
            await refresh();
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Rename failed');
        } finally {
            setSubmitting(false);
        }
    };

    const refresh = useCallback(async () => {
        if (!roomId) return;
        setLoading(true);
        setError(null);
        try {
            const [q, a] = await Promise.all([
                api.get<QueueEntry[]>(`/rooms/${roomId}/admin/identity/queue`),
                api.get<AuditEntry[]>(`/rooms/${roomId}/admin/identity/audit?limit=100`),
            ]);
            setQueue(q);
            setAudit(a);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not load identity data');
        } finally {
            setLoading(false);
        }
    }, [roomId]);

    useEffect(() => { refresh(); }, [refresh]);

    const openMergePreview = async (q: QueueEntry) => {
        const targetUserId = (targetInput[q.id] || q.potentialMatch?.discordUserId || '').trim();
        if (!targetUserId) {
            setError('Pick a target Discord user ID (or use the suggested match).');
            return;
        }
        try {
            const preview = await api.post<MergePreview>(`/rooms/${roomId}/admin/identity/preview`, {
                anonymousIdentityId: q.id,
                targetUserId,
            });
            setModal({ kind: 'merge', queueEntry: q, preview, targetUserId });
            setReason('');
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Preview failed');
        }
    };

    const openReversalPreview = async (entry: AuditEntry) => {
        try {
            const { reversalPreview } = await api.get<{ record: AuditEntry; reversalPreview: ReversalPreview | null }>(
                `/rooms/${roomId}/admin/identity/${entry.id}`,
            );
            if (!reversalPreview) {
                setError('No reversal preview available (merge already reversed?).');
                return;
            }
            setModal({ kind: 'reverse', auditEntry: entry, preview: reversalPreview });
            setReason('');
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not load reversal preview');
        }
    };

    const confirmMerge = async () => {
        if (!modal || modal.kind !== 'merge') return;
        setSubmitting(true);
        try {
            await api.post(`/rooms/${roomId}/admin/identity/merge`, {
                anonymousIdentityId: modal.queueEntry.id,
                targetUserId: modal.targetUserId,
                reason: reason || undefined,
                previewHash: modal.preview.previewHash,
            });
            setModal(null);
            await refresh();
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Merge failed');
        } finally {
            setSubmitting(false);
        }
    };

    const confirmReverse = async () => {
        if (!modal || modal.kind !== 'reverse') return;
        setSubmitting(true);
        try {
            await api.post(`/rooms/${roomId}/admin/identity/${modal.auditEntry.id}/reverse`, {
                reason: reason || undefined,
            });
            setModal(null);
            await refresh();
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Reverse failed');
        } finally {
            setSubmitting(false);
        }
    };

    const sub = 'Rename or merge players, give anonymous scores to a Discord user, or undo a merge.';
    if (loading) {
        return (
            <PageShell width="admin">
                <PageTitle title="Identity" sub={sub} />
                <div className="mt-6"><SkeletonRows count={4} label="Loading identity records" /></div>
            </PageShell>
        );
    }

    return (
        <PageShell width="admin">
            <PageTitle title="Identity" sub={sub} />
            {error && (
                <p role="alert" className="mt-4 rounded bg-neon-amber/10 px-3 py-2 text-sm text-neon-amber">{error}</p>
            )}

            <PageShell width="admin" jump={JUMP} className="mt-6">
                <PanelGroup id="identity-rename" tone="cyan" title="Rename" sub="One player, one name, on every score in this room.">
                    <Panel wide title="Merge or rename a player">
                        <p className="mb-5 text-sm text-muted">
                            If the name is also wrong on iScored, fix it there first, or the next sync brings the old one back.
                            You see what changes before anything is saved.
                        </p>
                        <div className="grid gap-x-10 gap-y-6 lg:grid-cols-2">
                            <TextInput
                                id="identity-from"
                                label="From"
                                hint="The old or wrong name."
                                placeholder="e.g. PinWizrd"
                                autoComplete="off"
                                value={mergeFrom}
                                onChange={e => setMergeFrom(e.target.value)}
                            />
                            <TextInput
                                id="identity-to"
                                label="To"
                                hint="The correct name."
                                placeholder="e.g. PinWizard"
                                autoComplete="off"
                                value={mergeTo}
                                onChange={e => setMergeTo(e.target.value)}
                            />
                        </div>
                        <Button className="mt-5" disabled={renaming || !mergeFrom.trim() || !mergeTo.trim()} onClick={previewRenamePlayer}>
                            {renaming ? 'Previewing…' : 'Preview rename'}
                        </Button>
                    </Panel>
                </PanelGroup>

                <PanelGroup id="identity-claims" tone="pink" title="Claims" sub="Names with anonymous scores, waiting for an account.">
                    <Panel wide title={`Pending claims (${queue.length})`}>
                        {queue.length === 0 ? (
                            <p className="text-sm text-muted">No active anonymous identities.</p>
                        ) : (
                            <div className="grid gap-3">
                                {queue.map(q => (
                                    <div key={q.id} className="grid gap-4 rounded bg-raised/60 p-3 lg:grid-cols-2">
                                        <div className="min-w-0">
                                            <p className="text-sm font-semibold text-primary wrap-anywhere">"{q.serverNickname}"</p>
                                            <p className="mt-1 text-[13px] text-muted">
                                                {q.anonymousScoreCount} anonymous community score{q.anonymousScoreCount === 1 ? '' : 's'}
                                                {' · '}first seen {new Date(q.firstSeenAt).toLocaleDateString()}
                                            </p>
                                            {q.potentialMatch && (
                                                <p className="mt-1 text-[13px] text-muted">
                                                    Potential match: <span className="text-primary">@{q.potentialMatch.username}</span>
                                                </p>
                                            )}
                                        </div>
                                        <div className="min-w-0">
                                            <TextInput
                                                id={`identity-target-${q.id}`}
                                                label="Discord user ID"
                                                hint={q.potentialMatch ? 'Leave empty to use the potential match.' : 'The account that gets these scores.'}
                                                autoComplete="off"
                                                value={targetInput[q.id] ?? ''}
                                                onChange={e => setTargetInput(s => ({ ...s, [q.id]: e.target.value }))}
                                                placeholder={q.potentialMatch?.discordUserId}
                                            />
                                            <Button size="sm" className="mt-3" aria-label={`Preview merge of ${q.serverNickname}`} onClick={() => openMergePreview(q)}>
                                                Preview merge
                                            </Button>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        )}
                    </Panel>
                </PanelGroup>

                <PanelGroup id="identity-history" tone="violet" title="History" sub="Every merge in this room. Finished tournaments keep their names.">
                    <Panel wide title={`Merges (${audit.length})`}>
                        {audit.length === 0 ? (
                            <p className="text-sm text-muted">No merges recorded in this room yet.</p>
                        ) : (
                            <div className="grid gap-2">
                                {audit.map(a => (
                                    <div key={a.id} className="flex flex-col gap-2 rounded bg-raised/60 px-3 py-2 sm:flex-row sm:items-center sm:justify-between">
                                        <div className="min-w-0">
                                            <p className="text-sm text-primary wrap-anywhere">
                                                "{a.anonymousNickname ?? '?'}" → {a.targetUsername ? `@${a.targetUsername}` : nameOrPlayer(null, a.targetDiscordUserId)}
                                            </p>
                                            <p className="mt-0.5 text-[13px] text-muted wrap-anywhere">
                                                {new Date(a.createdAt).toLocaleString()}
                                                {' · '}{a.summary.moving} row{a.summary.moving === 1 ? '' : 's'} moved
                                                {a.summary.frozen > 0 && <> · {a.summary.frozen} frozen tournament{a.summary.frozen === 1 ? '' : 's'}</>}
                                                {a.reason && <> · <em>{a.reason}</em></>}
                                            </p>
                                        </div>
                                        {!a.reversedAt ? (
                                            <Button variant="secondary" size="xs" className="shrink-0 self-start sm:self-center" aria-label={`Reverse the merge of ${a.anonymousNickname ?? 'this name'}`} onClick={() => openReversalPreview(a)}>
                                                Reverse
                                            </Button>
                                        ) : (
                                            <span className="inline-flex shrink-0 items-center gap-1 text-[13px] text-muted">
                                                <Lock size={12} aria-hidden="true" /> Reversed {new Date(a.reversedAt).toLocaleDateString()}
                                            </span>
                                        )}
                                    </div>
                                ))}
                            </div>
                        )}
                    </Panel>
                </PanelGroup>
            </PageShell>

            {modal && <PreviewModal
                state={modal}
                reason={reason}
                setReason={setReason}
                submitting={submitting}
                onClose={() => setModal(null)}
                onConfirm={
                    modal.kind === 'merge' ? confirmMerge
                        : modal.kind === 'reverse' ? confirmReverse
                            : confirmRename
                }
            />}
        </PageShell>
    );
}

function PreviewModal({
    state,
    reason,
    setReason,
    submitting,
    onClose,
    onConfirm,
}: {
    state: PreviewModalState;
    reason: string;
    setReason: (s: string) => void;
    submitting: boolean;
    onClose: () => void;
    onConfirm: () => void;
}) {
    // Focus starts on Cancel: the field is under the preview, and focusing it would scroll the preview away.
    const cancelRef = useRef<HTMLButtonElement>(null);
    let label: string;
    let title: string;
    let confirmLabel: string;
    if (state.kind === 'rename') {
        label = 'Rename';
        title = `Rename "${state.fromUsername}" → "${state.toUsername}"`;
        confirmLabel = 'Confirm rename';
    } else if (state.kind === 'merge') {
        label = 'Merge';
        title = `Merge "${state.preview.anonymousNickname}" → @${state.targetUserId}`;
        confirmLabel = 'Confirm merge';
    } else {
        label = 'Reverse';
        title = `Reverse merge #${state.preview.mergeId}`;
        confirmLabel = 'Reverse merge';
    }

    return (
        <Dialog
            open
            onOpenChange={next => { if (!next && !submitting) onClose(); }}
            label={label}
            title={title}
            size="md"
            initialFocusRef={cancelRef}
            footer={(
                <>
                    <Button ref={cancelRef} variant="secondary" onClick={onClose} disabled={submitting}>Cancel</Button>
                    <Button onClick={onConfirm} disabled={submitting} aria-busy={submitting || undefined}>
                        {submitting ? 'Working…' : confirmLabel}
                    </Button>
                </>
            )}
        >
            <div className="space-y-3 text-sm break-words">
                {state.kind === 'rename' ? (
                    <RenamePreviewBody state={state} />
                ) : (
                    <MovePreviewBody state={state} />
                )}
                <TextInput
                    id="identity-reason"
                    label="Reason"
                    optional
                    value={reason}
                    onChange={e => setReason(e.target.value)}
                    placeholder="Context for the audit log"
                />
            </div>
        </Dialog>
    );
}

/** Per-table rows-affected body for the rename dry-run preview. */
function RenamePreviewBody({ state }: { state: Extract<PreviewModalState, { kind: 'rename' }> }) {
    const { rowsAffected, total, globalIdentityWillUpdate } = state.preview;
    const rows: { label: string; count: number }[] = [
        { label: 'Submissions', count: rowsAffected.submissions },
        { label: 'Scores', count: rowsAffected.scores },
        { label: 'Community scores', count: rowsAffected.community_scores },
        { label: 'Score history', count: rowsAffected.score_history },
        { label: 'User mappings', count: rowsAffected.user_mappings },
        { label: 'Player aliases', count: rowsAffected.player_aliases },
    ];
    return (
        <>
            <p className="text-muted">
                Records to rewrite from <span className="text-primary">"{state.fromUsername}"</span> to{' '}
                <span className="text-neon-cyan">"{state.toUsername}"</span> in this room:
            </p>
            <div className="space-y-1.5">
                {rows.map(r => (
                    <div
                        key={r.label}
                        className="px-3 py-2 rounded bg-neon-cyan/5 border border-neon-cyan/20 flex items-center justify-between"
                    >
                        <span className="text-muted">{r.label}</span>
                        <strong className="text-neon-cyan">{r.count}</strong>
                    </div>
                ))}
            </div>
            <div className="px-3 py-2 rounded bg-neon-cyan/10 border border-neon-cyan/30 flex items-center justify-between">
                <span className="text-primary font-medium">Total rows affected</span>
                <strong className="text-neon-cyan">{total}</strong>
            </div>
            {!globalIdentityWillUpdate && (
                <div className="px-3 py-2 rounded bg-neon-amber/5 border border-neon-amber/20">
                    <p className="text-neon-amber inline-flex items-center gap-1">
                        <Clock size={12} />
                        Global identity (user mappings &amp; player aliases) stays put — requires a super-admin.
                    </p>
                </div>
            )}
        </>
    );
}

/** Moving-rows + frozen-tournament body shared by the merge and reverse previews. */
function MovePreviewBody({ state }: { state: Extract<PreviewModalState, { kind: 'merge' | 'reverse' }> }) {
    const movingCount = state.kind === 'merge' ? state.preview.totalMovingRows : state.preview.totalReturningRows;
    const frozenGroups = state.kind === 'merge' ? state.preview.frozenStay : state.preview.willStay;
    const frozenCount = state.kind === 'merge' ? state.preview.totalFrozenRows : state.preview.totalStayingRows;
    return (
        <>
            <div className="px-3 py-2 rounded bg-neon-cyan/5 border border-neon-cyan/20">
                <p className="text-primary">
                    <strong className="text-neon-cyan">{movingCount}</strong> score{movingCount === 1 ? '' : 's'} will{' '}
                    {state.kind === 'merge'
                        ? <>attribute to <span className="text-neon-cyan">@{state.targetUserId}</span></>
                        : 'return to the anonymous identity'}.
                </p>
            </div>
            {frozenCount > 0 && (
                <div className="px-3 py-2 rounded bg-neon-amber/5 border border-neon-amber/20">
                    <p className="text-neon-amber inline-flex items-center gap-1">
                        <Clock size={12} />
                        {frozenCount} row{frozenCount === 1 ? ' stays' : 's stay'} put — frozen by completed tournament{frozenGroups.length === 1 ? '' : 's'}
                    </p>
                    <ul className="mt-1 list-disc list-inside space-y-0.5 text-muted">
                        {frozenGroups.map(g => (
                            <li key={g.tournamentId}>
                                {g.tournamentName} (closed {new Date(g.completedAt).toLocaleDateString()}) — {g.rowCount} row{g.rowCount === 1 ? '' : 's'}
                            </li>
                        ))}
                    </ul>
                </div>
            )}
        </>
    );
}
