import { useCallback, useEffect, useState } from 'react';
import { ArrowRightLeft } from 'lucide-react';
import { formatScore, scoreTitle } from '../lib/format';
import { moveHeadline, previewText, whenText, type MoveRequest } from '../lib/witnessPlays';
import Button from './parts/Button';
import { ConfirmDialog } from './parts/Dialog';

/**
 * W131.4 (ADR 0045, docs/shared-device-plan.md §6-7) - move requests on
 * Account Settings → Arcaid Witness devices. Incoming (Accept / Decline, with
 * where each play would count for the one receiving it), outgoing (Cancel),
 * and what was decided in the last week. Renders nothing when there are none.
 *
 * Words (§7): "move", never "swap"; "Bob says 4 plays credited to you were
 * Bob's." Never a pronoun for a player (names only).
 */

type Lists = { incoming: MoveRequest[]; outgoing: MoveRequest[]; recent: MoveRequest[] };

const DECIDED: Record<string, string> = {
    accepted: 'Moved',
    declined: 'Declined',
    cancelled: 'Cancelled',
    expired: 'Expired',
    failed: "Couldn't be moved",
};

export default function WitnessMoveRequests({ playerToken, reloadKey = 0, onChanged }: {
    playerToken: string | null;
    /** Bump to reload (a request was just sent from a device's plays). */
    reloadKey?: number;
    /** A request was answered (the device's plays may have changed). */
    onChanged?: () => void;
}) {
    const [lists, setLists] = useState<Lists | null>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [confirm, setConfirm] = useState<MoveRequest | null>(null);

    /** The lists, or null when they could not be read. Sets no state itself. */
    const fetchLists = useCallback(async (): Promise<Lists | null> => {
        if (!playerToken) return null;
        try {
            const res = await fetch('/api/me/witness/moves', { headers: { Authorization: `Bearer ${playerToken}` } });
            const json = res.ok ? await res.json() : null;
            return json && Array.isArray(json.incoming) ? json as Lists : null;
        } catch {
            return null;
        }
    }, [playerToken]);

    useEffect(() => {
        let live = true;
        void fetchLists().then(next => { if (live && next) setLists(next); });
        return () => { live = false; };
    }, [fetchLists, reloadKey]);

    const act = async (m: MoveRequest, action: 'accept' | 'decline' | 'cancel') => {
        if (!playerToken) return;
        setBusy(true);
        setError(null);
        try {
            const res = await fetch(`/api/me/witness/moves/${m.id}/${action}`, {
                method: 'POST', headers: { Authorization: `Bearer ${playerToken}` },
            });
            if (!res.ok) {
                const json = await res.json().catch(() => ({}));
                const reasons: string[] = Array.isArray(json.reasons) ? json.reasons : [];
                setError([json.error || "Couldn't do that.", ...(reasons.length > 1 ? reasons : [])].join('\n'));
            }
            const next = await fetchLists();
            if (next) setLists(next);
            onChanged?.();
        } finally {
            setBusy(false);
            setConfirm(null);
        }
    };

    if (!lists) return null;
    const { incoming, outgoing, recent } = lists;
    if (incoming.length + outgoing.length + recent.length === 0) return null;

    const playList = (m: MoveRequest, withPreview: boolean) => (
        <ul className="mt-1 space-y-0.5">
            {m.plays.map(p => (
                <li key={p.playId} className="text-xs">
                    <span className="text-primary">{p.tableName}</span>{' '}
                    <span className="tabular-nums" title={scoreTitle(p.score)}>{formatScore(p.score)}</span>{' '}
                    <span className="text-faint">{whenText(p.playedAt)}</span>
                    {withPreview && p.preview && (
                        <span className="block text-muted">{previewText(p.preview, m.toYou, m.toLabel)}</span>
                    )}
                </li>
            ))}
        </ul>
    );

    return (
        <div className="mb-3" data-testid="witness-move-requests">
            <p className="text-sm text-primary inline-flex items-center gap-1.5">
                <ArrowRightLeft size={14} aria-hidden="true" />
                Moving plays{incoming.length > 0 && <span className="text-xs ink-lead" data-testid="witness-move-count">({incoming.length} waiting for you)</span>}
            </p>
            {error && <p className="mt-1 text-xs ink-danger whitespace-pre-line" role="alert">{error}</p>}

            {incoming.map(m => (
                <div key={m.id} className="mt-2 px-3 py-2 rounded bg-raised" data-testid="witness-move-incoming">
                    <p className="text-sm">{moveHeadline(m)}</p>
                    <p className="text-xs text-faint">
                        On the {m.deviceKind === 'pc' ? 'PC' : 'cabinet'} · asked {whenText(m.createdAt)} · expires {whenText(m.expiresAt)}
                    </p>
                    {playList(m, true)}
                    <div className="mt-2 flex gap-2">
                        <Button variant="primary" size="xs" disabled={busy} onClick={() => setConfirm(m)}>Accept</Button>
                        <Button variant="secondary" size="xs" disabled={busy} onClick={() => void act(m, 'decline')}>Decline</Button>
                    </div>
                </div>
            ))}

            {outgoing.map(m => (
                <div key={m.id} className="mt-2 px-3 py-2 rounded bg-raised" data-testid="witness-move-outgoing">
                    <p className="text-sm">{moveHeadline(m)}</p>
                    <p className="text-xs text-faint">
                        Waiting for {(m.toYou ? m.fromLabel : m.toLabel) || 'the other player'} to agree · expires {whenText(m.expiresAt)}
                    </p>
                    {playList(m, true)}
                    <div className="mt-2">
                        <Button variant="secondary" size="xs" disabled={busy} onClick={() => void act(m, 'cancel')}>Cancel request</Button>
                    </div>
                </div>
            ))}

            {recent.map(m => (
                <div key={m.id} className="mt-2 px-3 py-1.5 text-xs text-muted" data-testid="witness-move-recent">
                    <span className="text-primary">{DECIDED[m.status] ?? m.status}</span>
                    {' · '}{moveHeadline(m)}
                    {m.reason && <span className="block">{m.reason}</span>}
                </div>
            ))}

            <ConfirmDialog
                open={confirm !== null}
                onCancel={() => setConfirm(null)}
                onConfirm={() => confirm && void act(confirm, 'accept')}
                busy={busy}
                tone="pink"
                confirmLabel="Move them"
                title={confirm && confirm.plays.length === 1 ? 'Move this play?' : `Move ${confirm?.plays.length ?? 0} plays?`}
                message={confirm
                    ? `They leave ${confirm.toYou ? (confirm.fromLabel || 'the other player') + "'s" : 'your'} boards and count for ${confirm.toYou ? 'you' : (confirm.toLabel || 'the other player')} wherever ${confirm.toYou ? 'your' : 'their'} device settings send them. The scores do not change. A play can be moved once.`
                    : ''}
            />
        </div>
    );
}
