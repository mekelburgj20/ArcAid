import { getDatabase } from '../database/database.js';
import { onlyRowOfItsNameSql } from '../utils/catalogueNameSql.js';
import { normalizePracticeGames } from '../utils/practiceGames.js';
import {
    normalizeIntegrityMode, normalizeSanctionedRules, parseEngineEvidence, parseScorePlausibility,
    type GameRequirements, type IntegrityMode, type SanctionedRules, type Verdict, type WitnessEvidence,
} from '../utils/sanctionedRules.js';
import {
    isMidnightGame, normalizeMidnightResult, parseMidnightEvidence, parseUtcOffset,
    type MidnightGameResult, type MidnightResult,
} from '../utils/midnightRule.js';
import type { StandingsNote } from './StandingsAppealService.js';

/**
 * Integrity mode — storage and the runner's view (v2.165.0, ADR 0027).
 *
 * `witness_evidence` keeps, for EVERY witness score the ingest saw (both modes,
 * every outcome), what the companion measured and what the rules said. It is
 * the runner's review trail: per score, pass/flag per rule; per tournament,
 * what Sanctioned play held out and why. A row outlives the score it describes
 * (no FKs) — a deleted score's evidence is still the record of what happened.
 *
 * Nothing here is consulted by a leaderboard query. Boards fetch the verdict
 * map separately and render a badge from it; a verdict never filters or
 * re-ranks (ADR 0017/0020/0021).
 */

export type IngestOutcome =
    | 'ingested' | 'duplicate' | 'global' | 'global_duplicate' | 'no_match'
    | 'invalid' | 'suppressed' | 'not_sanctioned'
    /** v2.167.0 (ADR 0029) — refused by Limited attempts; `reasons` holds the machine reason. */
    | 'attempt_refused';

export type EvidenceRecordInput = {
    deviceId: string;
    canonicalUserId: string;
    outcome: IngestOutcome;
    /** The matched game, when there was one (also for a refused `not_sanctioned`). */
    gameId?: string | null;
    tournamentId?: string | null;
    gameRoomId?: string | null;
    scoreHistoryId?: number | null;
    globalScoreId?: string | null;
    /** The tournament's mode at the time; null when no tournament matched. */
    integrityMode?: IntegrityMode | null;
    /** null = not evaluated (no tournament matched). */
    verdict?: Verdict | null;
    /** v2.167.0 — stored instead of the verdict's reasons when given (an attempt refusal has no verdict). */
    reasons?: string[];
    tableName: string;
    rom?: string | null;
    score: number;
    /** SQLite UTC datetime of the play's end. */
    playedAt: string;
    evidence: WitnessEvidence | null;
    /** W123 — the game's start on the DEVICE'S own clock, as it sent it (its end is `playedAt`). */
    deviceStartedTs?: number | null;
    /** W123 — the midnight rule's answer; null = not one of its titles. */
    midnightResult?: MidnightResult | null;
    /** v2.180.0 (W48) — the launcher's per-ball points for the game, raw (cabinet 1.0.6+); null when not sent. */
    ballPoints?: number[] | null;
    /** v2.189.0 (W49) — quit before game over; null = the companion could not tell. */
    quit?: { quit: boolean; quitBall: number | null } | null;
    /**
     * W72 (v2.205.0) — the forwarded launcher record's outcome: `ok` 1 =
     * signature verified and the record is this game (`signedBy` = the key's
     * source); 0 = forwarded but not badged (`reason`), with `signedBy` still
     * set when the signature was genuine but covers another game of the
     * sitting (`signed_record_other_game`); null = none forwarded.
     */
    signature?: { ok: 0 | 1; signedBy: string | null; reason: string | null } | null;
    /** W131.2 (ADR 0045) - how the play's player was decided on its device, and the session that did. */
    attribution?: { kind: string; sessionId: number | null } | null;
    /** W131.4 - this row was written by the receiver's landing of an accepted move. */
    movedFromMoveId?: number | null;
};

export type EvidenceRow = {
    id: number;
    deviceId: string;
    canonicalUserId: string;
    /**
     * v2.167.0 — the player's name for the runner's table, resolved through
     * `resolveUserLabels` (display name → username → earliest alias), batched
     * per page. Never the raw id; "Unknown player" when nothing resolves.
     * Set by `listForTournament` only.
     */
    playerLabel?: string;
    outcome: IngestOutcome;
    gameId: string | null;
    gameName: string | null;
    tournamentId: string | null;
    gameRoomId: string | null;
    scoreHistoryId: number | null;
    globalScoreId: string | null;
    integrityMode: IntegrityMode | null;
    verdict: 'pass' | 'flagged' | null;
    reasons: string[];
    checks: Verdict['checks'];
    tableName: string;
    rom: string | null;
    score: number;
    playedAt: string;
    evidence: WitnessEvidence | null;
    /** W123 — the midnight rule's answer; null = not one of its titles, or a score from before it. */
    midnightResult: MidnightResult | null;
    /** W123 — the game's start on the device's own clock (epoch seconds), as it sent it. */
    deviceStartedTs: number | null;
    /** v2.180.0 (W48) — the launcher's per-ball points, raw; null when the device sent none. */
    ballPoints: number[] | null;
    /** v2.189.0 (W49) — true = quit before game over, false = reached it, null = unknown. */
    quit: boolean | null;
    /** The ball in play when the player quit, when the machine reported it. */
    quitBall: number | null;
    /** W72 — true = launcher-signed and verified, false = a record was forwarded but not verified, null = none. */
    signatureOk: boolean | null;
    /**
     * W72 — the key source whose signature verified (`lu-scoreserver`): always
     * when `signatureOk`, and also on a `signed_record_other_game` row (genuine
     * signature, a different game of the sitting).
     */
    signedBy: string | null;
    /** W72 — why a forwarded record earned no badge (`signed_record_other_game`, or why it did not verify). */
    signatureReason: string | null;
    createdAt: string;
};

