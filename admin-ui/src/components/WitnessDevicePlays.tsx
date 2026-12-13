import { useCallback, useEffect, useMemo, useState } from 'react';
import { History, RefreshCw } from 'lucide-react';
import { formatScore, scoreTitle } from '../lib/format';
import { reasonLines, sittingCause, whenText, type DevicePerson, type DevicePlay, type DeviceSitting } from '../lib/witnessPlays';
import { Destination } from './WitnessRecentPlays';
import Button from './parts/Button';

/**
 * W131.3 (ADR 0045, docs/shared-device-plan.md §7) - "Plays on this device",
 * under a SHARED Witness device on Account Settings: every play on the device
 * since you joined it, whoever it went to (ruling 6: everyone on a device sees
 * all its plays), grouped by sitting. Each sitting names who the plays went to
 * and what decided it (`sittingCause`): the Playing as choice (who made it, on
 * the cabinet or the web), the player the device itself named, or "nobody had
 * chosen".
 *
 * W131.4 (§6) - tick plays to move them to the person who really played them.
 * Your own: "Not me", choosing who played. Someone else's: "That was me". The
 * other side has to agree (Account Settings → move requests); until then the
 * plays stay where they are and say who has to answer.
 */

const SHOWN = 4;

type Body = { sittings: DeviceSitting[]; people: DevicePerson[] };

/** A play that can be ticked: not already held by a request, and not moved here already. */
function tickable(p: DevicePlay): boolean {
    return !p.pending && p.moved?.direction !== 'in' && p.playId != null;
}

