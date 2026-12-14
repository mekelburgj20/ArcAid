import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { CheckCircle2, Globe, AlertTriangle, XCircle, Trash2, RefreshCw, ArrowRightLeft, EyeOff } from 'lucide-react';
import { formatScore, scoreTitle } from '../lib/format';
import { QUIT_PLAY_TITLE, SIGNED_OTHER_GAME_TEXT, signedTitleFor } from '../lib/integrityBadge';
import { midnightLabel } from '../lib/midnight';
import ChipDetail from './ChipDetail';
import { MidnightChip } from './IntegrityChip';
import WitnessPrivatePlay from './WitnessPrivatePlay';
import StandingsAppealStatus from './StandingsAppealStatus';
import { reasonLines, whenText, type PlayDestination, type RecentPlay } from '../lib/witnessPlays';

/**
 * W27.2 (ADR 0033 §5) — "Where your plays went", under the player's paired
 * Witness devices on Account Settings.
 *
 * One row per play the player's devices reported: the table, the score, when,
 * and every place it went (counted in a tournament, the Global Scoreboard) or
 * why it did not count. The server reads the evidence trail (W29: every
 * outcome leaves a row; W27.1: a miss names the step), so a play that landed
 * nowhere is listed too — this is the answer to "I played and my score isn't
 * there".
 */

export type { PlayDestination, RecentPlay } from '../lib/witnessPlays';

const SHOWN = 8;

/** A play's pressable chip (Quit, Launcher-signed): the `before:` box widens what a finger can hit, never the chip. */
const PLAY_CHIP = "relative text-xs px-1.5 py-0.5 rounded before:absolute before:-inset-1 before:content-['']";

function boardText(d: PlayDestination): string {
    const t = d.tournamentName ?? d.gameName ?? 'a tournament';
    const round = d.roundNo != null ? ` round ${d.roundNo}` : '';
    return d.roomName ? `${t}${round} · ${d.roomName}` : `${t}${round}`;
}

