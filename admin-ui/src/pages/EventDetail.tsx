import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { ChevronLeft } from 'lucide-react';
import { formatScore, scoreTitle } from '../lib/format';
import { PAGE_WIDTH } from '../lib/pageLayout';
import { nameOrPlayer } from '../lib/nameOrId';
import { eventPagePath } from '../lib/tournamentLinks';
import EventRoundCard from '../components/event/EventRoundCard';
import type { EventRoundBoard } from '../components/event/eventRound';
import ShareButton from '../components/ShareButton';
import Button from '../components/parts/Button';
import { buttonClasses } from '../components/parts/buttonClasses';
import EventLobbyRoster, { type LobbyEntry } from '../components/EventLobbyRoster';
import { useOptionalRoom } from '../contexts/RoomContext';
import { useViewerAuth } from '../contexts/ViewerAuthContext';
import EntryNotice from '../components/EntryNotice';
import { ApiError } from '../lib/api';
import { playerApi } from '../lib/playerApi';
import AtGamesJoinPanel from '../components/AtGamesJoinPanel';
import type { AtGamesJoinedVia } from '../components/scoreboard/cardAtGamesJoinContext';
import RoomNoticeSlot from '../components/RoomNoticeSlot';
import { ordinal } from '../lib/runLineText';
import { eventRankedByText, eventTotalHeader, isRankMethod } from '../lib/rankMethods';

/**
 * `/:slug/events/:id` — the public face of a Live Event (v2.135.0, ADR 0017).
 *
 * This is the page a player lands on from a shared link, a scoreboard card, or
 * a Discord announcement, and it answers the three questions they have, in
 * order: *is it on yet*, *am I in*, and *where do I stand*.
 *
 * It renders BOTH shapes of event (v2.136.0, ADR 0018):
 *
 *   - a **hosted Tournament Event** at `/:slug/events/:id`, inside a room; and
 *   - a **Throwdown** at `/throwdown/:code`, which has no room at all.
 *
 * That is why the room context is read optionally and every room-specific
 * affordance is conditional. Keeping one component was the point of making a
 * Throwdown the same object as an event — a second copy of the boards, the
 * standings and the countdown would drift within a release.
 *
 * B36 — each round is a large score card (`EventRoundCard`), and a hosted
 * event's address is its name (`/:slug/events/last_call_congo`). `:id` may be
 * that slug or the event's id; a link by id (or an odd spelling) is swapped
 * for the slug in place. Everything after the first read uses `event.id`.
 *
 * A21 (owner 2026-12-15) — a round may hold several tables, all sharing its
 * window. `rounds` is one board (and one card) per TABLE; the standings have
 * one column per table, and with a Rankings method each cell is the place and
 * the points it earned.
 */

interface StandingRow {
    rank: number;
    identity_key: string;
    /** Resolved submitter id — used to tell the winner from everyone else. */
    discord_user_id: string;
    iscored_username: string;
    display_name: string | null;
    /** The raw best score per column (per table). */
    roundScores: Array<number | null>;
    /** A21 — the place on each column's table (points methods); null = no score there. */
    columnPlaces?: Array<number | null>;
    /** A21 — the points each column earned (points methods). */
    columnPoints?: Array<number | null>;
    /** A21 — whether each column counted toward the total (best N). */
    counted?: boolean[];
    /** Points (points methods), the average place (average_rank, lower is better), else the raw total. */
    total: number;
    roundsPlayed: number;
    flagged: boolean;
    /** Any counted round score whose table was launched before the round opened. */
    witnessFlagged?: boolean;
}

/** A21 — the four Rankings methods plus the three raw-score ones. */
type EventMethod = 'best' | 'average' | 'sum' | 'max_10' | 'best_game_papa' | 'best_game_linear' | 'average_rank';

/** An average place, e.g. 1.5; whole numbers stay whole. */
function formatPlace(n: number): string {
    return String(Math.round(n * 100) / 100);
}

/**
 * The standings' column headers: the table with its round ("R1 · Dune") when
 * the event has several rounds, the table alone in a one-round event, and
 * "R{n}" for a result frozen before tables were named.
 */
function columnHeaders(standings: NonNullable<EventPayload['standings']>): string[] {
    const cols = standings.columns;
    if (!cols || cols.length !== standings.roundNumbers.length) return standings.roundNumbers.map(n => `R${n}`);
    const severalRounds = new Set(cols.map(c => c.roundNo)).size > 1;
    return cols.map(c => (severalRounds ? `R${c.roundNo} · ${c.gameName}` : c.gameName));
}

