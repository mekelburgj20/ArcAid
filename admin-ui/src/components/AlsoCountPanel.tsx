import { useState } from 'react';
import Button from './parts/Button';

/**
 * B1 (ADR 0054) - "Also count this score in:". Shown on the score sheet's
 * success card when the server says this score may also count in other
 * Open-play tournaments of the room running the same table. One box per
 * tournament, ticked by default; Confirm counts the score in every ticked one
 * as ONE play linked across them (one Global copy, one Lobby post, whatever
 * is ticked) and shows each tournament's answer: counted, or refused and why.
 */

export interface AlsoCountTarget {
    tournamentId: string;
    tournamentName: string;
    gameId: string;
    gameName: string;
    roundNo: number | null;
}

export interface AlsoCountOffer {
    historyId: number;
    eligible: AlsoCountTarget[];
}

interface AlsoCountResult {
    tournamentId: string;
    tournamentName: string;
    status: 'counted' | 'refused';
    reason?: string;
}

export default function AlsoCountPanel({ roomId, offer, token }: {
    roomId: string;
    offer: AlsoCountOffer;
    token: string | null;
}) {
    const [chosen, setChosen] = useState<Set<string>>(() => new Set(offer.eligible.map(t => t.tournamentId)));
    const [busy, setBusy] = useState(false);
    const [results, setResults] = useState<AlsoCountResult[] | null>(null);
    const [error, setError] = useState<string | null>(null);

    if (offer.eligible.length === 0) return null;

    const toggle = (id: string) => setChosen(prev => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id); else next.add(id);
        return next;
    });

    const confirm = async () => {
        setBusy(true);
        setError(null);
        try {
            const res = await fetch(`/api/rooms/${roomId}/score-history/${offer.historyId}/also-count`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
                body: JSON.stringify({ tournamentIds: [...chosen] }),
            });
            const data = await res.json().catch(() => ({})) as { results?: AlsoCountResult[]; error?: string };
            if (!res.ok || !data.results) {
                setError(data.error ?? 'Could not count this score anywhere else.');
            } else {
                setResults(data.results);
            }
        } catch {
            setError('Network error. Your score is in; try again from the table\'s page.');
        }
        setBusy(false);
    };

    return (
        <div className="text-left px-3 py-3 rounded-lg bg-raised/40 border border-border/60 space-y-2" data-testid="also-count-panel">
            <p className="text-xs text-primary font-medium">Also count this score in:</p>
            {results ? (
                <ul className="space-y-1" data-testid="also-count-results">
                    {results.map(r => (
                        <li key={r.tournamentId} className="text-xs leading-snug break-words">
                            <span className="text-primary font-medium">{r.tournamentName}</span>
                            {r.status === 'counted'
                                ? <span className="text-neon-cyan">: counted</span>
                                : <span className="ink-danger">: not counted. {r.reason}</span>}
                        </li>
                    ))}
                </ul>
            ) : (
                <>
                    <div className="space-y-1.5">
                        {offer.eligible.map(t => (
                            <label key={t.tournamentId} className="flex items-start gap-2 text-xs text-muted cursor-pointer">
                                <input
                                    type="checkbox"
                                    checked={chosen.has(t.tournamentId)}
                                    onChange={() => toggle(t.tournamentId)}
                                    disabled={busy}
                                    className="rounded border-border mt-0.5"
                                />
                                <span className="break-words min-w-0">
                                    <span className="text-primary">{t.tournamentName}</span>
                                    {t.roundNo != null && <> (round {t.roundNo})</>}
                                </span>
                            </label>
                        ))}
                    </div>
                    <p className="text-[11px] text-muted leading-snug">
                        It stays one play: it shows once on the Global Scoreboard and in your history.
                    </p>
                    {error && <p className="text-xs ink-danger">{error}</p>}
                    <Button size="sm" onClick={confirm} disabled={busy || chosen.size === 0} className="w-full">
                        {busy ? 'Counting…' : chosen.size === 1 ? 'Count it there too' : `Count it in these ${chosen.size}`}
                    </Button>
                </>
            )}
        </div>
    );
}
