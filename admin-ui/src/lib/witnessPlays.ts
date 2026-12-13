/**
 * Words for Witness plays, shared by "Where your plays went" (W27.2) and
 * "Plays on this device" (W131.3). Kept out of the components so they export
 * components only (fast refresh).
 */

import type { StandingsNote } from './standings';

export type PlayDestination = {
    status: 'counted' | 'already_counted' | 'global' | 'already_global' | 'not_counted' | 'deleted' | 'not_recorded'
        /** W131.4 - moved to another player, both agreeing; `reason` is who has it now. */
        | 'moved'
        /** W140 - played on "Nowhere": private to the viewer, who can post or delete it. */
        | 'nowhere';
    tournamentName: string | null;
    roundNo: number | null;
    roomName: string | null;
    roomSlug: string | null;
    gameName: string | null;
    globalGameId: string | null;
    /** W107 - a Global destination only: the score is saved, but kept off the Global Scoreboard until its player posts it. */
    keptPrivate?: boolean;
    reason: string | null;
};

export type RecentPlay = {
    key: string;
    playedAt: string;
    tableName: string;
    score: number;
    deviceId: string;
    /** v2.191.0 (W53) - true = quit before game over; null/absent = unknown. A badge only. */
    quit?: boolean | null;
    quitBall?: number | null;
    /** W123 - a midnight game, and how it is known; null/absent otherwise. A badge only. */
    midnight?: 'counted' | 'clock' | null;
    /** W72 - the signer when the launcher's own record of the play verified ("lu-scoreserver"); null/absent otherwise. */
    signedBy?: string | null;
    /** W72 - the launcher's signed record covered a different game of this sitting (no badge; it still counted). */
    signedOtherGame?: boolean;
    destinations: PlayDestination[];
    /** W131.4 - the trail row a move request names. */
    playId?: number;
    /** W131.4 - moved, both agreeing: `in` = to this player from `label`, `out` = from this player to `label`. */
    moved?: { direction: 'in' | 'out'; label: string | null; at: string | null } | null;
    /** W140 - only on a private play: its id, and when it goes by itself. */
    privatePlay?: { id: number; keptUntil: string };
    /** B32.3 - only on the viewer's own play: its score fails the Arcaid standard, so Witness only leaves it out. */
    standings?: StandingsNote;
};

/** W140 - where a private play can be posted now, as the server lists it. */
export type PrivatePlayOptions = {
    boards: Array<{
        gameId: string; gameName: string; tournamentName: string | null; roundNo: number | null;
        roomId: string | null; roomName: string | null;
    }>;
    /** Open tournaments running this table that never take a private play. */
    locked: string[];
};

/** W140 - "Weekly round 2 · Mox Game Room". */
export function boardLabel(b: PrivatePlayOptions['boards'][number]): string {
    const t = `${b.tournamentName ?? b.gameName}${b.roundNo != null ? ` round ${b.roundNo}` : ''}`;
    return b.roomName ? `${t} · ${b.roomName}` : t;
}

/** W131.3 - one play on a shared device, with who it went to and what decided it. */
export type DevicePlay = RecentPlay & {
    userId: string;
    label: string | null;
    isYou: boolean;
    attribution: 'only' | 'device' | 'attempt' | 'session' | 'fallback' | null;
    sessionId: number | null;
    receivedAt: string;
    /** W131.4 - a move request holds this play until the other side answers. */
    pending?: { moveId: number; toLabel: string | null; waitingForLabel: string | null; waitingForYou: boolean; byYou: boolean } | null;
};

/** W131.4 - someone on a device, as a move names them. */
export type DevicePerson = { userId: string; label: string | null; isYou: boolean };

/** W131.4 - one move request as `GET /api/me/witness/moves` lists it. */
export type MoveRequest = {
    id: number;
    deviceId: string;
    deviceKind: 'cabinet' | 'pc';
    status: 'pending' | 'accepted' | 'declined' | 'cancelled' | 'expired' | 'failed';
    createdAt: string;
    decidedAt: string | null;
    expiresAt: string;
    reason: string | null;
    fromLabel: string | null;
    toLabel: string | null;
    byYou: boolean;
    answerByYou: boolean;
    toYou: boolean;
    plays: Array<{
        playId: number;
        tableName: string;
        score: number;
        playedAt: string;
        preview: {
            counts: Array<{ gameName: string; tournamentName: string | null; roomName: string | null }>;
            global: boolean;
            reason: string | null;
        } | null;
    }>;
};

/** W131.3 - a run of plays credited to one person by one session. */
export type DeviceSitting = {
    userId: string;
    label: string | null;
    isYou: boolean;
    session: {
        id: number;
        startedAt: string;
        endedAt: string | null;
        via: 'web' | 'cabinet';
        startedByLabel: string | null;
        startedByYou: boolean;
    } | null;
    plays: DevicePlay[];
};