interface EventPayload {
    event: {
        id: string;
        /** B36 — the readable address and the card's tag. Absent from a Throwdown. */
        slug?: string;
        tag?: string | null;
        name: string;
        state: 'upcoming' | 'checkin' | 'live' | 'between_rounds' | 'finished' | 'cancelled';
        aggregateMethod: EventMethod;
        minElapsedSec: number | null;
        endGraceSec: number | null;
        startDate: string | null;
        endDate: string | null;
        finishedAt: string | null;
    };
    now: string;
    checkin: {
        opensAt: string | null;
        closesAt: string | null;
        required: boolean;
        count: number;
        viewerCheckedIn: boolean;
    };
    rounds: EventRoundBoard[];
    standings: {
        aggregateMethod: EventMethod;
        checkinRequired: boolean;
        /** One entry PER COLUMN (per table, board order); a round's tables repeat its number. */
        roundNumbers: number[];
        /** A21 — the table behind each column. Absent on a result frozen before A21: headers fall back to "R{n}". */
        columns?: Array<{ roundNo: number; gameId: string; gameName: string }>;
        bestN?: number | null;
        minTables?: number | null;
        pointsTop?: number | null;
        tieBreak?: 'none' | 'best_finish';
        standings: StandingRow[];
        incomplete: StandingRow[];
    } | null;
    /** v2.159.0 — the check-in lobby; empty once round 1 starts. Absent from a Throwdown. */
    lobby?: LobbyEntry[];
    /** v2.232.0 (A33) — present when the event is linked to an AtGames private tournament. */
    atgames?: { joinable: boolean; code: string | null; joinedVia?: AtGamesJoinedVia | null } | null;
    viewer: {
        canCheckIn: boolean;
        reason: 'LOGIN_REQUIRED' | 'ALREADY_CHECKED_IN' | 'CHECKIN_CLOSED' | null;
        /** Throwdowns only: the viewer may post a score right now. */
        canSubmit?: boolean;
    };
}

/** B35 — the public integrity read's attempts half, kept for the event it was read for. */
interface EventAttempts {
    eventId: string;
    limit: number;
    /** `games.id` → player id → attempts used (0 = only pressed Start attempts). */
    used: Record<string, Record<string, number>>;
    labels: Record<string, string>;
}

interface EventDetailProps {
    /**
     * Present = render as a Throwdown, reading `/api/throwdowns/:code` instead
     * of the room-scoped event endpoint. Absent = hosted event in a room.
     */
    throwdownCode?: string;
}

const name = (r: { display_name: string | null; iscored_username: string; discord_user_id: string }) =>
    nameOrPlayer(r.display_name || r.iscored_username, r.discord_user_id);

/** Live countdown to an instant. Ticks once a second; empty once passed. */
function useCountdown(target: string | null): string {
    const [, force] = useState(0);
    useEffect(() => {
        if (!target) return;
        const id = setInterval(() => force(n => n + 1), 1000);
        return () => clearInterval(id);
    }, [target]);
    if (!target) return '';
    // eslint-disable-next-line react-hooks/purity -- deliberate: the 1 s tick above re-renders this hook to read the clock afresh
    const diff = Date.parse(target) - Date.now();
    if (Number.isNaN(diff) || diff <= 0) return '';
    const total = Math.floor(diff / 1000);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h > 0
        ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
        : `${m}:${String(s).padStart(2, '0')}`;
}

const STATE_CHIP: Record<EventPayload['event']['state'], { label: string; className: string }> = {
    live: { label: 'LIVE', className: 'bg-neon-magenta/20 text-neon-magenta border-neon-magenta/40' },
    checkin: { label: 'CHECK-IN OPEN', className: 'bg-neon-cyan/20 text-neon-cyan border-neon-cyan/40' },
    between_rounds: { label: 'BETWEEN ROUNDS', className: 'bg-neon-cyan/20 text-neon-cyan border-neon-cyan/40' },
    upcoming: { label: 'UPCOMING', className: 'bg-neon-amber/20 text-neon-amber border-neon-amber/40' },
    finished: { label: 'FINISHED', className: 'bg-border/40 text-muted border-border' },
    cancelled: { label: 'CANCELLED', className: 'bg-border/40 text-muted border-border' },
};

