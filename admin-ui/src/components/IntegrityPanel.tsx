import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, ShieldAlert, ShieldCheck } from 'lucide-react';
import NeonButton from './NeonButton';
import { Dialog } from './parts/Dialog';
import Button from './parts/Button';
import { useConfirm } from '../hooks/useConfirm';
import { api } from '../lib/api';
import { INTEGRITY_MODE_LABEL, normalizeIntegrityMode, type IntegrityMode } from '../lib/integrityForm';
import type { Tournament } from '../lib/tournamentFormPayload';
import { formatScore, parseServerDate, relativeTimeFrom } from '../lib/format';
import { SIGNED_OTHER_GAME_TEXT, SIGNED_RECORD_OTHER_GAME, signedTitleFor } from '../lib/integrityBadge';
import ChipDetail from './ChipDetail';
import { MidnightChip } from './IntegrityChip';
import {
    MIDNIGHT_RESULT_TEXT, counterText, deviceTimeText, isMidnightBy, midnightLabel, settingText, utcOffsetText,
    type MidnightEvidence, type MidnightResult,
} from '../lib/midnight';
import { summarizeAttempts } from '../lib/attemptsLeft';

/**
 * Integrity panel (v2.166.0, ADR 0027; Castcade ADR 0005) — the runner's view
 * of one tournament's conditions: which catalogue table each game requires,
 * and what the Castcade companion measured for every witness score it posted.
 *
 * Uses `api.*` deliberately: this is a ROOM-ADMIN surface reached from
 * /:slug/admin/tournaments (the evidence read and the requirements PATCH both
 * need the admin token). The tournament's MODE and RULES are edited on the
 * tournament form; this panel is where the per-game table is named, because a
 * tournament's games are not known when its form is filled in.
 *
 * Nothing here filters or re-ranks a board. A flagged row in the evidence
 * table is a measurement for a human to look at; in Sanctioned play the
 * ingest already held it out (`outcome: not_sanctioned`), in Open play it is
 * on the board with a chip.
 */

type IntegrityGame = {
    gameId: string;
    name: string;
    status: string;
    requiredVpsTableId: string | null;
    requiredRom: string | null;
    requiredFingerprint: string | null;
    /** null = this game is not linked to the catalogue, so no table list exists for it. */
    globalGameId?: string | null;
};

type IntegrityResponse = {
    tournamentId: string;
    mode: string;
    rules: Record<string, unknown>;
    games: IntegrityGame[];
    verdicts: Record<string, { verdict: 'pass' | 'flagged'; reasons: string[] }>;
    /** v2.167.0 (ADR 0029) — attempts per player per table; null / absent = unlimited. */
    maxAttempts?: number | null;
    /** W123.2 (ADR 0050) — midnight games are kept off this board, in either mode. Absent on an older server. */
    refuseMidnight?: boolean;
};

/** One row of `GET .../admin/tournaments/:id/attempts` (`AttemptAdminRow` in `AttemptService.ts`). */
export type AttemptRow = {
    id: number;
    gameId: string;
    gameName: string | null;
    userId: string;
    /** Resolved server-side (display name → username → alias); never a raw id. */
    playerLabel: string;
    attemptNo: number;
    /** W126 — `practice`: a game started while the player's attempts were paused; it used no attempt. */
    status: 'counted' | 'over_limit' | 'scored' | 'void' | 'unreported' | 'practice';
    late: boolean;
    startedTs: number;
    receivedAt: string;
    endedTs: number | null;
    score: number | null;
    scoreHistoryId: number | null;
    tableName: string | null;
    voidedAt: string | null;
    voidable: boolean;
    /** W68 — an over-the-limit play the host can count now (it carries its score and the player has room). */
    reinstatable?: boolean;
    /** W68 — why an over-the-limit row cannot be reinstated, for the disabled button's title. */
    reinstateBlockedReason?: string | null;
    /** W68 — the player's used attempts on this table. */
    used?: number;
    /** W69 — a voided row the host can put back. Absent on an older server. */
    restorable?: boolean;
};

/** Plain-English attempt status, as a runner reads it. */
const ATTEMPT_STATUS_LABEL: Record<AttemptRow['status'], string> = {
    counted: 'started, no score yet',
    scored: 'scored',
    over_limit: 'over the limit',
    unreported: 'start not reported, used no attempt',
    void: 'voided',
    practice: 'practice game, used no attempt',
};

/** W126 — a player whose attempts are paused on a table right now (the admin attempts read's `paused`). */
export type PausedPlayer = {
    gameId: string;
    gameName: string | null;
    userId: string;
    /** Resolved server-side; never a raw id. */
    playerLabel: string;
    pausedTs: number;
    practiceUsed: number;
    /** null = unlimited. */
    practiceLeft: number | null;
};