/** `2026-10-26 23:17:13` (SQLite UTC) → the viewer's local date and time. */
export function whenText(playedAt: string): string {
    const ms = Date.parse(playedAt.includes('T') ? playedAt : `${playedAt.replace(' ', 'T')}Z`);
    if (!Number.isFinite(ms)) return playedAt;
    return new Date(ms).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/** W107 - what a privately saved score means, for its own player. */
const KEPT_PRIVATE_TEXT = 'Only you can see this score. To post it, go to Global Scoreboard in your Account Settings.';

/** The "why" lines under a play: one per destination that carries a reason. `mine` = the viewer played it. */
export function reasonLines(play: RecentPlay, mine = true): string[] {
    const out: string[] = [];
    // W131.4 - who it was moved to or from, and that both agreed.
    if (play.moved) out.push(movedText(play.moved));
    for (const d of play.destinations) {
        if (d.keptPrivate && mine) out.push(KEPT_PRIVATE_TEXT);
        if (!d.reason || d.status === 'moved') continue;
        if (d.status === 'global' || d.status === 'already_global') out.push(`Didn't count in a tournament: ${d.reason}`);
        // A tournament's own rules, which are not the Arcaid standard's (B32.3): say whose they are.
        else if (d.status === 'not_counted' && d.tournamentName) out.push(`Didn't count in ${d.tournamentName}: ${d.reason}`);
        else out.push(d.reason.charAt(0).toUpperCase() + d.reason.slice(1));
    }
    return [...new Set(out)];
}

/** W131.4 - "Moved here from Alice (both agreed, Nov 27)" / "Moved to Bob (both agreed, ...)". */
export function movedText(moved: NonNullable<RecentPlay['moved']>): string {
    const who = moved.label || 'another player';
    const when = moved.at ? `, ${whenText(moved.at).split(',')[0]}` : '';
    return moved.direction === 'in'
        ? `Moved here from ${who} (both agreed${when})`
        : `Moved to ${who} (both agreed${when})`;
}

function plays(n: number): string {
    return n === 1 ? '1 play' : `${n} plays`;
}

/**
 * W131.4 - a request in a player's words, from the viewer's side: "Bob says
 * 4 plays credited to you were Bob's." / "You said 2 plays credited to you
 * were Bob's." (never a pronoun for anyone).
 */
export function moveHeadline(m: MoveRequest): string {
    const n = plays(m.plays.length);
    const from = m.fromLabel || 'another player';
    const to = m.toLabel || 'another player';
    const was = m.plays.length === 1 ? 'was' : 'were';
    if (m.byYou) {
        return m.toYou
            ? `You said ${n} credited to ${from} ${was} yours.`
            : `You said ${n} credited to you ${was} ${to}'s.`;
    }
    return m.toYou
        ? `${from} says ${n} credited to ${from} ${was} yours.`
        : `${to} says ${n} credited to you ${was} ${to}'s.`;
}

/** W131.4 - where a moved play would count for the one receiving it. */
export function previewText(p: NonNullable<MoveRequest['plays'][number]['preview']>, toYou: boolean, toLabel: string | null): string {
    const whose = toYou ? 'your' : `${toLabel || 'their'}${toLabel ? "'s" : ''}`;
    if (p.counts.length) {
        return 'Would count on ' + p.counts.map(c => [c.tournamentName, c.roomName].filter(Boolean).join(', ') || c.gameName).join('; ');
    }
    if (p.global) return `Would go to ${whose} Global Scoreboard${p.reason ? ` (${p.reason})` : ''}`;
    return p.reason ? `Would count nowhere: ${p.reason}` : 'Would count nowhere';
}

/** W131.3 - why a sitting's plays went to this person, in a player's words. */
export function sittingCause(s: DeviceSitting, what: string): string {
    if (s.session) {
        const who = s.session.startedByYou ? 'you' : (s.session.startedByLabel || 'someone');
        const where = s.session.via === 'cabinet' ? `on the ${what}` : 'on arcaid.app';
        return `Playing as chosen by ${who} ${where}, ${whenText(s.session.startedAt)}`;
    }
    const kinds = new Set(s.plays.map(p => p.attribution));
    if (kinds.has('device')) return `The ${what} said who was playing`;
    if (kinds.has('attempt')) return 'Followed the attempt it was started as';
    if (kinds.has('only')) return `Only one person was on the ${what}`;
    if (kinds.has('session') || kinds.has('fallback')) return 'Nobody had chosen, so the default player';
    return 'Reported before players could share a device';
}