/** W27.2 — one place a play went (or did not), as the player's "Where your plays went" list shows it. */
export type PlayDestination = {
    status: 'counted' | 'already_counted' | 'global' | 'already_global' | 'not_counted' | 'deleted' | 'not_recorded'
        /** W131.4 - the play was moved to another player (both agreed); `reason` names them. */
        | 'moved'
        /** W140 - played on "Nowhere", held for its player alone. Never from the trail: `WitnessPrivatePlayService`. */
        | 'nowhere';
    tournamentName: string | null;
    roundNo: number | null;
    roomName: string | null;
    roomSlug: string | null;
    gameName: string | null;
    /** For a Global destination: the catalogue game, for the link to its Global page. */
    globalGameId: string | null;
    /**
     * W107 — only on a Global destination, and only when true: the player keeps
     * this score off the Global Scoreboard. Read from the score row itself, so
     * it goes once they post the score (Account Settings).
     */
    keptPrivate?: true;
    /** Why it did not count / was not recorded; on a Global row, why no tournament took it. */
    reason: string | null;
};

export type RecentPlay = {
    key: string;
    playedAt: string;
    tableName: string;
    score: number;
    deviceId: string;
    /** v2.191.0 (W53) - true = the player quit before game over; null = unknown. A badge only. */
    quit: boolean | null;
    /** The ball in play when they quit, when the machine reported it. */
    quitBall: number | null;
    /** W123 - a midnight game, and how it is known (the machine counted the mode, or the clock). A badge only. */
    midnight: MidnightGameResult | null;
    /** W72 — the key source when the launcher's signed record verified for this play (`lu-scoreserver`); null otherwise. A badge only. */
    signedBy: string | null;
    /** W72 — the launcher's signed record covered a DIFFERENT game of this sitting (no badge; the play still counted). */
    signedOtherGame: boolean;
    destinations: PlayDestination[];
    /**
     * W131.4 - the newest trail row of the play: what a move request names
     * (the server finds the play's other rows from it).
     */
    playId: number;
    /** W131.4 - the play was moved, both agreeing: `in` = to this player from `label`, `out` = from this player to `label`. */
    moved: { direction: 'in' | 'out'; label: string | null; at: string | null } | null;
    /** W140 - only on a private play: what posting or deleting it names, and when it goes by itself (SQLite UTC). */
    privatePlay?: { id: number; keptUntil: string };
    /**
     * B32.3 - the score is on the Global Scoreboard and fails the Arcaid
     * standard, so Witness only leaves it out (unless an appeal was upheld).
     * Set by `recentPlaysForUser` alone: nobody but the player may read it, and
     * the other lists of plays are read by others too.
     */
    standings?: StandingsNote;
};

/** W131.3 - one play on a shared device: a RecentPlay plus who it went to and what decided it. */
export type DevicePlay = RecentPlay & {
    /** Who the play is credited to; resolved at read (`resolveUserLabels`). */
    userId: string;
    label: string | null;
    isYou: boolean;
    /** `witness_evidence.attribution`; null on a play reported before W131.2. */
    attribution: 'only' | 'device' | 'attempt' | 'session' | 'fallback' | null;
    sessionId: number | null;
    /** When the server received it (server clock). */
    receivedAt: string;
    /**
     * W131.4 - a move request holds this play: it stays where it is until the
     * other side agrees. `toLabel` is who it would go to, `waitingForLabel`
     * who has to answer, `byYou` = the viewer asked.
     */
    pending: { moveId: number; toLabel: string | null; waitingForLabel: string | null; waitingForYou: boolean; byYou: boolean } | null;
};

/** W131.3 - the session that decided a sitting's plays, as "Plays on this device" names it. */
export type DeviceSittingSession = {
    id: number;
    startedAt: string;
    endedAt: string | null;
    via: 'web' | 'cabinet';
    startedByLabel: string | null;
    startedByYou: boolean;
};

/**
 * W131.3 - a run of plays one after another credited to the same person by the
 * same session, with no gap over `SITTING_GAP_SEC` between two of them.
 */
export type DeviceSitting = {
    userId: string;
    label: string | null;
    isYou: boolean;
    session: DeviceSittingSession | null;
    plays: DevicePlay[];
};

/** Plays further apart than this are two sittings (30 min, server clock). */
export const SITTING_GAP_SEC = 30 * 60;

type PlayFoldRow = {
    device_id: string; outcome: string; reasons: string | null;
    table_name: string; score: number; played_at: string;
    game_name: string | null; round_no: number | null; tournament_name: string | null;
    room_name: string | null; room_slug: string | null;
    global_score_id: string | null; global_game_id: string | null; global_private: number | null;
    quit: number | null; quit_ball: number | null; midnight_result: string | null;
    signature_ok: number | null; signed_by: string | null; signature_reason: string | null;
    id: number; moved_to_move_id: number | null; moved_from_move_id: number | null;
};