function AttemptsSection({ base, maxAttempts, games, toast }: {
    base: string;
    maxAttempts: number;
    games: IntegrityGame[];
    toast: IntegrityPanelProps['toast'];
}) {
    const [rows, setRows] = useState<AttemptRow[] | null>(null);
    const [failed, setFailed] = useState(false);
    const [busy, setBusy] = useState<number | null>(null);
    // W68 — a SCORED row's Void asks first, with "Also delete its score".
    const [confirming, setConfirming] = useState<number | null>(null);
    const [alsoDelete, setAlsoDelete] = useState(false);
    // Bumped after a void / reinstate: either changes which over-the-limit rows have room.
    const [reloadKey, setReloadKey] = useState(0);
    // W126 — the tournament's practice allowance (null = players cannot pause,
    // 0 = unlimited) and who is in practice mode now. Absent on an older server.
    const [practiceGames, setPracticeGames] = useState<number | null>(null);
    const [paused, setPaused] = useState<PausedPlayer[]>([]);

    useEffect(() => {
        let cancelled = false;
        api.get<{ attempts: AttemptRow[]; practiceGames?: number | null; paused?: PausedPlayer[] }>(`${base}/attempts`)
            .then(r => {
                if (cancelled) return;
                setRows(r.attempts ?? []);
                setPracticeGames(typeof r.practiceGames === 'number' ? r.practiceGames : null);
                setPaused(Array.isArray(r.paused) ? r.paused : []);
            })
            .catch(() => { if (!cancelled) { setRows([]); setFailed(true); } });
        return () => { cancelled = true; };
    }, [base, reloadKey]);

    const voidAttempt = async (row: AttemptRow, deleteScore = false) => {
        setBusy(row.id);
        try {
            const res = await api.post<{ success: boolean; scoreDeleted?: boolean; scoreDeleteError?: string }>(
                `${base}/attempts/${row.id}/void`, deleteScore ? { deleteScore: true } : {},
            );
            setRows(prev => (prev ?? []).map(r => r.id === row.id ? { ...r, status: 'void', voidable: false, reinstatable: false } : r));
            setConfirming(null);
            setAlsoDelete(false);
            if (row.status === 'practice') {
                toast(`Practice game ${row.attemptNo} given back to ${row.playerLabel}`, 'success');
            } else if (row.status === 'over_limit' || row.status === 'unreported') {
                toast(`Voided for ${row.playerLabel}. It had used no attempt`, 'success');
            } else if (deleteScore && res?.scoreDeleteError) {
                toast(`Attempt ${row.attemptNo} given back to ${row.playerLabel}, but its score was not deleted: ${res.scoreDeleteError}`, 'error');
            } else {
                toast(`Attempt ${row.attemptNo} given back to ${row.playerLabel}${deleteScore && res?.scoreDeleted ? ' and its score deleted' : ''}`, 'success');
            }
            setReloadKey(k => k + 1);
        } catch (err) {
            toast((err as Error)?.message || 'Could not void the attempt', 'error');
        } finally {
            setBusy(null);
        }
    };

    const reinstateAttempt = async (row: AttemptRow) => {
        setBusy(row.id);
        try {
            const res = await api.post<{ success: boolean; attemptNo: number; of: number }>(`${base}/attempts/${row.id}/reinstate`, {});
            setRows(prev => (prev ?? []).map(r => r.id === row.id
                ? { ...r, status: 'scored', attemptNo: res?.attemptNo ?? r.attemptNo, reinstatable: false, reinstateBlockedReason: null }
                : r));
            toast(`${row.playerLabel}'s ${row.score != null ? formatScore(row.score) : 'play'} now counts as attempt ${res?.attemptNo ?? '?'} of ${maxAttempts}`, 'success');
            setReloadKey(k => k + 1);
        } catch (err) {
            toast((err as Error)?.message || 'Could not reinstate the attempt', 'error');
        } finally {
            setBusy(null);
        }
    };

    // W69 — take a void back. The server decides what the row was and whether there is room for it.
    const restoreAttempt = async (row: AttemptRow) => {
        setBusy(row.id);
        try {
            const res = await api.post<{ success: boolean; status: AttemptRow['status']; attemptNo: number; scoreMissing?: boolean }>(
                `${base}/attempts/${row.id}/restore`, {},
            );
            setRows(prev => (prev ?? []).map(r => r.id === row.id
                ? { ...r, status: res.status, attemptNo: res.attemptNo, restorable: false, voidable: true }
                : r));
            toast(res.status === 'practice'
                ? `Practice game ${res.attemptNo} restored for ${row.playerLabel}`
                : res.status === 'over_limit' || res.status === 'unreported'
                ? `Restored for ${row.playerLabel}. It uses no attempt`
                : `Attempt ${res.attemptNo} restored for ${row.playerLabel}${res.scoreMissing ? '. Its score was deleted, so it is not back on the board' : ''}`, 'success');
            setReloadKey(k => k + 1);
        } catch (err) {
            toast((err as Error)?.message || 'Could not restore the attempt', 'error');
        } finally {
            setBusy(null);
        }
    };

    const byGame = new Map<string, AttemptRow[]>();
    for (const r of rows ?? []) {
        const list = byGame.get(r.gameId) ?? [];
        list.push(r);
        byGame.set(r.gameId, list);
    }
    const nameOf = (gameId: string, fallback: string | null) =>
        games.find(g => g.gameId === gameId)?.name ?? fallback ?? 'Unknown game';

    return (
        <section className="mb-6" data-testid="attempts-section">
            <h3 className="text-xs font-display uppercase tracking-wider text-muted mb-2">Attempts</h3>
            <p className="text-xs text-faint mb-3">
                Each player gets {maxAttempts} game start{maxAttempts === 1 ? '' : 's'} per table, counted by Arcaid Witness (Castcade when the game starts, a cabinet when it reports the game).
                Void gives an attempt back (a crashed companion, an honest mistake); a scored attempt can be voided too, optionally deleting its score.
                Restore takes a void back, if the player still has an attempt left for it; a score deleted with the void stays deleted.
                Reinstate counts an over-the-limit play once room exists.
                A score whose game start was never reported is listed here, uses no attempt and does not count.
                {practiceGames != null && (
                    <>
                        {' '}Practice mode is on: a player may pause their attempts on a table
                        {practiceGames === 0 ? ' for as many practice games as they like' : ` for up to ${practiceGames} practice game${practiceGames === 1 ? '' : 's'}`}.
                        A practice game uses no attempt and never reaches this board; voiding one gives it back.
                    </>
                )}
            </p>
            {paused.length > 0 && (
                <div className="mb-3 rounded border border-neon-amber/50 bg-neon-amber/5 px-3 py-2" data-testid="attempts-paused-now">
                    <p className="text-xs text-neon-amber mb-1">In practice mode now (games they start do not count)</p>
                    <ul className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
                        {paused.map(p => (
                            <li key={`${p.gameId}:${p.userId}`} data-testid="attempts-paused-player">
                                <span className="text-primary">{p.playerLabel}</span>{' '}
                                <span className="text-muted">
                                    on {nameOf(p.gameId, p.gameName)} since {formatWhen(new Date(p.pausedTs * 1000).toISOString())}
                                    {p.practiceLeft != null ? ` · ${p.practiceLeft} practice game${p.practiceLeft === 1 ? '' : 's'} left` : ''}
                                </span>
                            </li>
                        ))}
                    </ul>
                </div>
            )}
            {rows === null ? (
                <p className="text-xs text-muted">Loading…</p>
            ) : failed ? (
                <p className="text-xs text-neon-coral" role="alert">Could not load attempts.</p>
            ) : byGame.size === 0 ? (
                <p className="text-xs text-faint">No game starts recorded yet.</p>
            ) : (
                <div className="space-y-4">
                    {[...byGame.entries()].map(([gameId, list]) => (
                        <div key={gameId} data-testid={`attempts-game-${gameId}`}>
                            <p className="text-sm text-primary mb-1">{nameOf(gameId, list[0]?.gameName ?? null)}</p>
                            <ul className="flex flex-wrap gap-1.5 mb-2" data-testid={`attempts-summary-${gameId}`}
                                aria-label="Attempts left per player">
                                {summarizeAttempts(list, maxAttempts).map(p => (
                                    <li key={p.userId} data-testid="attempts-summary-player"
                                        className="rounded border border-border/60 bg-raised px-2 py-0.5 text-xs">
                                        <span className="text-primary">{p.label}</span>{' '}
                                        <span className="text-muted">{p.used} of {maxAttempts} used · </span>
                                        <span className={p.left === 0 ? 'text-neon-magenta' : 'text-neon-cyan'}>{p.left} left</span>
                                    </li>
                                ))}
                            </ul>
                            <div className="overflow-x-auto">
                                <table className="w-full text-xs">
                                    <thead>
                                        <tr className="text-left text-faint font-display uppercase tracking-wider">
                                            <th className="py-1 pr-2">Player</th>
                                            <th className="py-1 pr-2">Attempt</th>
                                            <th className="py-1 pr-2">Status</th>
                                            <th className="py-1 pr-2">Started</th>
                                            <th className="py-1 pr-2 text-right">Score</th>
                                            <th className="py-1"></th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {list.map(r => (
                                            <tr key={r.id} className="border-t border-border/60 align-top" data-testid={`attempt-row-${r.id}`}>
                                                <td className="py-1.5 pr-2 text-primary break-words">{r.playerLabel}</td>
                                                <td className="py-1.5 pr-2 text-muted whitespace-nowrap">
                                                    {r.status === 'practice'
                                                        ? `practice ${r.attemptNo}${practiceGames ? ` of ${practiceGames}` : ''}`
                                                        : r.status === 'unreported' ? 'not counted' : `${r.attemptNo} of ${maxAttempts}`}
                                                </td>
                                                <td className={`py-1.5 pr-2 ${r.status === 'scored' ? 'text-neon-cyan' : r.status === 'void' ? 'text-faint' : r.status === 'counted' || r.status === 'practice' ? 'text-muted' : 'text-neon-magenta'}`}>
                                                    {ATTEMPT_STATUS_LABEL[r.status] ?? r.status}
                                                    {r.late && r.status !== 'void' && r.status !== 'unreported' && <span className="block text-xs text-faint">reported late</span>}
                                                </td>
                                                <td className="py-1.5 pr-2 text-muted whitespace-nowrap">{formatWhen(new Date(r.startedTs * 1000).toISOString())}</td>
                                                <td className="py-1.5 pr-2 text-right font-display text-primary whitespace-nowrap">{r.score != null ? formatScore(r.score) : '—'}</td>
                                                <td className="py-1.5 text-right">
                                                    <div className="flex flex-wrap justify-end gap-1">
                                                        {r.status === 'over_limit' && (
                                                            <NeonButton variant="ghost" className="text-xs px-2 py-0.5"
                                                                disabled={busy === r.id || !r.reinstatable}
                                                                title={r.reinstatable
                                                                    ? `Count this play as an attempt now (${r.used ?? 0} of ${maxAttempts} used)`
                                                                    : (r.reinstateBlockedReason ?? 'This attempt cannot be reinstated.')}
                                                                onClick={() => void reinstateAttempt(r)}
                                                                aria-label={`Reinstate attempt ${r.attemptNo} for ${r.playerLabel}`}>
                                                                Reinstate
                                                            </NeonButton>
                                                        )}
                                                        {r.voidable && confirming !== r.id && (
                                                            <NeonButton variant="ghost" className="text-xs px-2 py-0.5"
                                                                disabled={busy === r.id}
                                                                onClick={() => {
                                                                    // A scored row asks first; every other row voids at once, as before.
                                                                    if (r.status === 'scored') { setConfirming(r.id); setAlsoDelete(false); }
                                                                    else void voidAttempt(r);
                                                                }}
                                                                aria-label={r.status === 'practice'
                                                                    ? `Void practice game ${r.attemptNo} for ${r.playerLabel}`
                                                                    : r.status === 'unreported'
                                                                    ? `Void the score with no reported start for ${r.playerLabel}`
                                                                    : `Void attempt ${r.attemptNo} for ${r.playerLabel}`}>
                                                                Void
                                                            </NeonButton>
                                                        )}
                                                        {r.status === 'void' && r.restorable && (
                                                            <NeonButton variant="ghost" className="text-xs px-2 py-0.5"
                                                                disabled={busy === r.id}
                                                                title="Take this void back"
                                                                onClick={() => void restoreAttempt(r)}
                                                                aria-label={`Restore voided attempt ${r.attemptNo} for ${r.playerLabel}`}>
                                                                Restore
                                                            </NeonButton>
                                                        )}
                                                    </div>
                                                    {confirming === r.id && (
                                                        <div className="mt-1 text-left space-y-1" data-testid={`attempt-void-confirm-${r.id}`}>
                                                            <p className="text-xs text-muted">Give this scored attempt back?</p>
                                                            <label className="flex items-center gap-1.5 text-xs text-primary">
                                                                <input type="checkbox" checked={alsoDelete}
                                                                    onChange={e => setAlsoDelete(e.target.checked)} />
                                                                Also delete its score
                                                            </label>
                                                            <div className="flex justify-end gap-1">
                                                                <NeonButton variant="ghost" className="text-xs px-2 py-0.5"
                                                                    disabled={busy === r.id}
                                                                    onClick={() => { setConfirming(null); setAlsoDelete(false); }}>
                                                                    Cancel
                                                                </NeonButton>
                                                                <NeonButton variant="ghost" className="text-xs px-2 py-0.5"
                                                                    disabled={busy === r.id}
                                                                    onClick={() => void voidAttempt(r, alsoDelete)}
                                                                    aria-label={`Confirm void of attempt ${r.attemptNo} for ${r.playerLabel}`}>
                                                                    Void
                                                                </NeonButton>
                                                            </div>
                                                        </div>
                                                    )}
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        </div>
                    ))}
                </div>
            )}
        </section>
    );
}

type CatalogueTable = {
    vpsTableId: string;
    name: string | null;
    authors: string[];
    version: string | null;
    tableFormat: string | null;
    features: string[];
    updatedAt: string | null;
};

type RuleCheck = { rule: string; status: 'pass' | 'fail' | 'skipped'; detail?: string };

type Binary = { sha256: string | null; version: string | null; known: string | null; family: string } | null;

/** One row of `GET .../evidence` (`EvidenceRow` in `WitnessEvidenceService.ts`). */
export type EvidenceRow = {
    id: number;
    deviceId: string;
    /** Identity only — never rendered (no raw user ids on any surface). */
    canonicalUserId: string;
    /** v2.167.0 — resolved server-side via `resolveUserLabels`. */
    playerLabel?: string;
    outcome: string;
    gameId: string | null;
    gameName: string | null;
    scoreHistoryId: number | null;
    globalScoreId: string | null;
    integrityMode: string | null;
    verdict: 'pass' | 'flagged' | null;
    reasons: string[];
    checks: RuleCheck[];
    tableName: string;
    rom: string | null;
    score: number;
    playedAt: string;
    /** v2.189.0 (W49) — true = quit before game over, false = reached it, null = unknown. */
    quit?: boolean | null;
    quitBall?: number | null;
    /** W123 - the midnight rule's answer; null = not one of its titles, or a score from before it. */
    midnightResult?: MidnightResult | null;
    /** W123 - the game's start on the device's own clock (epoch seconds; its end is `playedAt`). */
    deviceStartedTs?: number | null;
    /** W72 - true = launcher-signed and verified, false = a record was forwarded but not verified, null = none. */
    signatureOk?: boolean | null;
    signedBy?: string | null;
    signatureReason?: string | null;
    evidence: {
        vpsGame: string | null;
        vpsTable: string | null;
        tableSha256: string | null;
        tableSaveRev?: number | null;
        fingerprint?: string | null;
        ini: Record<string, unknown> | null;
        adjustments: { total?: number; non_factory?: string[] } | null;
        build: { vpx: Binary; vpinmame: Binary; cheat: boolean | null } | null;
        /** v2.168.0 — in force during the game, from inside the table (castcade hook 0.4.0). */
        engine?: { start: EngineSample | null; changes: EngineSample[] } | null;
        /** v2.170.0 (W41, companion ≥ 0.2.13) — how the score moved. Flag only, never a gate. */
        scorePlausibility?: ScorePlausibility | null;
        /** W123 - minutes east of UTC, and what the device knows about Midnight Madness. A cabinet sends them too. */
        utcOffset?: number | null;
        midnight?: MidnightEvidence | null;
        /** W123 - those two are all that came: there is no integrity evidence to show. */
        midnightOnly?: boolean;
    } | null;
    createdAt: string;
};

/** What `EvidenceDetails` shows of a row. */
export type EvidenceFacts = Pick<EvidenceRow, 'id' | 'checks' | 'evidence' | 'midnightResult' | 'deviceStartedTs' | 'playedAt'>;

type EngineSample = {
    t?: number | null;
    difficulty?: number | null;
    slope_min?: number | null;
    slope_max?: number | null;
    physics_set?: number | null;
    nudge?: { tilt?: number | null } | null;
};

type ScorePlausibility = {
    samples: number;
    gcd?: number | null;
    step: number | null;
    off_step: number;
    largest: { points: number; t?: number | null; ball?: number | null } | null;
    flag: string | null;
};

/**
 * "414 changes, largest jump +11,450,000 on ball 2, all in steps of 10" (castcade §15). "all in steps
 * of N" only when the jumps were checked (`step` set) and none was off (no flag); the flag itself is
 * shown on its own line in the warning style.
 */
function describePlausibility(p: ScorePlausibility | null | undefined): string | null {
    if (!p) return null;
    const parts = [`${p.samples.toLocaleString('en-US')} change${p.samples === 1 ? '' : 's'}`];
    parts.push(p.largest
        ? `largest jump +${p.largest.points.toLocaleString('en-US')}${p.largest.ball != null ? ` on ball ${p.largest.ball}` : ''}`
        : 'no upward jump');
    if (p.step != null && !p.flag) parts.push(`all in steps of ${p.step.toLocaleString('en-US')}`);
    return parts.join(', ');
}

/** "difficulty 20% · slope 6.50° · physics set 0 · tilt 400" for one engine sample. */
function describeEngine(s: EngineSample | null | undefined): string | null {
    if (!s) return null;
    const parts: string[] = [];
    if (s.difficulty != null) parts.push(`difficulty ${Math.round(s.difficulty * 100)}%`);
    if (s.slope_min != null && s.slope_max != null && s.difficulty != null) parts.push(`slope ${(s.slope_min + s.difficulty * (s.slope_max - s.slope_min)).toFixed(2)}°`);
    if (s.physics_set != null) parts.push(`physics set ${s.physics_set}`);
    if (s.nudge?.tilt != null) parts.push(`tilt ${s.nudge.tilt}`);
    return parts.length > 0 ? parts.join(' · ') : null;
}

const RULE_LABEL: Record<string, string> = {
    evidence: 'Evidence',
    named_table: 'Named table',
    rom: 'ROM',
    fingerprint: 'Playfield fingerprint',
    stock_physics: 'Stock physics',
    factory_adjustments: 'Factory adjustments',
    known_build: 'Known build',
    // Only in verdicts stored before v2.302.4: `build.cheat` is no longer a rule (W127).
    cheat: 'Startup test skipped (retired rule)',
    tilt_sensitivity: 'Tilt sensitivity',
    accel_gain: 'Accelerometer gain',
    nudge_filter: 'Nudge filter',
    engine: 'In the game',
};

/** Plain-English outcome of the ingest, as a runner reads it. */
const OUTCOME_LABEL: Record<string, string> = {
    ingested: 'on the board',
    duplicate: 'already had it',
    global: 'Global only',
    global_duplicate: 'Global, already had it',
    no_match: 'no game matched',
    invalid: 'invalid',
    suppressed: 'suppressed',
    not_sanctioned: 'held out (Sanctioned)',
    attempt_refused: 'held out (attempts)',
};

/**
 * W123.2 - `not_sanctioned` is also what a tournament's midnight box answers,
 * in either mode. Sanctioned play held a score out only in that mode and only
 * on a flagged verdict; otherwise it was the box.
 */
function outcomeLabel(row: EvidenceRow): string {
    if (row.outcome === 'not_sanctioned' && isMidnightBy(row.midnightResult)
        && !(row.integrityMode === 'sanctioned' && row.verdict === 'flagged')) {
        return 'held out (midnight)';
    }
    return OUTCOME_LABEL[row.outcome] ?? row.outcome;
}

const CHECK_TONE: Record<RuleCheck['status'], string> = {
    pass: 'text-witness',
    fail: 'text-flagged',
    skipped: 'text-faint',
};

function tableLabel(t: CatalogueTable): string {
    if (t.name) return t.name;
    const authors = t.authors.length > 0 ? t.authors.join(', ') : 'unknown authors';
    return `${authors}${t.version ? ` v${t.version}` : ''}${t.tableFormat ? ` ${t.tableFormat}` : ''}`;
}

function formatWhen(iso: string): string {
    const d = parseServerDate(iso);
    if (!d) return iso;
    return d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function VerdictChip({ verdict, midnight = false }: { verdict: EvidenceRow['verdict']; midnight?: boolean }) {
    if (!verdict) return <span className="text-xs text-faint">not evaluated</span>;
    // W123 - the rules say nothing about Midnight Madness, so a midnight game
    // that passed them all must not read as a plain pass.
    if (verdict === 'pass' && midnight) {
        return (
            <span className="inline-flex text-xs px-1.5 py-0.5 rounded font-display tracking-wide bg-raised text-primary"
                data-testid="evidence-verdict-pass-midnight">
                Rules passed, but a midnight game
            </span>
        );
    }
    const pass = verdict === 'pass';
    const Icon = pass ? ShieldCheck : ShieldAlert;
    return (
        <span className={`inline-flex items-center gap-1 text-xs px-1.5 py-0.5 rounded font-display tracking-wide whitespace-nowrap ${
            pass ? 'bg-emerald-500/10 text-witness' : 'bg-amber-500/10 text-flagged'
        }`} data-testid={`evidence-verdict-${verdict}`}>
            <Icon size={12} aria-hidden="true" /> {pass ? 'Pass' : 'Flagged'}
        </span>
    );
}

function Measurement({ label, value }: { label: string; value: string | number | null | undefined }) {
    if (value == null || value === '') return null;
    return (
        <div className="flex gap-2 text-xs">
            <span className="text-faint w-32 shrink-0">{label}</span>
            <span className="text-primary font-mono break-all">{String(value)}</span>
        </div>
    );
}

function describeBinary(b: Binary): string | null {
    if (!b) return null;
    return `${b.version ?? 'version unknown'} (${b.family})`;
}

/**
 * W123 - the midnight rule's answer and everything it was decided from, all of
 * it the device's own. Nothing for another title, unless its device sent
 * something about the mode: the rule does not cover it, so no result is shown.
 */
function MidnightDetails({ row }: { row: EvidenceFacts }) {
    const result = row.midnightResult ?? null;
    const midnight = row.evidence?.midnight ?? null;
    if (!result && !midnight) return null;
    const offset = row.evidence?.utcOffset ?? null;
    const ended = parseServerDate(row.playedAt);
    return (
        <div className="mt-4" data-testid={`evidence-midnight-details-${row.id}`}>
            <p className="text-xs font-display uppercase tracking-wider text-muted mb-1.5">Midnight Madness</p>
            {result && (
                <p className={`text-xs mb-1 ${isMidnightBy(result) ? 'text-neon-purple' : 'text-primary'}`}>{MIDNIGHT_RESULT_TEXT[result]}</p>
            )}
            <div className="space-y-0.5">
                <Measurement label="Machine's counter" value={counterText(midnight)} />
                <Measurement label="Machine's setting" value={settingText(midnight)} />
                <Measurement label="Device time zone" value={offset == null ? 'not reported' : utcOffsetText(offset)} />
                <Measurement label="Device start" value={row.deviceStartedTs == null ? 'not reported' : deviceTimeText(row.deviceStartedTs, offset)} />
                <Measurement label="Device end" value={ended ? deviceTimeText(ended.getTime() / 1000, offset) : null} />
            </div>
        </div>
    );
}

/** Also on the super-admin's Appeals page (B32.3), where the checks are the Arcaid standard's. */
export function EvidenceDetails({ row }: { row: EvidenceFacts }) {
    const ev = row.evidence?.midnightOnly ? null : row.evidence;
    const ini = ev?.ini ?? null;
    const n = (k: string): number | null => (ini && typeof ini[k] === 'number' ? ini[k] as number : null);
    const b = (k: string): boolean | null => (ini && typeof ini[k] === 'boolean' ? ini[k] as boolean : null);
    const gains = [n('accel_gain_x'), n('accel_gain_y')].filter((g): g is number => g != null);
    const stock = b('stock');
    const accel = b('accel');
    return (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 p-3 rounded border border-border/60 bg-raised/40">
            <div>
                <p className="text-xs font-display uppercase tracking-wider text-muted mb-1.5">Rule checks</p>
                {row.checks.length === 0 ? (
                    <p className="text-xs text-faint">No rules were evaluated for this score.</p>
                ) : (
                    <ul className="space-y-0.5">
                        {row.checks.map(c => (
                            <li key={c.rule} className="text-xs flex gap-2">
                                <span className={`w-14 shrink-0 font-display uppercase tracking-wide ${CHECK_TONE[c.status] ?? 'text-faint'}`}>{c.status}</span>
                                <span className="text-primary">{RULE_LABEL[c.rule] ?? c.rule}</span>
                                {c.detail && <span className="text-muted">— {c.detail}</span>}
                            </li>
                        ))}
                    </ul>
                )}
                <MidnightDetails row={row} />
            </div>
            <div>
                <p className="text-xs font-display uppercase tracking-wider text-muted mb-1.5">Measured</p>
                {!ev ? (
                    <p className="text-xs text-faint">No evidence came with this score (a cabinet Witness, or an older Castcade).</p>
                ) : (
                    <div className="space-y-0.5">
                        <Measurement label="VPS table" value={ev.vpsTable} />
                        <Measurement label="VPS game" value={ev.vpsGame} />
                        <Measurement label="Table SHA-256" value={ev.tableSha256 ? `${ev.tableSha256.slice(0, 16)}…` : null} />
                        <Measurement label="Stock physics" value={stock == null ? null : stock ? 'yes' : 'no'} />
                        <Measurement label="Accelerometer" value={accel === false ? 'off' : accel === true ? 'on' : (ini ? 'on (default)' : null)} />
                        <Measurement label="Tilt sensitivity" value={n('tilt_sens')} />
                        <Measurement label="Accel gain X/Y" value={gains.length > 0 ? `${gains.join(' / ')}%` : null} />
                        <Measurement label="Nudge filter" value={b('nudge_filter') == null ? null : b('nudge_filter') ? 'on' : 'off'} />
                        <Measurement label="Non-factory adj." value={ev.adjustments ? (ev.adjustments.non_factory?.length ? ev.adjustments.non_factory.join(', ') : 'none') : null} />
                        <Measurement label="VPX build" value={describeBinary(ev.build?.vpx ?? null)} />
                        <Measurement label="VPinMAME build" value={describeBinary(ev.build?.vpinmame ?? null)} />
                        <Measurement label="Startup test skipped" value={ev.build?.cheat == null ? null : ev.build.cheat ? 'yes' : 'no'} />
                        <Measurement label="In the game" value={describeEngine(ev.engine?.start)} />
                        {ev.engine && ev.engine.changes.length > 0 && (
                            <Measurement
                                label="Changed in-game"
                                value={`${ev.engine.changes.length} change${ev.engine.changes.length === 1 ? '' : 's'}${describeEngine(ev.engine.changes[ev.engine.changes.length - 1]) ? ` → ${describeEngine(ev.engine.changes[ev.engine.changes.length - 1])}` : ''}`}
                            />
                        )}
                        <Measurement label="Score" value={describePlausibility(ev.scorePlausibility)} />
                        {ev.scorePlausibility?.flag && (
                            <p className="flex gap-2 text-xs" data-testid="plausibility-flag">
                                <span className="w-32 shrink-0" aria-hidden="true" />
                                <span className="text-flagged/90">{ev.scorePlausibility.flag}</span>
                            </p>
                        )}
                    </div>
                )}
            </div>
        </div>
    );
}

interface IntegrityPanelProps {
    roomId: string;
    tournament: Tournament;
    onClose: () => void;
    toast: (message: string, type?: 'success' | 'error' | 'info') => void;
}

export default function IntegrityPanel({ roomId, tournament, onClose, toast }: IntegrityPanelProps) {
    const [mode, setMode] = useState<IntegrityMode>(normalizeIntegrityMode(tournament.integrity_mode));
    const [games, setGames] = useState<IntegrityGame[]>([]);
    const [tables, setTables] = useState<Record<string, CatalogueTable[] | null>>({});
    const [evidence, setEvidence] = useState<EvidenceRow[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [savingGame, setSavingGame] = useState<string | null>(null);
    const [romDrafts, setRomDrafts] = useState<Record<string, string>>({});
    const [expanded, setExpanded] = useState<number | null>(null);
    const [maxAttempts, setMaxAttempts] = useState<number | null>(null);
    const [refuseMidnight, setRefuseMidnight] = useState(false);
    const [ask, confirmDialog] = useConfirm();
    /** The "Discard?" question is open: the ROM field losing focus to it must not save the draft. */
    const askingRef = useRef(false);

    const base = `/rooms/${roomId}/tournaments/${tournament.id}`;

    // One load per tournament. `loading` starts true, so nothing is set before
    // the first await; a close mid-flight is ignored via `cancelled`.
    useEffect(() => {
        let cancelled = false;
        (async () => {
            try {
                const [integrity, ev] = await Promise.all([
                    api.get<IntegrityResponse>(`${base}/integrity`),
                    api.get<{ evidence: EvidenceRow[] }>(`${base}/evidence?limit=50`).catch(() => ({ evidence: [] as EvidenceRow[] })),
                ]);
                if (cancelled) return;
                setMode(normalizeIntegrityMode(integrity.mode));
                setGames(integrity.games);
                setMaxAttempts(typeof integrity.maxAttempts === 'number' && integrity.maxAttempts >= 1 ? integrity.maxAttempts : null);
                setRefuseMidnight(integrity.refuseMidnight === true);
                setRomDrafts(Object.fromEntries(integrity.games.map(g => [g.gameId, g.requiredRom ?? ''])));
                setEvidence(ev.evidence ?? []);
                // One table list per catalogue game, shared by games that resolve
                // to the same one. null = fetched and nothing / failed.
                const ids = [...new Set(integrity.games.map(g => g.globalGameId).filter((id): id is string => !!id))];
                const lists = await Promise.all(ids.map(id =>
                    api.get<{ tables: CatalogueTable[] }>(`/global/games/${id}/tables`)
                        .then(r => [id, r.tables ?? []] as const)
                        .catch(() => [id, null] as const)));
                if (cancelled) return;
                setTables(Object.fromEntries(lists));
            } catch (err) {
                if (!cancelled) setError((err as Error)?.message || 'Could not load integrity settings');
            } finally {
                if (!cancelled) setLoading(false);
            }
        })();
        return () => { cancelled = true; };
    }, [base]);

    const patchGame = async (gameId: string, body: Record<string, string | null>, done: string) => {
        setSavingGame(gameId);
        try {
            const res = await api.patch<{ success: boolean; game: IntegrityGame | null }>(`${base}/games/${gameId}/requirements`, body);
            if (res.game) {
                const updated = res.game;
                setGames(prev => prev.map(g => g.gameId === gameId ? { ...g, ...updated } : g));
                setRomDrafts(prev => ({ ...prev, [gameId]: updated.requiredRom ?? '' }));
            }
            toast(done, 'success');
        } catch (err) {
            toast((err as Error)?.message || 'Could not save', 'error');
        } finally {
            setSavingGame(null);
        }
    };

    // A ROM saves when its field loses focus, so an unsaved one is the field still being typed in (Escape),
    // or one whose save failed. A press on the page has already started the save: no question then.
    const requestClose = async () => {
        const unsaved = games.some(g => savingGame !== g.gameId && (romDrafts[g.gameId] ?? '').trim() !== (g.requiredRom ?? ''));
        if (unsaved) {
            askingRef.current = true;
            const discard = await ask({
                title: 'Discard your changes?', message: 'The required ROM you typed is not saved.', confirmLabel: 'Discard changes', tone: 'pink',
            });
            askingRef.current = false;
            if (!discard) return;
        }
        onClose();
    };

    const selectClass = 'w-full px-2 py-1.5 bg-raised border border-border rounded text-primary text-xs focus:outline-none focus:border-neon-cyan transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed';
    const inputClass = 'w-full px-2 py-1.5 bg-raised border border-border rounded text-primary placeholder-faint text-xs font-mono focus:outline-none focus:border-neon-cyan transition-colors disabled:opacity-50';

    return (
        <Dialog
            open
            onOpenChange={next => { if (!next) void requestClose(); }}
            size="lg"
            label="Integrity"
            title={`${tournament.name} — Integrity`}
            description={(
                <>
                    <span className={`font-display uppercase tracking-wider ${mode === 'sanctioned' ? 'text-neon-amber' : 'text-neon-cyan'}`} data-testid="integrity-mode">
                        {INTEGRITY_MODE_LABEL[mode]}
                    </span>
                    {' — '}
                    {mode === 'sanctioned'
                        ? 'typed scores are refused, and a Castcade score that fails a rule is held out of this tournament and lands on the player\'s Global Scoreboard. Change the mode and rules on Edit.'
                        : `${refuseMidnight ? 'every score except a midnight game' : 'every score'} lands on the board; a Castcade score that fits a "Flag on these" line ticked on Edit is flagged there. Change the mode and rules on Edit.`}
                    {refuseMidnight && (
                        <span className="block mt-1" data-testid="integrity-refuse-midnight">
                            Midnight games are kept off this board. Change that on Edit.
                        </span>
                    )}
                </>
            )}
            footer={<Button variant="secondary" onClick={() => void requestClose()}>Close</Button>}
        >
            {error && <p className="text-xs text-neon-coral mb-3" role="alert">{error}</p>}
            {loading ? (
                <p className="text-sm text-muted">Loading…</p>
            ) : (
                <>
                    {/* Section A — required tables */}
                    <section className="mb-6">
                        <h3 className="text-xs font-display uppercase tracking-wider text-muted mb-2">Required tables</h3>
                        <p className="text-xs text-faint mb-3">
                            The one catalogue table each game must be played on in Sanctioned play. In Open play a score from another table still counts, and is flagged while the "Not the named table" rule is ticked.
                            A required ROM is optional and only matters for a game whose tables ship with more than one.
                        </p>
                        {games.length === 0 ? (
                            <p className="text-xs text-faint">This tournament has no games yet.</p>
                        ) : (
                            <div className="space-y-2">
                                {games.map(g => {
                                    const list = g.globalGameId ? tables[g.globalGameId] : undefined;
                                    const linked = !!g.globalGameId;
                                    const known = (list ?? []).some(t => t.vpsTableId === g.requiredVpsTableId);
                                    return (
                                        <div key={g.gameId} className="grid grid-cols-1 md:grid-cols-[minmax(0,1.2fr)_minmax(0,2fr)_minmax(0,0.8fr)] gap-2 items-center p-2 rounded border border-border/60" data-testid={`integrity-game-${g.gameId}`}>
                                            <div className="min-w-0">
                                                <div className="text-sm text-primary break-words">{g.name}</div>
                                                <div className="text-xs text-faint font-display uppercase tracking-wide">{g.status}</div>
                                            </div>
                                            <div>
                                                <select
                                                    aria-label={`Required table for ${g.name}`}
                                                    className={selectClass}
                                                    value={g.requiredVpsTableId ?? ''}
                                                    disabled={!linked || savingGame === g.gameId}
                                                    onChange={e => void patchGame(g.gameId, { required_vps_table_id: e.target.value || null },
                                                        e.target.value ? 'Required table saved' : 'Any table of this game')}
                                                >
                                                    <option value="">{linked ? 'Any table of this game' : 'Not linked to the catalogue'}</option>
                                                    {(list ?? []).map(t => (
                                                        <option key={t.vpsTableId} value={t.vpsTableId}>{tableLabel(t)}</option>
                                                    ))}
                                                    {g.requiredVpsTableId && !known && (
                                                        <option value={g.requiredVpsTableId}>{g.requiredVpsTableId} (not in the catalogue list)</option>
                                                    )}
                                                </select>
                                                {linked && list === null && <p className="text-xs text-faint mt-0.5">Catalogue tables could not be loaded.</p>}
                                                {linked && list && list.length === 0 && <p className="text-xs text-faint mt-0.5">No tables imported for this game yet.</p>}
                                            </div>
                                            <input
                                                type="text"
                                                aria-label={`Required ROM for ${g.name}`}
                                                placeholder="ROM (optional)"
                                                className={inputClass}
                                                value={romDrafts[g.gameId] ?? ''}
                                                disabled={savingGame === g.gameId}
                                                onChange={e => setRomDrafts(prev => ({ ...prev, [g.gameId]: e.target.value }))}
                                                onBlur={e => {
                                                    if (askingRef.current) return;
                                                    const next = e.target.value.trim();
                                                    if (next === (g.requiredRom ?? '')) return;
                                                    void patchGame(g.gameId, { required_rom: next || null }, next ? 'Required ROM saved' : 'Required ROM cleared');
                                                }}
                                            />
                                        </div>
                                    );
                                })}
                            </div>
                        )}
                    </section>

                    {/* Section A2 — Limited attempts (ADR 0029), only when the tournament has a limit */}
                    {maxAttempts != null && (
                        <AttemptsSection base={`/rooms/${roomId}/admin/tournaments/${tournament.id}`} maxAttempts={maxAttempts} games={games} toast={toast} />
                    )}

                    {/* Section B — evidence */}
                    <section>
                        <h3 className="text-xs font-display uppercase tracking-wider text-muted mb-2">Evidence</h3>
                        <p className="text-xs text-faint mb-3">
                            The latest {evidence.length} Castcade-witnessed scores for this tournament, newest first, with what the rules said. Expand a row for the per-rule result and the measurements.
                        </p>
                        {evidence.length === 0 ? (
                            <p className="text-xs text-faint">No witness scores with evidence yet.</p>
                        ) : (
                            <div className="overflow-x-auto">
                                <table className="w-full text-xs">
                                    <thead>
                                        <tr className="text-left text-faint font-display uppercase tracking-wider">
                                            <th className="py-1 pr-2">When</th>
                                            <th className="py-1 pr-2">Player</th>
                                            <th className="py-1 pr-2">Table</th>
                                            <th className="py-1 pr-2 text-right">Score</th>
                                            <th className="py-1 pr-2">Verdict</th>
                                            <th className="py-1 pr-2">Outcome</th>
                                            <th className="py-1"></th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {evidence.map(row => {
                                            const open = expanded === row.id;
                                            return [
                                                <tr key={row.id} className="border-t border-border/60 align-top" data-testid={`evidence-row-${row.id}`}>
                                                    <td className="py-1.5 pr-2 whitespace-nowrap text-muted" title={row.playedAt}>
                                                        {formatWhen(row.playedAt)}
                                                        <span className="block text-xs text-faint">{relativeTimeFrom(row.playedAt)}</span>
                                                    </td>
                                                    {/* v2.167.0 — the resolved name, never the raw id (feedback: no raw user ids). */}
                                                    <td className="py-1.5 pr-2 text-primary break-words">{row.playerLabel || 'Unknown player'}</td>
                                                    <td className="py-1.5 pr-2 text-primary">
                                                        {row.tableName}
                                                        {row.rom && <span className="block text-xs text-faint font-mono">{row.rom}</span>}
                                                    </td>
                                                    <td className="py-1.5 pr-2 text-right font-display text-primary whitespace-nowrap">{formatScore(row.score)}</td>
                                                    <td className="py-1.5 pr-2">
                                                        <VerdictChip verdict={row.verdict} midnight={isMidnightBy(row.midnightResult)} />
                                                        {/* W123: the midnight rule. Never a verdict; "not checked" only on its own titles. */}
                                                        {isMidnightBy(row.midnightResult) && (
                                                            <span className="block mt-1">
                                                                <MidnightChip midnight={midnightLabel(row.midnightResult)} testId={`evidence-midnight-${row.id}`} />
                                                            </span>
                                                        )}
                                                        {row.midnightResult === 'not_checked' && (
                                                            <span
                                                                className="block mt-1 text-xs text-muted"
                                                                data-testid={`evidence-midnight-unchecked-${row.id}`}
                                                                title={MIDNIGHT_RESULT_TEXT.not_checked}
                                                            >
                                                                Midnight: not checked
                                                            </span>
                                                        )}
                                                        {row.quit === true && (
                                                            <span className="block mt-1 text-xs text-muted" data-testid={`evidence-quit-${row.id}`}>
                                                                {row.quitBall != null ? `Quit on ball ${row.quitBall}` : 'Quit'}
                                                            </span>
                                                        )}
                                                        {/* W72: the launcher's own signed record of the game. Additive, never a verdict. */}
                                                        {row.signatureOk === true && (
                                                            <div className="mt-1">
                                                                <ChipDetail
                                                                    className="text-xs text-neon-cyan"
                                                                    testId={`evidence-signed-${row.id}`}
                                                                    heading="Launcher-signed"
                                                                    detail={signedTitleFor(row.signedBy)}
                                                                    label="Launcher record"
                                                                >
                                                                    Launcher-signed
                                                                </ChipDetail>
                                                            </div>
                                                        )}
                                                        {row.signatureOk === false && (
                                                            <span
                                                                className="block mt-1 text-xs text-muted"
                                                                data-testid={`evidence-signature-failed-${row.id}`}
                                                                title={row.signatureReason === SIGNED_RECORD_OTHER_GAME
                                                                    ? 'The launcher signs one record per sitting, for its last game. This score still counts; it is just not badged.'
                                                                    : (row.signatureReason || undefined)}
                                                            >
                                                                {row.signatureReason === SIGNED_RECORD_OTHER_GAME
                                                                    ? SIGNED_OTHER_GAME_TEXT
                                                                    : 'Launcher record sent, signature not verified'}
                                                            </span>
                                                        )}
                                                        {row.reasons.length > 0 && (
                                                            <ul className="mt-1 space-y-0.5 text-xs text-flagged/90">
                                                                {row.reasons.map(r => <li key={r}>{r}</li>)}
                                                            </ul>
                                                        )}
                                                    </td>
                                                    <td className="py-1.5 pr-2 text-muted whitespace-nowrap">{outcomeLabel(row)}</td>
                                                    <td className="py-1.5 text-right">
                                                        <button type="button" onClick={() => setExpanded(open ? null : row.id)}
                                                            aria-label={open ? 'Hide details' : 'Show details'} aria-expanded={open}
                                                            className="p-1 rounded text-muted hover:text-neon-cyan cursor-pointer">
                                                            {open ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                                                        </button>
                                                    </td>
                                                </tr>,
                                                open ? (
                                                    <tr key={`${row.id}-details`}>
                                                        <td colSpan={7} className="pb-3"><EvidenceDetails row={row} /></td>
                                                    </tr>
                                                ) : null,
                                            ];
                                        })}
                                    </tbody>
                                </table>
                            </div>
                        )}
                    </section>
                </>
            )}
            {confirmDialog}
        </Dialog>
    );
}