/** `whose` (W131.3): a play on a shared device may be someone else's, so its Global chip and its delete name them. */
export function Destination({ d, whose }: { d: PlayDestination; whose?: string }) {
    const boardLink = d.roomSlug && d.gameName ? `/${d.roomSlug}/games/${encodeURIComponent(d.gameName)}` : null;
    const globalLink = d.globalGameId ? `/games/${encodeURIComponent(d.globalGameId)}` : null;
    const chip = 'inline-flex items-center gap-1 text-xs px-1.5 py-0.5 rounded';

    switch (d.status) {
        case 'counted':
        case 'already_counted': {
            const label = (
                <>
                    <CheckCircle2 size={12} aria-hidden="true" />
                    {d.status === 'counted' ? 'Counted' : 'Already counted'} · {boardText(d)}
                </>
            );
            return boardLink
                ? <Link to={boardLink} className={`${chip} bg-neon-green/10 text-neon-green hover:underline`}>{label}</Link>
                : <span className={`${chip} bg-neon-green/10 text-neon-green`}>{label}</span>;
        }
        case 'global':
        case 'already_global': {
            // W107 - saved, but not on the Global Scoreboard: the link goes to where it can be posted.
            if (d.keptPrivate) {
                const saved = <><EyeOff size={12} aria-hidden="true" /> Saved privately</>;
                return whose
                    ? <span className={`${chip} bg-raised text-muted`}>{saved}</span>
                    : <a href="/account/settings#global-sharing" className={`${chip} bg-raised text-muted hover:underline`}>{saved}</a>;
            }
            const label = (
                <>
                    <Globe size={12} aria-hidden="true" />
                    {d.status === 'global' ? 'Global Scoreboard' : `Already on ${whose ? `${whose}'s` : 'your'} Global Scoreboard`}
                </>
            );
            return globalLink
                ? <Link to={globalLink} className={`${chip} bg-neon-cyan/10 text-neon-cyan hover:underline`}>{label}</Link>
                : <span className={`${chip} bg-neon-cyan/10 text-neon-cyan`}>{label}</span>;
        }
        case 'not_counted':
            return (
                <span className={`${chip} bg-neon-amber/10 text-neon-amber`}>
                    <AlertTriangle size={12} aria-hidden="true" /> Not counted · {boardText(d)}
                </span>
            );
        case 'moved':
            return (
                <span className={`${chip} bg-raised text-muted`}>
                    <ArrowRightLeft size={12} aria-hidden="true" /> Moved to another player
                </span>
            );
        case 'nowhere':
            return (
                <span className={`${chip} bg-raised text-muted`}>
                    <EyeOff size={12} aria-hidden="true" /> Witnessed · sent nowhere
                </span>
            );
        case 'deleted':
            return (
                <span className={`${chip} bg-raised text-muted`}>
                    <Trash2 size={12} aria-hidden="true" /> {whose ? `${whose} deleted this score` : 'You deleted this score'}
                </span>
            );
        default:
            return (
                <span className={`${chip} bg-neon-coral/10 text-neon-coral`}>
                    <XCircle size={12} aria-hidden="true" /> Not recorded
                </span>
            );
    }
}

export default function WitnessRecentPlays({ playerToken }: { playerToken: string | null }) {
    const [plays, setPlays] = useState<RecentPlay[] | null>(null);
    const [failed, setFailed] = useState(false);
    const [all, setAll] = useState(false);
    const [loading, setLoading] = useState(false);
    /** W140 - what the last post could not do, until the next action. */
    const [note, setNote] = useState<string | null>(null);

    /** The list, or null when it could not be read. Sets no state itself. */
    const fetchPlays = useCallback(async (): Promise<RecentPlay[] | null> => {
        if (!playerToken) return null;
        try {
            const res = await fetch('/api/me/witness/plays?limit=30', { headers: { Authorization: `Bearer ${playerToken}` } });
            if (!res.ok) return null;
            const body = await res.json();
            return Array.isArray(body) ? body : [];
        } catch {
            return null;
        }
    }, [playerToken]);

    const apply = useCallback((list: RecentPlay[] | null) => {
        if (list) { setPlays(list); setFailed(false); } else { setFailed(true); }
    }, []);

    useEffect(() => {
        let live = true;
        void fetchPlays().then(list => { if (live) apply(list); });
        return () => { live = false; };
    }, [fetchPlays, apply]);

    const load = async () => {
        setLoading(true);
        apply(await fetchPlays());
        setLoading(false);
    };

    const shown = plays ? (all ? plays : plays.slice(0, SHOWN)) : [];

    return (
        <div className="mt-6" data-testid="witness-recent-plays">
            <div className="flex items-center justify-between mb-1">
                <h4 className="text-sm font-medium">Where your plays went</h4>
                <button
                    type="button"
                    onClick={() => void load()}
                    disabled={loading}
                    className="inline-flex items-center gap-1 text-xs text-muted hover:text-primary disabled:opacity-50"
                    aria-label="Refresh where your plays went"
                >
                    <RefreshCw size={12} aria-hidden="true" className={loading ? 'animate-spin' : ''} /> Refresh
                </button>
            </div>
            <p className="text-xs text-faint mb-2">
                Every game your devices reported, newest first: where it counted, or why it didn't.
                Games played on Nowhere are here too, and only you can see them.
            </p>
            {note && <p className="mb-2 text-xs text-neon-amber" role="status">{note}</p>}
            {failed && <p className="text-xs text-neon-coral">Couldn't load your plays. Try Refresh.</p>}
            {plays && plays.length === 0 && !failed && (
                <p className="text-xs text-muted">No plays reported yet. Finish a game on a paired device and it shows up here.</p>
            )}
            {shown.length > 0 && (
                <ul className="divide-y divide-border border border-border rounded">
                    {shown.map(play => {
                        const why = reasonLines(play);
                        const quitText = play.quitBall != null ? `Quit on ball ${play.quitBall}` : 'Quit';
                        return (
                            <li key={play.key} className="px-3 py-2">
                                <div className="flex flex-wrap items-baseline gap-x-2">
                                    <span className="text-sm font-medium">{play.tableName}</span>
                                    <span className="text-sm tabular-nums" title={scoreTitle(play.score)}>{formatScore(play.score)}</span>
                                    {play.quit === true && (
                                        <ChipDetail
                                            className={`${PLAY_CHIP} bg-raised text-muted`}
                                            testId="play-quit"
                                            heading={quitText}
                                            detail={QUIT_PLAY_TITLE}
                                            label="How it ended"
                                        >
                                            {quitText}
                                        </ChipDetail>
                                    )}
                                    <MidnightChip midnight={midnightLabel(play.midnight)} testId="play-midnight" />
                                    {play.signedBy && (
                                        <ChipDetail
                                            className={`${PLAY_CHIP} bg-neon-cyan/10 text-neon-cyan`}
                                            testId="play-signed"
                                            heading="Launcher-signed"
                                            detail={signedTitleFor(play.signedBy)}
                                            label="Launcher record"
                                        >
                                            Launcher-signed
                                        </ChipDetail>
                                    )}
                                    {!play.signedBy && play.signedOtherGame && (
                                        <span className="text-xs text-muted" data-testid="play-signed-other-game">
                                            {SIGNED_OTHER_GAME_TEXT}
                                        </span>
                                    )}
                                    <span className="text-xs text-faint ml-auto">{whenText(play.playedAt)}</span>
                                </div>
                                <div className="mt-1 flex flex-wrap gap-1.5">
                                    {play.destinations.map((d, i) => <Destination key={i} d={d} />)}
                                </div>
                                {why.map(line => (
                                    <p key={line} className="mt-1 text-xs text-muted">{line}</p>
                                ))}
                                {play.standings && (
                                    <div className="mt-2" data-testid="play-standings">
                                        <p className="text-xs text-primary">
                                            Arcaid Points: {play.standings.appeal?.status === 'upheld'
                                                ? 'counts in All scores and in Witness only'
                                                : 'counts in All scores. Not verified, so no points in Witness only:'}
                                        </p>
                                        {play.standings.appeal?.status !== 'upheld' && (
                                            <ul className="mt-1 list-disc space-y-1 pl-4 text-xs leading-relaxed text-muted">
                                                {play.standings.reasons.map(r => <li key={r}>{r}</li>)}
                                            </ul>
                                        )}
                                        <StandingsAppealStatus
                                            note={play.standings}
                                            game={play.tableName}
                                            playerToken={playerToken}
                                            onChanged={standings => setPlays(list => list && list.map(p => (p.key === play.key ? { ...p, standings } : p)))}
                                        />
                                    </div>
                                )}
                                {play.privatePlay && (
                                    <WitnessPrivatePlay
                                        play={{ ...play, privatePlay: play.privatePlay }}
                                        playerToken={playerToken}
                                        onChanged={next => { setNote(next); void load(); }}
                                    />
                                )}
                            </li>
                        );
                    })}
                </ul>
            )}
            {plays && plays.length > SHOWN && (
                <button
                    type="button"
                    onClick={() => setAll(v => !v)}
                    className="mt-2 text-xs text-muted hover:text-primary underline"
                >
                    {all ? 'Show fewer' : `Show all ${plays.length}`}
                </button>
            )}
        </div>
    );
}