export default function WitnessDevicePlays({ deviceId, deviceType, playerToken, onMoveRequested }: {
    deviceId: string;
    deviceType?: 'atgames' | 'desktop';
    playerToken: string | null;
    /** W131.4 - a request was sent (the requests list reloads). */
    onMoveRequested?: () => void;
}) {
    const what = deviceType === 'desktop' ? 'PC' : 'cabinet';
    const [open, setOpen] = useState(false);
    const [body, setBody] = useState<Body | null>(null);
    const [failed, setFailed] = useState(false);
    const [loading, setLoading] = useState(false);
    const [all, setAll] = useState(false);
    const [ticked, setTicked] = useState<Set<number>>(new Set());
    const [giveTo, setGiveTo] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [sent, setSent] = useState<string | null>(null);

    /** The sittings, or null when they could not be read. Sets no state itself. */
    const fetchBody = useCallback(async (): Promise<Body | null> => {
        if (!playerToken) return null;
        try {
            const res = await fetch(`/api/me/witness/devices/${encodeURIComponent(deviceId)}/plays?limit=60`, {
                headers: { Authorization: `Bearer ${playerToken}` },
            });
            const json = res.ok ? await res.json() : null;
            return json && Array.isArray(json.sittings)
                ? { sittings: json.sittings, people: Array.isArray(json.people) ? json.people : [] }
                : null;
        } catch {
            return null;
        }
    }, [deviceId, playerToken]);

    const apply = useCallback((next: Body | null) => {
        if (next) { setBody(next); setFailed(false); } else { setFailed(true); }
    }, []);

    useEffect(() => {
        if (!open) return;
        let live = true;
        void fetchBody().then(next => { if (live) apply(next); });
        return () => { live = false; };
    }, [open, fetchBody, apply]);

    const reload = async () => {
        setLoading(true);
        apply(await fetchBody());
        setLoading(false);
    };

    const sittings = body?.sittings ?? null;
    const shown = sittings ? (all ? sittings : sittings.slice(0, SHOWN)) : [];
    const plays = useMemo(() => (sittings ?? []).flatMap(s => s.plays), [sittings]);
    const picked = plays.filter(p => p.playId != null && ticked.has(p.playId));
    const holders = new Set(picked.map(p => p.userId));
    const mine = picked.length > 0 && picked.every(p => p.isYou);
    const theirs = picked.length > 0 && holders.size === 1 && !mine;
    const others = (body?.people ?? []).filter(p => !p.isYou);

    const toggle = (id: number) => {
        setSent(null);
        setError(null);
        setTicked(prev => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id); else next.add(id);
            return next;
        });
    };

    const send = async (toUserId: string | null) => {
        if (!playerToken || picked.length === 0) return;
        setBusy(true);
        setError(null);
        try {
            const res = await fetch(`/api/me/witness/devices/${encodeURIComponent(deviceId)}/moves`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${playerToken}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ plays: picked.map(p => p.playId), ...(toUserId ? { toUserId } : {}) }),
            });
            const json = await res.json().catch(() => ({}));
            if (!res.ok) {
                const reasons: string[] = Array.isArray(json.reasons) ? json.reasons : [];
                setError([json.error || "Couldn't send the request.", ...(reasons.length > 1 ? reasons : [])].join('\n'));
                return;
            }
            const answerer = toUserId
                ? (others.find(o => o.userId === toUserId)?.label || 'the other player')
                : (picked[0]?.label || 'the other player');
            setSent(`Sent. The ${picked.length === 1 ? 'play stays' : 'plays stay'} where ${picked.length === 1 ? 'it is' : 'they are'} until ${answerer} agrees.`);
            setTicked(new Set());
            setGiveTo('');
            onMoveRequested?.();
            apply(await fetchBody());
        } catch {
            setError("Couldn't send the request.");
        } finally {
            setBusy(false);
        }
    };

    return (
        <div className="mt-2" data-testid={`witness-device-plays-${deviceId}`}>
            <div className="flex items-center gap-3">
                <button
                    type="button"
                    onClick={() => setOpen(v => !v)}
                    aria-expanded={open}
                    className="inline-flex items-center gap-1 text-xs text-muted hover:text-primary cursor-pointer"
                >
                    <History size={12} aria-hidden="true" />
                    {open ? 'Hide plays on this device' : `Plays on this ${what}`}
                </button>
                {open && (
                    <button
                        type="button"
                        onClick={() => void reload()}
                        disabled={loading}
                        className="inline-flex items-center gap-1 text-xs text-muted hover:text-primary disabled:opacity-50 cursor-pointer"
                        aria-label="Refresh plays on this device"
                    >
                        <RefreshCw size={12} aria-hidden="true" className={loading ? 'animate-spin' : ''} /> Refresh
                    </button>
                )}
            </div>

            {open && (
                <div className="mt-2">
                    <p className="text-xs text-faint mb-2">
                        Every game on this {what} since you joined it, newest first, and who it went to. Everyone on
                        the {what} sees this list. Went to the wrong person? Tick the plays and move them; the other
                        person has to agree.
                    </p>
                    {failed && <p className="text-xs ink-danger">Couldn't load the plays. Try Refresh.</p>}
                    {!sittings && !failed && <p className="text-xs text-muted">Loading…</p>}
                    {sittings && sittings.length === 0 && !failed && (
                        <p className="text-xs text-muted">No plays on this {what} since you joined it yet.</p>
                    )}

                    {picked.length > 0 && (
                        <div className="mb-2 px-3 py-2 rounded bg-raised flex flex-wrap items-center gap-2" data-testid="witness-move-bar">
                            <span className="text-xs text-primary">{picked.length === 1 ? '1 play ticked' : `${picked.length} plays ticked`}</span>
                            {mine && others.length > 0 && (
                                <>
                                    <span className="text-xs text-muted">Not me. It was</span>
                                    <select
                                        aria-label="Who played them"
                                        value={giveTo}
                                        disabled={busy}
                                        onChange={e => setGiveTo(e.target.value)}
                                        className="bg-deep border border-border rounded px-2 py-1 text-xs text-primary cursor-pointer"
                                    >
                                        <option value="">choose…</option>
                                        {others.map(o => <option key={o.userId} value={o.userId}>{o.label || 'A player'}</option>)}
                                    </select>
                                    <Button variant="primary" size="xs" disabled={busy || !giveTo} onClick={() => void send(giveTo)}>
                                        Ask them to take {picked.length === 1 ? 'it' : 'them'}
                                    </Button>
                                </>
                            )}
                            {theirs && (
                                <Button variant="primary" size="xs" disabled={busy} onClick={() => void send(null)}>
                                    That was me
                                </Button>
                            )}
                            {!mine && !theirs && (
                                <span className="text-xs text-muted">Tick the plays of one person at a time.</span>
                            )}
                            <Button variant="secondary" size="xs" disabled={busy} onClick={() => setTicked(new Set())}>Clear</Button>
                        </div>
                    )}
                    {error && <p className="mb-2 text-xs ink-danger whitespace-pre-line" role="alert">{error}</p>}
                    {sent && <p className="mb-2 text-xs text-muted" role="status">{sent}</p>}

                    {shown.length > 0 && (
                        <ol className="space-y-2">
                            {shown.map(s => (
                                <li key={`${s.plays[0]?.key ?? ''}|${s.userId}`} className="border border-border rounded" data-testid="witness-sitting">
                                    <div className="px-3 py-1.5 bg-raised border-b border-border">
                                        <p className="text-sm">
                                            <span className="text-primary font-medium">{s.isYou ? 'You' : (s.label || 'A player')}</span>
                                            <span className="text-xs text-faint ml-2">
                                                {s.plays.length === 1 ? '1 game' : `${s.plays.length} games`}
                                            </span>
                                        </p>
                                        <p className="text-xs text-muted">{sittingCause(s, what)}</p>
                                    </div>
                                    <ul className="divide-y divide-border">
                                        {s.plays.map(play => (
                                            <li key={play.key} className="px-3 py-2 flex gap-2">
                                                {body && body.people.length > 1 && (
                                                    <input
                                                        type="checkbox"
                                                        className="mt-1 shrink-0 cursor-pointer"
                                                        aria-label={`Move ${play.tableName} ${formatScore(play.score)}`}
                                                        disabled={!tickable(play) || busy}
                                                        checked={play.playId != null && ticked.has(play.playId)}
                                                        onChange={() => play.playId != null && toggle(play.playId)}
                                                    />
                                                )}
                                                <div className="min-w-0 flex-1">
                                                    <div className="flex flex-wrap items-baseline gap-x-2">
                                                        <span className="text-sm font-medium">{play.tableName}</span>
                                                        <span className="text-sm tabular-nums" title={scoreTitle(play.score)}>{formatScore(play.score)}</span>
                                                        {play.attribution === 'fallback' && (
                                                            <span
                                                                className="text-xs text-faint"
                                                                title={`The ${what} did not report its clock, so this went to whoever was playing when it arrived.`}
                                                            >
                                                                by arrival time
                                                            </span>
                                                        )}
                                                        <span className="text-xs text-faint ml-auto">{whenText(play.receivedAt)}</span>
                                                    </div>
                                                    <div className="mt-1 flex flex-wrap gap-1.5">
                                                        {play.destinations.map((d, i) => <Destination key={i} d={d} whose={play.isYou ? undefined : (play.label || 'A player')} />)}
                                                    </div>
                                                    {play.pending && (
                                                        <p className="mt-1 text-xs ink-lead" data-testid="witness-play-pending">
                                                            {play.pending.waitingForYou
                                                                ? `Asked to move to ${play.pending.toLabel || 'another player'}: waiting for your answer (above).`
                                                                : `Asked to move to ${play.pending.toLabel || 'another player'}: waiting for ${play.pending.waitingForLabel || 'the other player'} to agree.`}
                                                        </p>
                                                    )}
                                                    {reasonLines(play, play.isYou).map(line => (
                                                        <p key={line} className="mt-1 text-xs text-muted">{line}</p>
                                                    ))}
                                                </div>
                                            </li>
                                        ))}
                                    </ul>
                                </li>
                            ))}
                        </ol>
                    )}
                    {sittings && sittings.length > SHOWN && (
                        <button
                            type="button"
                            onClick={() => setAll(v => !v)}
                            className="mt-2 text-xs text-muted hover:text-primary underline cursor-pointer"
                        >
                            {all ? 'Show fewer' : `Show all ${sittings.length} sittings`}
                        </button>
                    )}
                </div>
            )}
        </div>
    );
}