export default function EventDetail({ throwdownCode }: EventDetailProps = {}) {
    // A Throwdown has no room, so this must not be the throwing `useRoom()`.
    const room = useOptionalRoom();
    const roomSlug = room?.roomSlug;
    const roomId = room?.roomId;
    const { id } = useParams<{ id: string }>();
    // PLAYER client throughout: `api.*` is the admin one, and its 401 handler
    // navigates to /superadmin — nonsense for a player, and the cause of the
    // 2026-08-25 incident. See lib/playerApi.ts.
    const { discordUser, playerToken, loginWithDiscord, loginWithGoogle } = useViewerAuth();
    const isThrowdown = !!throwdownCode;
    const navigate = useNavigate();
    const { search, hash } = useLocation();
    const [scoreDraft, setScoreDraft] = useState('');
    const [submitting, setSubmitting] = useState(false);
    /** C23.4.7: the games the typed name could be, when several share it. */
    const [sameName, setSameName] = useState<Array<{ id: string; label: string; name: string }>>([]);
    const [nextGame, setNextGame] = useState('');
    const [starting, setStarting] = useState(false);
    const [notice, setNotice] = useState('');
    const [data, setData] = useState<EventPayload | null>(null);
    const [loadedFor, setLoadedFor] = useState<string | undefined>(undefined);
    const [attemptsLoaded, setAttemptsLoaded] = useState<EventAttempts | null>(null);
    const [loading, setLoading] = useState(true);
    const [notFound, setNotFound] = useState(false);
    const [checkingIn, setCheckingIn] = useState(false);
    const [error, setError] = useState('');
    const pollRef = useRef<ReturnType<typeof setInterval> | undefined>(undefined);

    const load = useCallback(async () => {
        const path = throwdownCode
            ? `/throwdowns/${encodeURIComponent(throwdownCode)}`
            : (roomId && id ? `/rooms/${roomId}/events/${id}` : null);
        if (!path) return;
        // Readable signed-out — the token is passed when present so the
        // viewer's own check-in state comes back. State is set in the
        // promise callbacks, after the read answers (X8.2).
        await playerApi.get<EventPayload>(path, { token: playerToken })
            .then(payload => {
                setData(payload);
                setLoadedFor(id);
            })
            .catch(() => setNotFound(true))
            .finally(() => setLoading(false));
    }, [roomId, id, throwdownCode, playerToken]);

    // B35 — every player's attempts, for anyone watching. Read beside the
    // boards and on the same poll, never in their way: a failure keeps the
    // last counts. A Throwdown has no room and no attempt limit.
    const eventId = data?.event.id;
    const loadAttempts = useCallback(async () => {
        if (throwdownCode || !roomId || !eventId) return;
        await playerApi.get<{
            maxAttempts?: number | null;
            attempts?: EventAttempts['used'];
            attemptPlayers?: EventAttempts['labels'];
        }>(`/rooms/${roomId}/tournaments/${eventId}/integrity`, { token: playerToken })
            .then(read => setAttemptsLoaded(typeof read.maxAttempts === 'number' && read.maxAttempts >= 1
                ? { eventId, limit: read.maxAttempts, used: read.attempts ?? {}, labels: read.attemptPlayers ?? {} }
                : null))
            .catch(() => { /* Keep what is on screen. */ });
    }, [roomId, eventId, throwdownCode, playerToken]);
    const attempts = attemptsLoaded?.eventId === eventId ? attemptsLoaded : null;

    useEffect(() => { void load(); }, [load]);
    useEffect(() => { void loadAttempts(); }, [loadAttempts]);

    // B36 — the address people copy is the readable one. `loadedFor` is the
    // address this answer was read by, so moving from one event to another
    // never sends the reader back to the first.
    const eventSlug = data?.event.slug;
    useEffect(() => {
        if (throwdownCode || !roomSlug || !eventSlug || loadedFor !== id || eventSlug === id) return;
        navigate(`${eventPagePath(roomSlug, eventSlug)}${search}${hash}`, { replace: true });
    }, [throwdownCode, roomSlug, eventSlug, loadedFor, id, search, hash, navigate]);
    const eventPath = roomSlug ? eventPagePath(roomSlug, eventSlug || id || '') : '';

    // While the event is running, scores are landing — poll so the boards move
    // without the player reloading. Stops once the result is frozen.
    const isRunning = !!data && ['checkin', 'live', 'between_rounds'].includes(data.event.state);
    useEffect(() => {
        clearInterval(pollRef.current);
        if (!isRunning) return;
        pollRef.current = setInterval(() => { void load(); void loadAttempts(); }, 20_000);
        return () => clearInterval(pollRef.current);
    }, [isRunning, load, loadAttempts]);

    // A21: a round may have several tables (one board each), all sharing the
    // window, so this is the round's FIRST table; `liveTables` is all of them.
    const liveRound = data?.rounds.find(r => r.status === 'ACTIVE')
        ?? data?.rounds.find(r => r.status === 'SCHEDULED')
        ?? null;
    const liveTables = liveRound
        ? (data?.rounds ?? []).filter(r => r.roundNo === liveRound.roundNo && r.status === liveRound.status)
        : [];
    const countdownTarget = liveRound
        ? (liveRound.status === 'ACTIVE' ? liveRound.scheduledEndAt : liveRound.scheduledStartAt)
        : null;
    const countdown = useCountdown(countdownTarget);

    const checkIn = async () => {
        if (!roomId || !id) return;
        setCheckingIn(true);
        setError('');
        try {
            await playerApi.post(`/rooms/${roomId}/events/${eventId ?? id}/checkin`, {}, { token: playerToken });
            await load();
        } catch (err) {
            // The server's message is the useful one here ("Check-in closed when
            // round 1 started. Ask an admin to add you.") — surface it verbatim.
            setError((err as Error)?.message || 'Could not check you in.');
        } finally {
            setCheckingIn(false);
        }
    };

    /** Post a score straight into a Throwdown — there is no room submit sheet. */
    const submitScore = async () => {
        const value = Number(scoreDraft.replace(/[^0-9]/g, ''));
        if (!throwdownCode || !Number.isFinite(value) || value <= 0) return;
        setSubmitting(true);
        setError('');
        try {
            await playerApi.post(`/throwdowns/${encodeURIComponent(throwdownCode)}/scores`, { score: value }, { token: playerToken });
            setScoreDraft('');
            await load();
        } catch (err) {
            setError((err as Error)?.message || 'Could not submit that score.');
        } finally {
            setSubmitting(false);
        }
    };

    /**
     * Start the follow-up Throwdown.
     *
     * `rematchOf` makes it FIRST-CLICK-WINS server-side: if someone already
     * started the rematch, the API answers 409 with THEIR code, and the right
     * behaviour is to send this player to that one rather than show an error —
     * two rematches of the same challenge would split the field in half.
     */
    const startFollowUp = async (gameName: string, globalGameId?: string) => {
        if (!data || !gameName.trim()) return;
        setStarting(true);
        setError('');
        setNotice('');
        setSameName([]);
        try {
            const res = await playerApi.post<{ code: string }>('/throwdowns', {
                gameName: gameName.trim(),
                ...(globalGameId ? { globalGameId } : {}),
                durationMinutes: 60,
                rematchOf: data.event.id,
            }, { token: playerToken });
            navigate(`/throwdown/${res.code}`);
        } catch (err) {
            const body = err instanceof ApiError ? err.body as { code?: string; existingCode?: string; choices?: Array<{ id: string; label: string }> } : null;
            if (body?.code === 'REMATCH_EXISTS' && body.existingCode) {
                setNotice('Someone already started the rematch — taking you there.');
                navigate(`/throwdown/${body.existingCode}`);
                return;
            }
            if (body?.code === 'GAME_NAME_SHARED' && Array.isArray(body.choices)) {
                setSameName(body.choices.map(c => ({ ...c, name: gameName.trim() })));
                return;
            }
            setError((err as Error)?.message || 'Could not start that.');
        } finally {
            setStarting(false);
        }
    };

    // Throwdown mode renders with no surrounding layout, so this page's own
    // top edge must clear the status-bar/notch safe area (viewport-fit=cover).
    // Under PublicLayout (/:slug/events/:id) the layout's nav already does.
    const mainStyle = isThrowdown
        ? { paddingTop: 'max(1.5rem, env(safe-area-inset-top))' }
        : undefined;

    const backLink = (
        <Link
            to={roomSlug ? `/${roomSlug}` : '/scoreboard'}
            className="inline-flex items-center gap-1 text-sm text-muted hover:text-neon-cyan transition-colors no-underline"
        >
            <ChevronLeft size={16} />
            {roomSlug ? 'Scoreboard' : 'Arcaid'}
        </Link>
    );

    if (loading) {
        return (
            <main className="max-w-4xl mx-auto px-4 sm:px-6 py-6" style={mainStyle}>
                {backLink}
                <div className="flex justify-center py-12">
                    <div className="w-8 h-8 border-2 border-neon-cyan/30 border-t-neon-cyan rounded-full animate-spin" />
                </div>
            </main>
        );
    }

    if (notFound || !data) {
        return (
            <main className="max-w-4xl mx-auto px-4 sm:px-6 py-6" style={mainStyle}>
                {backLink}
                <p className="text-muted text-center py-12">
                    {isThrowdown
                        ? 'That Throwdown link is not valid — it may have been mistyped.'
                        : 'Event not found.'}
                </p>
            </main>
        );
    }

    const { event, checkin, rounds, standings, viewer } = data;
    const chip = STATE_CHIP[event.state];
    // A21: rounds are counted by number (a round's tables share it); cards are one per table.
    const totalRounds = new Set(rounds.map(r => r.roundNo)).size;
    const cardCount = rounds.length;
    const pointsMethod = !!standings && isRankMethod(standings.aggregateMethod);

    return (
        <main className={`${PAGE_WIDTH.wide} py-6`} style={mainStyle}>
            {/* One table: one big card, centred. Several: two across on a wide screen. */}
            <div className={cardCount > 1 ? undefined : 'mx-auto w-full max-w-[72rem]'}>
            {backLink}

            <header className="mt-3 mb-6">
                {/* v2.194.0 (W30) - Room -> Tournament: the room is the small line
                    above, the event is the heading. A Throwdown has no room. */}
                {!isThrowdown && room && (
                    <Link
                        to={`/${room.roomSlug}`}
                        className="block text-xs text-muted hover:text-neon-cyan transition-colors no-underline mb-1 break-words"
                        data-testid="event-room-line"
                    >
                        {room.roomName} →
                    </Link>
                )}
                <div className="flex items-start gap-3">
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-2">
                    <h1 className="font-display text-2xl sm:text-4xl font-bold text-primary min-w-0 break-words [text-wrap:balance]">
                        {event.name}
                    </h1>
                    <span className={`text-xs px-2 py-0.5 rounded border font-display tracking-wider ${chip.className}`}>
                        {chip.label}
                    </span>
                    </div>
                    <ShareButton
                        title={event.name}
                        text={isThrowdown
                            ? `Beat me on ${event.name} — Arcaid Throwdown`
                            : `${event.name} on Arcaid`}
                        path={isThrowdown ? `/throwdown/${throwdownCode}` : eventPath}
                        className={`${buttonClasses('secondary', 'sm')} shrink-0`}
                        showLabel={false}
                    />
                </div>

                {/* The clock is on the round's card; with several rounds this says
                    which card to look at. */}
                {liveRound && countdown && totalRounds > 1 && (
                    <p className="text-sm text-muted mt-2" data-testid="event-round-line">
                        Round {liveRound.roundNo} of {totalRounds}: <span className="text-primary">{liveTables.map(t => t.gameName).join(', ')}</span>
                        {liveRound.status === 'ACTIVE'
                            ? (liveTables.length > 1 ? ' are live' : ' is live')
                            : (liveTables.length > 1 ? ' are next' : ' is next')}
                    </p>
                )}
                {event.state === 'finished' && (
                    <p className="text-sm text-muted mt-2">
                        Final standings — ranked by {eventRankedByText(event.aggregateMethod, standings?.bestN)}.
                    </p>
                )}
            </header>

            <RoomNoticeSlot />

            {/* v2.179.0 (W39) — invite-only: a player off the roster is told so (and may request). */}
            {!isThrowdown && roomId && (
                <EntryNotice
                    roomId={roomId} tournamentId={event.id} playerToken={playerToken}
                    toast={(message, type) => (type === 'error' ? setError(message) : setNotice(message))}
                />
            )}

            {!isThrowdown && roomId && data.atgames?.joinable && (
                <AtGamesJoinPanel
                    roomId={roomId} eventId={event.id} playerToken={playerToken}
                    code={data.atgames.code} signedIn={!!discordUser}
                    joinedVia={data.atgames.joinedVia ?? null}
                    onLogin={() => loginWithDiscord(roomSlug ?? '', eventPath)}
                />
            )}

            {/* Check-in */}
            {checkin.required && event.state !== 'finished' && event.state !== 'cancelled' && (
                <section className="mb-6 p-4 rounded border border-border bg-surface">
                    <div className="flex items-center gap-3 flex-wrap">
                        <div className="min-w-0">
                            {/* The headline must agree with the action beside
                                it: telling someone to "check in to play" next
                                to "check-in has closed" is the kind of
                                contradiction that makes a page feel broken. */}
                            <p className="text-sm text-primary">
                                {checkin.viewerCheckedIn
                                    ? "You're checked in."
                                    : viewer.reason === 'CHECKIN_CLOSED'
                                        ? 'Check-in for this event is closed.'
                                        : 'Check in to play — only checked-in players count.'}
                            </p>
                            <p className="text-xs text-faint mt-0.5">
                                {checkin.count} checked in
                                {checkin.closesAt && viewer.reason !== 'CHECKIN_CLOSED' && ' · closes when round 1 starts'}
                            </p>
                        </div>
                        <div className="ml-auto">
                            {viewer.canCheckIn && (
                                <button
                                    type="button" onClick={checkIn} disabled={checkingIn}
                                    className="px-4 py-2 rounded border border-neon-cyan bg-neon-cyan/15 text-neon-cyan text-sm hover:bg-neon-cyan/25 transition-colors disabled:opacity-50"
                                >{checkingIn ? 'Checking in…' : 'Check in'}</button>
                            )}
                            {!discordUser && viewer.reason === 'LOGIN_REQUIRED' && (
                                <span className="flex gap-2 flex-wrap">
                                    <button
                                        type="button" onClick={() => loginWithDiscord(roomSlug ?? '', eventPath)}
                                        className="px-4 py-2 rounded border border-neon-cyan bg-neon-cyan/15 text-neon-cyan text-sm hover:bg-neon-cyan/25 transition-colors"
                                    >Log in with Discord</button>
                                    <button
                                        type="button" onClick={() => loginWithGoogle(roomSlug ?? '', eventPath)}
                                        className="px-4 py-2 rounded border border-border bg-raised text-primary text-sm hover:border-neon-cyan transition-colors"
                                    >Log in with Google</button>
                                </span>
                            )}
                            {viewer.reason === 'CHECKIN_CLOSED' && !checkin.viewerCheckedIn && (
                                <span className="text-xs text-neon-amber">Check-in has closed — ask an admin to add you.</span>
                            )}
                        </div>
                    </div>

                    {/* The lobby (v2.159.0). Public by owner ruling. A cabinet
                        owner never has to press the button above: opening the
                        Arcaid Witness tile on a cabinet designated to this
                        event checks them in and lights them up here. */}
                    {(data.lobby?.length ?? 0) > 0 && (
                        <div className="mt-4 pt-3 border-t border-border/40">
                            <div className="flex items-baseline justify-between gap-2 flex-wrap mb-2">
                                <h3 className="font-display text-xs font-bold uppercase tracking-wider text-muted">Lobby</h3>
                                <p className="text-xs text-faint">
                                    Green = cabinet checked in with no table open. Open the Arcaid Witness tile on your cabinet to check in.
                                </p>
                            </div>
                            <EventLobbyRoster entries={data.lobby!} viewerId={discordUser?.discordId ?? null} />
                        </div>
                    )}
                    {error && <p className="text-xs text-neon-coral mt-2">{error}</p>}
                </section>
            )}

            {/* Throwdown scoring. A hosted event uses the room's submission sheet
                (photo rules, platform pickers, iScored sync); a Throwdown has
                none of that machinery, so posting a score is one field. */}
            {isThrowdown && event.state !== 'finished' && (
                <section className="mb-6 p-4 rounded border border-border bg-surface">
                    {data.viewer.canSubmit ? (
                        <div className="flex items-end gap-3 flex-wrap">
                            <div className="flex-1 min-w-[10rem]">
                                <label className="block text-xs font-display uppercase tracking-wider text-muted mb-1.5">
                                    Your score
                                </label>
                                <input
                                    type="text" inputMode="numeric" value={scoreDraft}
                                    onChange={e => setScoreDraft(e.target.value)}
                                    onKeyDown={e => { if (e.key === 'Enter') void submitScore(); }}
                                    placeholder="e.g. 184220450"
                                    className="w-full px-3 py-2 bg-raised border border-border rounded text-primary placeholder-faint text-sm font-mono focus:outline-none focus:border-neon-cyan transition-colors"
                                />
                            </div>
                            <button
                                type="button" onClick={submitScore}
                                disabled={submitting || !scoreDraft.trim()}
                                className="px-4 py-2 rounded border border-neon-cyan bg-neon-cyan/15 text-neon-cyan text-sm hover:bg-neon-cyan/25 transition-colors disabled:opacity-50"
                            >{submitting ? 'Posting…' : 'Post score'}</button>
                        </div>
                    ) : (
                        <div className="flex items-center gap-3 flex-wrap">
                            <p className="text-sm text-primary">Log in to post a score.</p>
                            <span className="ml-auto flex gap-2 flex-wrap">
                                <button
                                    type="button"
                                    onClick={() => loginWithDiscord('__global__', `/throwdown/${throwdownCode}`)}
                                    className="px-4 py-2 rounded border border-neon-cyan bg-neon-cyan/15 text-neon-cyan text-sm hover:bg-neon-cyan/25 transition-colors"
                                >Log in with Discord</button>
                                <button
                                    type="button"
                                    onClick={() => loginWithGoogle('__global__', `/throwdown/${throwdownCode}`)}
                                    className="px-4 py-2 rounded border border-border bg-raised text-primary text-sm hover:border-neon-cyan transition-colors"
                                >Log in with Google</button>
                            </span>
                        </div>
                    )}
                    {error && <p className="text-xs text-neon-coral mt-2">{error}</p>}
                </section>
            )}

            {/* What happens next, once a Throwdown is over. The winner picks a
                NEW game (that is the point of a challenge back); everyone else
                gets a one-click rematch on the same one. */}
            {isThrowdown && event.state === 'finished' && discordUser && (() => {
                const champion = standings?.standings[0];
                const viewerWon = !!champion && champion.discord_user_id === discordUser.discordId;
                const played = standings?.standings.some(r => r.discord_user_id === discordUser.discordId);
                if (!played) return null;
                return (
                    <section className="mb-6 p-4 rounded border border-border bg-surface">
                        {viewerWon ? (
                            <div className="flex items-end gap-3 flex-wrap">
                                <div className="flex-1 min-w-[10rem]">
                                    <p className="text-sm text-primary mb-1.5">You won. Challenge them back —</p>
                                    <input
                                        type="text" value={nextGame}
                                        onChange={e => setNextGame(e.target.value)}
                                        onKeyDown={e => { if (e.key === 'Enter') void startFollowUp(nextGame); }}
                                        placeholder="pick a different game"
                                        className="w-full px-3 py-2 bg-raised border border-border rounded text-primary placeholder-faint text-sm focus:outline-none focus:border-neon-cyan transition-colors"
                                    />
                                </div>
                                <button
                                    type="button" onClick={() => startFollowUp(nextGame)}
                                    disabled={starting || !nextGame.trim()}
                                    className="px-4 py-2 rounded border border-neon-cyan bg-neon-cyan/15 text-neon-cyan text-sm hover:bg-neon-cyan/25 transition-colors disabled:opacity-50"
                                >{starting ? 'Starting…' : 'Challenge back'}</button>
                            </div>
                        ) : (
                            <div className="flex items-center gap-3 flex-wrap">
                                <p className="text-sm text-primary">
                                    {champion ? `${name(champion)} took it.` : 'That one is over.'} Want another go?
                                </p>
                                <button
                                    type="button" onClick={() => startFollowUp(event.name)}
                                    disabled={starting}
                                    className="ml-auto px-4 py-2 rounded border border-neon-cyan bg-neon-cyan/15 text-neon-cyan text-sm hover:bg-neon-cyan/25 transition-colors disabled:opacity-50"
                                >{starting ? 'Starting…' : 'Rematch'}</button>
                            </div>
                        )}
                        {sameName.length > 0 && (
                            <div className="mt-3">
                                <p className="text-sm text-primary mb-2">{sameName.length} games are called {sameName[0]!.name}. Which one?</p>
                                <div className="flex flex-wrap gap-2">
                                    {sameName.map(c => (
                                        <Button key={c.id} variant="secondary" size="sm" disabled={starting} onClick={() => void startFollowUp(c.name, c.id)}>{c.label}</Button>
                                    ))}
                                </div>
                            </div>
                        )}
                        {notice && <p className="text-xs text-neon-cyan mt-2">{notice}</p>}
                        {error && <p className="text-xs text-neon-coral mt-2">{error}</p>}
                    </section>
                );
            })()}

            {/* Standings */}
            {/* With one table the standings ARE the table's board — same players,
                same order, same numbers in two tables. Only show them once a
                second table (A21: in this round or another) makes the result say
                something new. */}
            {standings && standings.standings.length > 0 && standings.roundNumbers.length > 1 && (() => {
                const headers = columnHeaders(standings);
                const method = standings.aggregateMethod;
                const columnCount = standings.roundNumbers.length;
                const totalText = (row: StandingRow) => (method === 'average_rank'
                    ? formatPlace(row.total)
                    : formatScore(Math.round(row.total)));
                return (
                <section className="mb-6" data-testid="event-standings">
                    <h2 className="font-display text-sm font-bold uppercase tracking-wider text-muted mb-2">Standings</h2>
                    <div className="overflow-x-auto rounded border border-border">
                        <table className="w-full text-sm">
                            <thead>
                                <tr className="text-xs uppercase tracking-wider text-muted border-b border-border">
                                    <th className="text-left py-2 px-3 font-display">#</th>
                                    <th className="text-left py-2 px-3 font-display">Player</th>
                                    {headers.map((h, i) => (
                                        <th key={i} className="text-right align-bottom py-2 px-3 font-display min-w-[7rem] break-words">{h}</th>
                                    ))}
                                    <th className="text-right align-bottom py-2 px-3 font-display whitespace-nowrap">
                                        {eventTotalHeader(method)}
                                    </th>
                                </tr>
                            </thead>
                            <tbody>
                                {standings.standings.map(row => (
                                    <tr key={row.identity_key} className="border-b border-border/50 last:border-0">
                                        <td className="py-2 px-3 text-muted font-mono">{row.rank}</td>
                                        <td className="py-2 px-3 text-primary truncate max-w-[10rem]">
                                            {name(row)}
                                            {row.flagged && <span className="ml-1 text-neon-amber" title="One or more scores arrived unusually fast">⚡</span>}
                                            {row.witnessFlagged && <span className="ml-1 text-neon-amber" title="A cabinet witness saw a table launched before its round opened">⚠</span>}
                                        </td>
                                        {row.roundScores.map((s, i) => {
                                            const place = row.columnPlaces?.[i] ?? null;
                                            const points = row.columnPoints?.[i] ?? null;
                                            // A column left out of the best N is shown, but muted.
                                            const dropped = row.counted?.[i] === false && s != null;
                                            const title = dropped ? 'Not counted: only the best tables count toward the total' : undefined;
                                            if (pointsMethod && place != null) {
                                                return (
                                                    <td
                                                        key={i} data-testid="standings-cell" data-counted={dropped ? 'false' : 'true'}
                                                        className={`py-2 px-3 text-right font-mono ${dropped ? 'text-faint' : 'text-muted'}`}
                                                        title={title ?? (s != null ? `Score: ${s.toLocaleString()}` : undefined)}
                                                    >
                                                        <span className={`block whitespace-nowrap ${dropped ? '' : 'text-primary'}`}>
                                                            {ordinal(place)}{method !== 'average_rank' && points != null ? ` · ${points}` : ''}
                                                        </span>
                                                        {s != null && <span className="block text-xs">{formatScore(s)}</span>}
                                                        {dropped && <span className="sr-only"> (not counted)</span>}
                                                    </td>
                                                );
                                            }
                                            return (
                                                <td
                                                    key={i} data-testid="standings-cell" data-counted={dropped ? 'false' : 'true'}
                                                    className={`py-2 px-3 text-right font-mono ${dropped ? 'text-faint' : 'text-muted'}`}
                                                    title={title}
                                                >
                                                    {s == null ? '—' : <span title={title ? undefined : scoreTitle(s)}>{formatScore(s)}</span>}
                                                    {dropped && <span className="sr-only"> (not counted)</span>}
                                                </td>
                                            );
                                        })}
                                        <td className="py-2 px-3 text-right font-mono text-primary" title={method === 'average_rank' ? 'Average place, lower is better' : scoreTitle(Math.round(row.total))}>
                                            {totalText(row)}
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                    {standings.incomplete.length > 0 && (
                        <div className="mt-2 text-xs text-faint">
                            <p className="mb-1">
                                {method === 'average_rank'
                                    ? `Not ranked — Average Rank needs ${standings.minTables && standings.minTables > 0
                                        ? `at least ${standings.minTables} table${standings.minTables === 1 ? '' : 's'}`
                                        : 'a score on every table'}:`
                                    : 'Not ranked — an average needs a score on every table:'}
                            </p>
                            <p className="text-muted">
                                {standings.incomplete.map(r => `${name(r)} (${r.roundsPlayed}/${columnCount})`).join(' · ')}
                            </p>
                        </div>
                    )}
                </section>
                );
            })()}

            {/* The rounds, each a large score card */}
            <section className={cardCount > 1 ? 'grid items-start gap-6 xl:grid-cols-2' : undefined}>
                {rounds.map(round => (
                    <EventRoundCard
                        key={round.gameId}
                        round={round}
                        tag={event.tag}
                        showRoundNo={totalRounds > 1}
                        clock={liveTables.includes(round) && countdown
                            ? (round.status === 'ACTIVE' ? `${countdown} left` : `Starts in ${countdown}`)
                            : null}
                        attempts={attempts
                            ? { limit: attempts.limit, used: attempts.used[round.gameId] ?? {}, labels: attempts.labels }
                            : null}
                        roomSlug={isThrowdown ? null : roomSlug}
                        viewerId={discordUser?.discordId ?? null}
                    />
                ))}
            </section>
            </div>
        </main>
    );
}