const PLAY_FOLD_COLUMNS = `e.id, e.device_id, e.outcome, e.reasons, e.table_name, e.score, e.played_at,
                    g.name AS game_name, g.round_no, t.name AS tournament_name,
                    gr.name AS room_name, gr.slug AS room_slug,
                    e.global_score_id, gs.global_game_id, gs.exclude_from_global AS global_private, e.quit, e.quit_ball, e.midnight_result,
                    e.signature_ok, e.signed_by, e.signature_reason,
                    e.moved_to_move_id, e.moved_from_move_id`;

const PLAY_FOLD_JOINS = `LEFT JOIN games g ON g.id = e.game_id
               LEFT JOIN tournaments t ON t.id = e.tournament_id
               LEFT JOIN game_rooms gr ON gr.id = e.game_room_id
               LEFT JOIN global_scores gs ON gs.id = e.global_score_id`;

/** SQLite `datetime('now')` text → epoch seconds. */
function sqliteSeconds(text: string): number {
    const ms = Date.parse(text.includes('T') ? text : `${text.replace(' ', 'T')}Z`);
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

/** One play's per-board rows share these four. */
const playKeyOf = (r: Pick<PlayFoldRow, 'device_id' | 'played_at' | 'score' | 'table_name'>): string =>
    `${r.device_id}|${r.played_at}|${r.score}|${r.table_name}`;

/**
 * Fold trail rows (newest first) into plays: one play's per-board rows share
 * (device, played_at, score, table). At most `cap` plays; `onNew` builds the
 * play from its first (newest) row so a caller can add its own fields.
 */
async function foldPlays<R extends PlayFoldRow, P extends RecentPlay>(
    rows: R[], cap: number, onNew: (base: RecentPlay, row: R) => P,
): Promise<P[]> {
    const { ATTEMPT_REFUSAL_TEXT } = await import('./AttemptService.js');
    const plays = new Map<string, P>();
    const movedIds = new Map<RecentPlay, number>();
    for (const r of rows) {
        const key = playKeyOf(r);
        let play = plays.get(key);
        if (!play) {
            if (plays.size >= cap) continue;
            play = onNew({ key, playedAt: r.played_at, tableName: r.table_name, score: r.score, deviceId: r.device_id, quit: null, quitBall: null, midnight: null, signedBy: null, signedOtherGame: false, destinations: [], playId: r.id, moved: null }, r);
            plays.set(key, play);
        }
        // W131.4 - a play moved away is no longer this player's: one "moved" line
        // instead of where it had landed for them (`attachMoves` names who has it).
        if (r.moved_to_move_id != null) {
            if (!play.moved) {
                play.moved = { direction: 'out', label: null, at: null };
                movedIds.set(play, r.moved_to_move_id);
                play.destinations = [{ status: 'moved', tournamentName: null, roundNo: null, roomName: null, roomSlug: null, gameName: null, globalGameId: null, reason: null }];
            }
            continue;
        }
        if (r.moved_from_move_id != null && !play.moved) {
            play.moved = { direction: 'in', label: null, at: null };
            movedIds.set(play, r.moved_from_move_id);
        }
        // W72 — the record was verified once per report; any row saying so marks the play.
        if (r.signature_ok === 1 && r.signed_by) play.signedBy = r.signed_by;
        else if (r.signature_ok === 0 && r.signed_by && r.signature_reason === 'signed_record_other_game') play.signedOtherGame = true;
        // One play, one fact: any of its rows saying it quit marks the play.
        if (r.quit === 1) { play.quit = true; if (typeof r.quit_ball === 'number') play.quitBall = r.quit_ball; }
        else if (r.quit === 0 && play.quit == null) play.quit = false;
        // W123 - the same, and what the machine counted outranks the clock.
        const midnight = normalizeMidnightResult(r.midnight_result);
        if (isMidnightGame(midnight) && play.midnight !== 'counted') play.midnight = midnight;
        const reasons = parseJson<string[]>(r.reasons, []);
        const board = {
            tournamentName: r.tournament_name, roundNo: r.round_no, roomName: r.room_name,
            roomSlug: r.room_slug, gameName: r.game_name, globalGameId: null as string | null,
        };
        const none = { tournamentName: null, roundNo: null, roomName: null, roomSlug: null, gameName: null, globalGameId: null };
        const global = (status: 'global' | 'already_global', reason: string | null): PlayDestination =>
            ({ status, ...none, globalGameId: r.global_game_id, reason, ...(r.global_private === 1 ? { keptPrivate: true as const } : {}) });
        switch (r.outcome) {
            case 'ingested':
                play.destinations.push({ status: 'counted', ...board, reason: null });
                break;
            case 'duplicate':
                play.destinations.push({ status: 'already_counted', ...board, reason: null });
                break;
            case 'global':
            case 'global_duplicate':
                // The first reason is W27.1's "why it did not count in a tournament".
                play.destinations.push(global(r.outcome === 'global' ? 'global' : 'already_global', reasons[0] ?? null));
                break;
            case 'not_sanctioned':
            case 'attempt_refused': {
                const why = r.outcome === 'attempt_refused'
                    ? reasons.map(x => ATTEMPT_REFUSAL_TEXT[x as keyof typeof ATTEMPT_REFUSAL_TEXT] ?? x).join('; ')
                    : reasons.join('; ');
                play.destinations.push({ status: 'not_counted', ...board, reason: why || null });
                if (r.global_score_id) play.destinations.push(global('global', null));
                break;
            }
            case 'suppressed':
                play.destinations.push({ status: 'deleted', ...board, reason: null });
                break;
            default: // no_match, invalid
                play.destinations.push({ status: 'not_recorded', ...board, reason: reasons[0] ?? null });
        }
    }
    await attachMoves(movedIds);
    return [...plays.values()];
}

/**
 * W131.4 - name the other side of each moved play and when it was agreed,
 * resolved at read (`resolveUserLabels`; never a raw id).
 */
async function attachMoves(movedIds: Map<RecentPlay, number>): Promise<void> {
    if (movedIds.size === 0) return;
    const db = await getDatabase();
    const ids = [...new Set(movedIds.values())];
    const moves = await db.all<Array<{ id: number; from_user_id: string; to_user_id: string; decided_at: string | null }>>(
        `SELECT id, from_user_id, to_user_id, decided_at FROM witness_play_moves WHERE id IN (${ids.map(() => '?').join(',')})`,
        ...ids,
    );
    const byId = new Map(moves.map(m => [m.id, m]));
    const { resolveUserLabels } = await import('./PlayerProfileResolver.js');
    const labels = await resolveUserLabels(moves.flatMap(m => [m.from_user_id, m.to_user_id]));
    for (const [play, id] of movedIds) {
        const m = byId.get(id);
        if (!m || !play.moved) continue;
        const other = play.moved.direction === 'out' ? m.to_user_id : m.from_user_id;
        play.moved.label = labels[other] ?? null;
        play.moved.at = m.decided_at;
        if (play.moved.direction === 'out' && play.destinations[0]?.status === 'moved') {
            play.destinations[0].reason = play.moved.label;
        }
    }
}

export type TournamentIntegrity = {
    tournamentId: string;
    mode: IntegrityMode;
    rules: SanctionedRules;
    /** W123.2 (ADR 0050) — midnight games are kept off this tournament's board, in either mode. */
    refuseMidnight: boolean;
    games: Array<{
        gameId: string; name: string; status: string;
        /**
         * v2.166.0 — the catalogue game this room game is (for the required-table
         * picker, which lists `global_game_tables` by catalogue id): the pinned
         * `games.global_game_id` when there is one, else the approved catalogue
         * row with exactly this name when only one has it (the join the room
         * leaderboard uses), else null — "not linked to the catalogue".
         */
        globalGameId: string | null;
    } & GameRequirements>;
    /** v2.167.0 (ADR 0029) — attempts per player per table; null = unlimited. */
    maxAttempts: number | null;
    /** v2.167.0 — `{ [gameId]: { [canonicalUserId]: used } }`, void rows excluded. Empty when unlimited. */
    attempts: Record<string, Record<string, number>>;
    /** v2.178.0 (W38) — players press Start attempts per table before plays count. False when unlimited. */
    requireAttemptStart: boolean;
    /** W126 — practice games per player per table while paused: null = players cannot pause (and always null when unlimited), 0 = unlimited. */
    practiceGames: number | null;
};

export type DbRow = {
    id: number; device_id: string; canonical_user_id: string; outcome: string;
    game_id: string | null; game_name: string | null; tournament_id: string | null; game_room_id: string | null;
    score_history_id: number | null; global_score_id: string | null;
    integrity_mode: string | null; verdict: string | null; reasons: string | null; checks: string | null;
    table_name: string; rom: string | null; score: number; played_at: string;
    vps_game: string | null; vps_table: string | null; table_sha256: string | null; table_save_rev: number | null;
    fingerprint: string | null; ini: string | null; adjustments: string | null; build: string | null;
    /** v2.168.0 (migration 187) */
    engine: string | null;
    /** v2.170.0 (migration 189, W41) — flag only, never read by a rule. */
    score_plausibility: string | null;
    /** W123 (migration 233) — minutes east of UTC; JSON of the known parts; the device's own start; the rule's answer. */
    utc_offset?: number | null;
    midnight?: string | null;
    device_started_ts?: number | null;
    midnight_result?: string | null;
    /** v2.180.0 (migration 195, W48) — JSON array of the launcher's per-ball points. */
    ball_points: string | null;
    /** v2.189.0 (migration 196, W49) — NULL unknown, 0 reached game over, 1 quit. */
    quit: number | null;
    quit_ball: number | null;
    /** W72 (migration 202) — NULL no record forwarded, 1 verified + this game, 0 not badged (see signature_reason). */
    signature_ok?: number | null;
    signed_by?: string | null;
    signature_reason?: string | null;
    created_at: string;
};

function parseJson<T>(s: string | null, fallback: T): T {
    if (!s) return fallback;
    try { return JSON.parse(s) as T; } catch { return fallback; }
}

export function rowToEvidence(r: DbRow): EvidenceRow {
    const hasEvidence = r.vps_game || r.vps_table || r.table_sha256 || r.fingerprint || r.ini || r.adjustments || r.build || r.engine;
    // score_plausibility is deliberately not in hasEvidence: it never makes a score "evidenced" (W41).
    // Neither do W123's midnight facts, but they come back even when they are alone (`midnightOnly`).
    const utcOffset = parseUtcOffset(r.utc_offset);
    const midnight = parseMidnightEvidence(parseJson<unknown>(r.midnight ?? null, null));
    return {
        id: r.id,
        deviceId: r.device_id,
        canonicalUserId: r.canonical_user_id,
        outcome: r.outcome as IngestOutcome,
        gameId: r.game_id,
        gameName: r.game_name,
        tournamentId: r.tournament_id,
        gameRoomId: r.game_room_id,
        scoreHistoryId: r.score_history_id,
        globalScoreId: r.global_score_id,
        integrityMode: r.integrity_mode ? normalizeIntegrityMode(r.integrity_mode) : null,
        verdict: r.verdict === 'pass' || r.verdict === 'flagged' ? r.verdict : null,
        reasons: parseJson<string[]>(r.reasons, []),
        checks: parseJson<Verdict['checks']>(r.checks, []),
        tableName: r.table_name,
        rom: r.rom,
        score: r.score,
        playedAt: r.played_at,
        evidence: hasEvidence || utcOffset != null || midnight ? {
            vpsGame: r.vps_game, vpsTable: r.vps_table, tableSha256: r.table_sha256, tableSaveRev: r.table_save_rev,
            fingerprint: r.fingerprint,
            ini: parseJson(r.ini, null), adjustments: parseJson(r.adjustments, null), build: parseJson(r.build, null),
            // Re-parsed, not just JSON.parse'd: rows stored from companion 0.2.12 carry difficulty
            // on VPX's 0–100 scale and the parser normalizes it (W40 / castcade F10).
            engine: parseEngineEvidence(parseJson(r.engine, null)),
            scorePlausibility: parseScorePlausibility(parseJson(r.score_plausibility, null)),
            utcOffset, midnight, midnightOnly: !hasEvidence,
        } : null,
        midnightResult: normalizeMidnightResult(r.midnight_result),
        deviceStartedTs: r.device_started_ts ?? null,
        // Not part of hasEvidence: per-ball points never make a score "evidenced" (a cabinet sends them).
        ballPoints: parseJson<number[] | null>(r.ball_points, null),
        quit: r.quit === 1 ? true : r.quit === 0 ? false : null,
        quitBall: r.quit === 1 && typeof r.quit_ball === 'number' ? r.quit_ball : null,
        // Not part of hasEvidence either: a signed record is the launcher's word, not Castcade's measurements.
        signatureOk: r.signature_ok === 1 ? true : r.signature_ok === 0 ? false : null,
        signedBy: r.signature_ok != null ? (r.signed_by ?? null) : null,
        signatureReason: r.signature_ok === 0 ? (r.signature_reason ?? null) : null,
        createdAt: r.created_at,
    };
}

export class WitnessEvidenceService {
    /** One row per witness score the ingest saw. Never throws into the ingest: a logging failure must not cost the score. */
    static async record(input: EvidenceRecordInput): Promise<number | null> {
        const db = await getDatabase();
        const e = input.evidence;
        const res = await db.run(
            `INSERT INTO witness_evidence (
                device_id, canonical_user_id, outcome, game_id, tournament_id, game_room_id,
                score_history_id, global_score_id, integrity_mode, verdict, reasons, checks,
                table_name, rom, score, played_at,
                vps_game, vps_table, table_sha256, table_save_rev, fingerprint, ini, adjustments, build, engine,
                score_plausibility, ball_points, quit, quit_ball,
                utc_offset, midnight, device_started_ts, midnight_result,
                signature_ok, signed_by, signature_reason,
                attribution, play_session_id, moved_from_move_id
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            input.deviceId, input.canonicalUserId, input.outcome,
            input.gameId ?? null, input.tournamentId ?? null, input.gameRoomId ?? null,
            input.scoreHistoryId ?? null, input.globalScoreId ?? null,
            input.integrityMode ?? null,
            input.verdict?.verdict ?? null,
            JSON.stringify(input.reasons ?? input.verdict?.reasons ?? []),
            JSON.stringify(input.verdict?.checks ?? []),
            input.tableName, input.rom ?? null, input.score, input.playedAt,
            e?.vpsGame ?? null, e?.vpsTable ?? null, e?.tableSha256 ?? null, e?.tableSaveRev ?? null,
            e?.fingerprint ?? null,
            e?.ini ? JSON.stringify(e.ini) : null,
            e?.adjustments ? JSON.stringify(e.adjustments) : null,
            e?.build ? JSON.stringify(e.build) : null,
            e?.engine ? JSON.stringify(e.engine) : null,
            e?.scorePlausibility ? JSON.stringify(e.scorePlausibility) : null,
            input.ballPoints && input.ballPoints.length > 0 ? JSON.stringify(input.ballPoints) : null,
            input.quit ? (input.quit.quit ? 1 : 0) : null,
            input.quit?.quit ? input.quit.quitBall : null,
            e?.utcOffset ?? null,
            e?.midnight ? JSON.stringify(e.midnight) : null,
            typeof input.deviceStartedTs === 'number' && Number.isFinite(input.deviceStartedTs) ? Math.floor(input.deviceStartedTs) : null,
            input.midnightResult ?? null,
            input.signature ? input.signature.ok : null,
            input.signature?.signedBy ?? null,
            input.signature?.ok === 0 && input.signature.reason ? input.signature.reason.slice(0, 500) : null,
            input.attribution?.kind ?? null, input.attribution?.sessionId ?? null,
            input.movedFromMoveId ?? null,
        );
        return typeof res.lastID === 'number' ? res.lastID : null;
    }

    /**
     * W27.2 (ADR 0033 §5) — "Where your plays went": the player's own recent
     * witness plays, newest first, one entry per PLAY with where it landed or
     * why it did not. A play that counts in several tournaments leaves one
     * trail row per board, so rows are grouped on (device, end time, score,
     * table). Read from the trail alone (W29 made it complete), never from the
     * boards, so a play that landed nowhere is listed too.
     */
    static async recentPlaysForUser(canonicalUserId: string, limit = 30): Promise<RecentPlay[]> {
        const db = await getDatabase();
        const cap = Math.min(100, Math.max(1, limit));
        const rows = await db.all<PlayFoldRow[]>(
            `SELECT ${PLAY_FOLD_COLUMNS}
               FROM witness_evidence e
               ${PLAY_FOLD_JOINS}
              WHERE e.canonical_user_id = ?
              ORDER BY e.id DESC
              LIMIT ?`,
            canonicalUserId, cap * 4,
        );
        const plays = await foldPlays(rows, cap, base => base);

        // B32.3 - which of them earn no Witness only points, and why.
        const scoresOf = new Map<string, string[]>(plays.map(p => [p.key, []]));
        for (const r of rows) {
            if (r.global_score_id && r.moved_to_move_id == null) scoresOf.get(playKeyOf(r))?.push(r.global_score_id);
        }
        const { StandingsAppealService } = await import('./StandingsAppealService.js');
        const notes = await StandingsAppealService.notesForPlays(canonicalUserId, scoresOf);
        for (const play of plays) {
            const note = notes.get(play.key);
            if (note) play.standings = note;
        }
        return plays;
    }

    /**
     * W131.3 (ADR 0045, docs/shared-device-plan.md §7) - "Plays on this device":
     * every play on one device since the viewer joined it, whoever it went to
     * (ruling 6: everyone on a device sees all its plays), grouped into
     * sittings, each play with who it was credited to and what decided it.
     * Null when the viewer is not on the device. Read from the trail alone,
     * like `recentPlaysForUser`.
     */
    static async playsOnDevice(viewerId: string, deviceId: string, limit = 60): Promise<DeviceSitting[] | null> {
        const db = await getDatabase();
        const member = await db.get<{ added_at: string }>(
            `SELECT added_at FROM witness_device_players
              WHERE device_id = ? AND canonical_user_id = ? AND removed_at IS NULL`,
            deviceId, viewerId,
        );
        if (!member) return null;
        const cap = Math.min(150, Math.max(1, limit));
        const rows = await db.all<Array<PlayFoldRow & {
            canonical_user_id: string; attribution: string | null; play_session_id: number | null; created_at: string;
        }>>(
            `SELECT ${PLAY_FOLD_COLUMNS},
                    e.canonical_user_id, e.attribution, e.play_session_id, e.created_at
               FROM witness_evidence e
               ${PLAY_FOLD_JOINS}
              WHERE e.device_id = ? AND e.created_at >= ?
                AND e.moved_to_move_id IS NULL
              ORDER BY e.id DESC
              LIMIT ?`,
            deviceId, member.added_at, cap * 4,
        );
        const KINDS = new Set(['only', 'device', 'attempt', 'session', 'fallback']);
        const plays = await foldPlays(rows, cap, (base, r): DevicePlay => ({
            ...base,
            userId: r.canonical_user_id,
            label: null,
            isYou: r.canonical_user_id === viewerId,
            attribution: r.attribution && KINDS.has(r.attribution) ? r.attribution as DevicePlay['attribution'] : null,
            sessionId: r.play_session_id ?? null,
            receivedAt: r.created_at,
            pending: null,
        }));

        // W131.4 - the plays a pending move request holds.
        const pendingRows = await db.all<Array<{
            id: number; from_user_id: string; to_user_id: string; initiated_by: string;
            device_id: string; played_at: string; score: number; table_name: string;
        }>>(
            `SELECT DISTINCT m.id, m.from_user_id, m.to_user_id, m.initiated_by,
                    e.device_id, e.played_at, e.score, e.table_name
               FROM witness_play_moves m
               JOIN witness_play_move_items i ON i.move_id = m.id
               JOIN witness_evidence e ON e.id = i.evidence_id
              WHERE m.device_id = ? AND m.status = 'pending'`,
            deviceId,
        );
        const pendingByKey = new Map(pendingRows.map(p => [`${p.device_id}|${p.played_at}|${p.score}|${p.table_name}`, p]));

        const sessionIds = [...new Set(plays.map(p => p.sessionId).filter((id): id is number => id != null))];
        const sessions = new Map<number, { started_at: string; ended_at: string | null; started_by: string | null; started_via: string }>();
        if (sessionIds.length) {
            const found = await db.all<Array<{ id: number; started_at: string; ended_at: string | null; started_by: string | null; started_via: string }>>(
                `SELECT id, started_at, ended_at, started_by, started_via FROM witness_play_sessions
                  WHERE device_id = ? AND id IN (${sessionIds.map(() => '?').join(',')})`,
                deviceId, ...sessionIds,
            );
            for (const s of found) sessions.set(s.id, s);
        }
        const { resolveUserLabels } = await import('./PlayerProfileResolver.js');
        const labels = await resolveUserLabels([
            ...plays.map(p => p.userId),
            ...pendingRows.flatMap(p => [p.from_user_id, p.to_user_id]),
            ...[...sessions.values()].map(s => s.started_by).filter((id): id is string => !!id),
        ]);

        const sittings: DeviceSitting[] = [];
        let last: DevicePlay | null = null;
        for (const play of plays) {
            play.label = labels[play.userId] ?? null;
            const p = pendingByKey.get(play.key);
            if (p && p.from_user_id === play.userId) {
                const answerer = p.initiated_by === p.from_user_id ? p.to_user_id : p.from_user_id;
                play.pending = {
                    moveId: p.id, toLabel: labels[p.to_user_id] ?? null,
                    waitingForLabel: labels[answerer] ?? null, waitingForYou: answerer === viewerId,
                    byYou: p.initiated_by === viewerId,
                };
            }
            const current = sittings[sittings.length - 1];
            const sameSitting = current && last
                && last.userId === play.userId
                && last.sessionId === play.sessionId
                && sqliteSeconds(last.receivedAt) - sqliteSeconds(play.receivedAt) <= SITTING_GAP_SEC;
            if (current && sameSitting) {
                current.plays.push(play);
            } else {
                const s = play.sessionId != null ? sessions.get(play.sessionId) : undefined;
                sittings.push({
                    userId: play.userId, label: play.label, isYou: play.isYou,
                    session: s && play.sessionId != null ? {
                        id: play.sessionId, startedAt: s.started_at, endedAt: s.ended_at,
                        via: s.started_via === 'cabinet' ? 'cabinet' : 'web',
                        startedByLabel: s.started_by ? labels[s.started_by] ?? null : null,
                        startedByYou: s.started_by === viewerId,
                    } : null,
                    plays: [play],
                });
            }
            last = play;
        }
        return sittings;
    }

    /** The runner's trail for one tournament, newest first. */
    static async listForTournament(tournamentId: string, opts: { gameId?: string | null; limit?: number } = {}): Promise<EvidenceRow[]> {
        const db = await getDatabase();
        const limit = Math.min(500, Math.max(1, opts.limit ?? 200));
        const rows = await db.all<DbRow[]>(
            `SELECT e.*, g.name AS game_name
               FROM witness_evidence e
               LEFT JOIN games g ON g.id = e.game_id
              WHERE e.tournament_id = ?
                ${opts.gameId ? 'AND e.game_id = ?' : ''}
              ORDER BY e.created_at DESC, e.id DESC
              LIMIT ?`,
            ...(opts.gameId ? [tournamentId, opts.gameId, limit] : [tournamentId, limit]),
        );
        const { resolveUserLabels } = await import('./PlayerProfileResolver.js');
        const labels = await resolveUserLabels(rows.map(r => r.canonical_user_id));
        return rows.map(r => ({
            ...rowToEvidence(r),
            playerLabel: labels[r.canonical_user_id] ?? 'Unknown player',
        }));
    }

    /**
     * Board badges: `score_history.id` → verdict, for the scores of one
     * tournament that have one. Public-safe (verdict + reasons only). A score
     * with no row — typed by hand, or from a cabinet — is simply absent.
     */
    static async verdictMap(tournamentId: string): Promise<Record<string, { verdict: 'pass' | 'flagged'; reasons: string[] }>> {
        const db = await getDatabase();
        const rows = await db.all<Array<{ score_history_id: number; verdict: string; reasons: string | null }>>(
            `SELECT score_history_id, verdict, reasons
               FROM witness_evidence
              WHERE tournament_id = ? AND score_history_id IS NOT NULL AND verdict IS NOT NULL
              ORDER BY id ASC`,
            tournamentId,
        );
        const out: Record<string, { verdict: 'pass' | 'flagged'; reasons: string[] }> = {};
        for (const r of rows) {
            if (r.verdict !== 'pass' && r.verdict !== 'flagged') continue;
            out[String(r.score_history_id)] = { verdict: r.verdict, reasons: parseJson<string[]>(r.reasons, []) };
        }
        return out;
    }

    /**
     * Quit badges (v2.189.0, W49): `score_history.id` -> `{ ball }` for the scores of one
     * tournament whose game the player QUIT before game over. A SEPARATE map from the
     * verdicts on purpose: a verdict is withheld for a cabinet or a desktop that sent no
     * evidence, while the quit fact is still known. A badge only - no rank reads it.
     */
    static async quitMap(tournamentId: string): Promise<Record<string, { ball: number | null }>> {
        const db = await getDatabase();
        const rows = await db.all<Array<{ score_history_id: number; quit_ball: number | null }>>(
            `SELECT score_history_id, quit_ball
               FROM witness_evidence
              WHERE tournament_id = ? AND score_history_id IS NOT NULL AND quit = 1
              ORDER BY id ASC`,
            tournamentId,
        );
        const out: Record<string, { ball: number | null }> = {};
        for (const r of rows) out[String(r.score_history_id)] = { ball: r.quit_ball ?? null };
        return out;
    }

    /**
     * Midnight Madness badges (W123): `score_history.id` -> how it is known, for
     * the scores of one tournament that were midnight games. Its own map for the
     * quit map's reason: a cabinet never gets a verdict. It is not the `flagged`
     * verdict: no rank reads it, `witness_flag_mode` included. What the machine
     * counted outranks the clock when a score has more than one row.
     */
    static async midnightMap(tournamentId: string): Promise<Record<string, { by: MidnightGameResult }>> {
        const db = await getDatabase();
        const rows = await db.all<Array<{ score_history_id: number; midnight_result: string }>>(
            `SELECT score_history_id, midnight_result
               FROM witness_evidence
              WHERE tournament_id = ? AND score_history_id IS NOT NULL AND midnight_result IS NOT NULL
              ORDER BY id ASC`,
            tournamentId,
        );
        const out: Record<string, { by: MidnightGameResult }> = {};
        for (const r of rows) {
            const by = normalizeMidnightResult(r.midnight_result);
            const id = String(r.score_history_id);
            if (isMidnightGame(by) && out[id]?.by !== 'counted') out[id] = { by };
        }
        return out;
    }

    /**
     * Launcher-signed badges (W72, v2.205.0): `score_history.id` -> `{ by }` for the
     * scores of one tournament whose forwarded launcher record verified against a
     * registered key and agreed with the score. A SEPARATE map from the verdicts for
     * the quit map's reason: a cabinet never gets a verdict, and a cabinet is
     * exactly what forwards a signed record. Additive - it never overrides a
     * verdict, and no rank reads it.
     */
    static async signedMap(tournamentId: string): Promise<Record<string, { by: string }>> {
        const db = await getDatabase();
        const rows = await db.all<Array<{ score_history_id: number; signed_by: string }>>(
            `SELECT score_history_id, signed_by
               FROM witness_evidence
              WHERE tournament_id = ? AND score_history_id IS NOT NULL
                AND signature_ok = 1 AND signed_by IS NOT NULL
              ORDER BY id ASC`,
            tournamentId,
        );
        const out: Record<string, { by: string }> = {};
        for (const r of rows) out[String(r.score_history_id)] = { by: r.signed_by };
        return out;
    }

    /**
     * The player's own most recent evidence (any tournament, any outcome) —
     * what the "bless the one I just played" button reads so a runner can
     * require the table they are looking at without typing an id.
     */
    static async latestForUser(canonicalUserId: string, opts: { vpsGame?: string | null } = {}): Promise<EvidenceRow | null> {
        const db = await getDatabase();
        const row = await db.get<DbRow>(
            `SELECT e.*, g.name AS game_name
               FROM witness_evidence e
               LEFT JOIN games g ON g.id = e.game_id
              WHERE e.canonical_user_id = ?
                ${opts.vpsGame ? 'AND e.vps_game = ?' : ''}
              ORDER BY e.created_at DESC, e.id DESC
              LIMIT 1`,
            ...(opts.vpsGame ? [canonicalUserId, opts.vpsGame] : [canonicalUserId]),
        );
        return row ? rowToEvidence(row) : null;
    }

    /** A tournament's mode, its (normalised) rules and each game's requirements. */
    static async getIntegrity(tournamentId: string): Promise<TournamentIntegrity | null> {
        const db = await getDatabase();
        const t = await db.get<{
            id: string; integrity_mode: string | null; sanctioned_rules: string | null; max_attempts: number | null;
            require_attempt_start: number | null; practice_games: number | null; refuse_midnight: number | null;
        }>(
            'SELECT id, integrity_mode, sanctioned_rules, max_attempts, require_attempt_start, practice_games, refuse_midnight FROM tournaments WHERE id = ?', tournamentId,
        );
        if (!t) return null;
        const games = await db.all<Array<{
            id: string; name: string; status: string; global_game_id: string | null;
            required_vps_table_id: string | null; required_rom: string | null; required_fingerprint: string | null;
        }>>(
            `SELECT g.id, g.name, g.status, g.required_vps_table_id, g.required_rom, g.required_fingerprint,
                    COALESCE(g.global_game_id,
                             (SELECT gg.id FROM global_games gg
                               WHERE LOWER(gg.name) = LOWER(TRIM(g.name)) AND gg.status = 'approved' AND ${onlyRowOfItsNameSql('gg')})) AS global_game_id
               FROM games g WHERE g.tournament_id = ?
              ORDER BY CASE g.status WHEN 'ACTIVE' THEN 0 WHEN 'SCHEDULED' THEN 1 WHEN 'QUEUED' THEN 2 ELSE 3 END, g.start_date DESC, g.created_at DESC`,
            tournamentId,
        );
        const maxAttempts = typeof t.max_attempts === 'number' && t.max_attempts >= 1 ? t.max_attempts : null;
        const { AttemptService } = await import('./AttemptService.js');
        const attempts = maxAttempts != null ? await AttemptService.publicUsedByGame(tournamentId) : {};
        return {
            tournamentId,
            maxAttempts,
            attempts,
            requireAttemptStart: maxAttempts != null && t.require_attempt_start === 1,
            practiceGames: maxAttempts != null ? normalizePracticeGames(t.practice_games) : null,
            mode: normalizeIntegrityMode(t.integrity_mode),
            rules: normalizeSanctionedRules(t.sanctioned_rules),
            refuseMidnight: t.refuse_midnight === 1,
            games: games.map(g => ({
                gameId: g.id, name: g.name, status: g.status, globalGameId: g.global_game_id,
                requiredVpsTableId: g.required_vps_table_id, requiredRom: g.required_rom, requiredFingerprint: g.required_fingerprint,
            })),
        };
    }

    /**
     * The runner names the table for one game. `null` clears a requirement;
     * an omitted key leaves it as it is. Returns false when the game is not in
     * the tournament (so the route can 404 without a second lookup).
     */
    static async setGameRequirements(
        tournamentId: string, gameId: string,
        patch: { requiredVpsTableId?: string | null; requiredRom?: string | null; requiredFingerprint?: string | null },
    ): Promise<boolean> {
        const db = await getDatabase();
        const game = await db.get<{ id: string }>(
            'SELECT id FROM games WHERE id = ? AND tournament_id = ?', gameId, tournamentId,
        );
        if (!game) return false;
        const sets: string[] = [];
        const args: unknown[] = [];
        const clean = (v: string | null | undefined, max: number) =>
            v == null ? null : (v.trim().slice(0, max) || null);
        if ('requiredVpsTableId' in patch) { sets.push('required_vps_table_id = ?'); args.push(clean(patch.requiredVpsTableId, 40)); }
        if ('requiredRom' in patch) { sets.push('required_rom = ?'); args.push(clean(patch.requiredRom, 40)); }
        if ('requiredFingerprint' in patch) { sets.push('required_fingerprint = ?'); args.push(clean(patch.requiredFingerprint, 128)); }
        if (sets.length === 0) return true;
        await db.run(`UPDATE games SET ${sets.join(', ')} WHERE id = ?`, ...args, gameId);
        return true;
    }
}
