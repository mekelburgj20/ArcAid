import { getDatabase } from '../database/database.js';
import { ScoreHistoryService } from './ScoreHistoryService.js';
import { ActivityLogService } from './ActivityLogService.js';
import { formatDisambiguation } from './CatalogueDisambiguation.js';
import { IdentityLinkService, LOGINS_OF_SQL } from './IdentityLinkService.js';
import { resolveUserLabels } from './PlayerProfileResolver.js';
import { eventEndGraceSec } from './EventSubmissionGate.js';
import { normalizeGameName } from '../utils/catalogueUtils.js';
import { frontFormOf } from '../utils/sortFormName.js';
import { parseTournamentRules } from '../utils/platformRules.js';
import { logInfo, logWarn } from '../utils/logger.js';
import { trackBackground } from '../utils/backgroundTasks.js';
import type { WitnessDeviceType } from './WitnessService.js';
import { tournamentFinishedSql } from '../utils/openCard.js';
import { deviceRoutesTo } from '../utils/witnessRouting.js';
import { isSelfCorrectionLocked } from '../utils/scoreCorrectionPolicy.js';
import { nextRotationIso } from '../utils/cronUtils.js';
import { roomTimezonesFor } from '../utils/roomTimezone.js';
import { entryAllowed, entryRefusal, normalizeEntryMode } from '../utils/tournamentEntry.js';
import { LU_SCORESERVER_SOURCE, crossCheckLuRecord, verifyLuRecord } from '../utils/luRecordSignature.js';

/**
 * W72 — `witness_evidence.signature_reason` for a GENUINE signature over a
 * different game of the same sitting. The score still lands; it just is not
 * badged.
 */
export const SIGNED_RECORD_OTHER_GAME = 'signed_record_other_game';
import {
    anyRuleJudged, evaluateSanctioned, integrityEvidenceOf, normalizeIntegrityMode, normalizeSanctionedRules,
    type IntegrityMode, type Verdict, type WitnessEvidence,
} from '../utils/sanctionedRules.js';
import { MIDNIGHT_REFUSAL_TEXT, isMidnightGame, type MidnightResult } from '../utils/midnightRule.js';

/**
 * VPXS auto score collection — the Arcaid Witness reads the VPX launcher's own
 * score records off the cabinet stick and posts them here.
 *
 * ## Where these scores come from
 *
 * VPX on an AtGames cabinet runs under the third-party vpx-standalone launcher,
 * which keeps `scoreserver/vpx-<table>-games.jsonl`: one signed record per
 * COMPLETED GAME with per-player scores, ball-by-ball timestamps, the start and
 * end of the game, and why it ended. The Witness lives on the same partition
 * and reads it. AtGames never sees any of this — VPX tables are not in their
 * catalogue and cannot be in an AtGames tournament — so this path is the ONLY
 * way a VPXS score reaches Arcaid without somebody typing it.
 *
 * ## Why the ingest rule mirrors AtGames exactly
 *
 * A score is matched into a round by WHEN THE GAME ENDED, which is the same
 * rule the AtGames path uses (there, exit-to-submit makes the AtGames stamp the
 * end of play). Doing it any other way would give two sources on one board two
 * different definitions of "inside the round".
 *
 * That is deliberate even though these records ALSO carry the game's start, and
 * we could therefore refuse a game that began before the round opened. We do
 * not: ADR 0020/0021 settled that witness evidence is a HOST-FACING BADGE and
 * never a gate. An early start is surfaced as `flagged` by
 * `WitnessVerifyService`, where a human decides — the ingest layer stays a
 * recorder.
 *
 * ## What it refuses to guess
 *
 * - **Player 2+.** The launcher records every player of a multiplayer game, but
 *   the cabinet has one paired account, and FINDINGS-0s showed its own
 *   `accountName` is stamped on every row regardless of who played. Attributing
 *   another human's ball to the stick's owner is worse than not having it, so
 *   only the single-player case is ingested (the device sends nothing else).
 * - **Which game this is, when two could match.** Two equally plausible targets
 *   is never a coin flip — the score goes to the global record instead.
 * - **Rooms the player is not in.** Candidates are scoped to rooms they belong
 *   to, plus room-less events they are a participant of.
 *
 * ## Where a score goes (P9b routing)
 *
 * The player points each paired cabinet at a room, and optionally at one
 * tournament in it (Account Settings → paired cabinets). That designation is
 * what removes the ambiguity a name match cannot: two tournaments running the
 * same table in one room are indistinguishable from a score record alone.
 *
 *   1. **Designated** → only that room's games (narrowed further by the
 *      tournament, when set) are candidates.
 *   2. **Undesignated** → only EVENT ROUNDS of events the player is a
 *      PARTICIPANT of. Joining an event is a deliberate act about one
 *      time-boxed competition, so it carries the consent a designation would
 *      otherwise supply. Rotation tournaments run for days with no such act,
 *      so they require the designation — otherwise playing at home would
 *      quietly enter somebody into a competition.
 *   3. **Anything left over** → the **Global Scoreboard**, so a player who has
 *      configured nothing can still fire up any table and have it count for
 *      their own record. This is the default, not a failure mode; the only
 *      thing that stops it is the per-cabinet `globalFallback` switch, or a
 *      table the catalogue does not know.
 *
 * ## Integrity mode (v2.165.0, ADR 0027; Castcade ADR 0005)
 *
 * The Castcade companion sends EVIDENCE with every score (`evidence` below:
 * the VPS game/table ids, the table hash, the settings in force, the machine
 * adjustments, the builds). Two things happen with it, in both modes:
 *
 * - **Matching prefers the VPS game id.** `vps_game` resolves to the catalogue
 *   row and that row's names (plus any `games.global_game_id` that points at
 *   it) are tried BEFORE the device's own names, so a room that called the
 *   game by a different spelling still matches. The name match stays as the
 *   fallback, so every pre-0.2.4 companion and every cabinet keeps working.
 *   A cabinet has its own stand-in (W110): the Wizard install folder it sends
 *   as `slug`, which LU's manifest maps to a VPS game (`identityFor`). It is
 *   matching only; it is never evidence.
 * - **The Sanctioned rules are evaluated and the verdict stored** with the
 *   score (`witness_evidence`). In an OPEN tournament the verdict is a badge
 *   for the runner and nothing else. In a SANCTIONED tournament a `flagged`
 *   verdict means the score is NOT written to that tournament's board — it
 *   answers `not_sanctioned` with the reasons and falls through to the Global
 *   record exactly as an unmatched score would. That is the ONE gate a
 *   verdict has in this file, it applies only to the auto-ingest into a
 *   tournament that opted in, and room boards never filter or re-rank on it
 *   (ADR 0017/0020/0021).
 *
 * ## Midnight Madness (W123, ADR 0050)
 *
 * A fact, not a verdict: stored with every play of its six titles and shown as
 * a chip. A tournament that ticked its own box (`refuse_midnight`, either
 * mode) keeps such a game off its board, down the same refusal path
 * (`midnightRefusal`).
 */

export type VpxScoreInput = {
    canonicalUserId: string;
    /**
     * W131.2 (ADR 0045) - how `canonicalUserId` was decided on a shared device
     * (`WitnessPlaySessionService.resolve`); stored on every trail row of the
     * play. Absent = not recorded (a host reinstate, a test).
     */
    attribution?: { kind: import('./WitnessPlaySessionService.js').AttributionKind; sessionId: number | null } | null;
    /**
     * What kind of machine posted this (v2.163.0): `'atgames'` is the cabinet
     * Witness (device `atgames`, legacy platform `vpxs`), `'desktop'` is the
     * Castcade companion on a Windows VPX rig (device `pc`, legacy platform
     * `vpx`). Read off `witness_devices.device_type` at authentication and
     * threaded here so provenance is never inferred from the table or the
     * name (ADR 0016). Absent = cabinet, the pre-v2.163.0 contract.
     */
    deviceType?: WitnessDeviceType;
    /** v2.166.0 — `pc` or `vr_headset` from a desktop witness; null/absent = `pc`. Ignored from a cabinet. */
    playDevice?: PlayDevice | null;
    /** Best display name the device could resolve (session journal > rom > slug). */
    tableName: string;
    rom?: string | null;
    slug?: string | null;
    score: number;
    /** Epoch seconds, the launcher's clock, exactly as sent (the midnight rule reads these: never correct them). */
    startedTs: number;
    endedTs: number;
    /**
     * W123 — the start the DEVICE sent, when `startedTs` may not be it: a moved
     * play is rebuilt from the trail (`WitnessPlayMoveService.inputFor`), and
     * null means the device never sent one. Absent = `startedTs` is the device's.
     */
    deviceStartedTs?: number | null;
    durationSec?: number | null;
    /** `game_over` | `shutdown` — carried for the log, never a filter here. */
    reason?: string | null;
    /**
     * The device's own routing, read from `witness_devices`
     * (`WitnessService.getDeviceTarget`). v2.175.0 (W37): a null room means
     * ALL MY ROOMS (the default) unless `globalOnly` is set.
     */
    target?: {
        roomId: string | null;
        tournamentId: string | null;
        globalOnly?: boolean;
        globalFallback: boolean;
        nowhere?: boolean;
    };
    /** The posting device's id — the evidence trail is keyed on it (v2.165.0). */
    deviceId?: string | null;
    /**
     * What the Castcade companion measured for this score (v2.165.0, ADR
     * 0027): identity, settings, adjustments, builds. Null from a cabinet or
     * an older companion. Decides nothing on its own; see the class comment.
     */
    evidence?: WitnessEvidence | null;
    /**
     * v2.167.0 (ADR 0029) — the `key` of the game START the companion
     * reported over `/witness/attempt` for this game (`attempt=<key>` on the
     * score call). Only consulted when the matched tournament limits attempts.
     */
    attemptKey?: string | null;
    /**
     * v2.167.0 — a CABINET report's `restarts=N`: ball-one restarts before
     * this game in the same sitting, each an abandoned game start. Only read
     * when the matched tournament limits attempts.
     */
    restarts?: number | null;
    /**
     * v2.180.0 (W48) — the launcher's per-ball points for this game, raw, in
     * ball order (cabinet 1.0.6+ `balls=`). Stored on the evidence trail for a
     * later per-ball format; nothing here reads it.
     */
    ballPoints?: number[] | null;
    /**
     * v2.189.0 (W49, castcade B16) — the game was quit before game over
     * (`quit=1`, `quit_ball=<n>`), or reached it (`quit=0`); null/absent =
     * unknown. Stored on the evidence trail and badged on the board; a quit
     * game still counts and still uses its attempt — nothing here gates.
     */
    quit?: import('../utils/quitEvidence.js').QuitEvidence | null;
    /**
     * W72 (v2.205.0) — the launcher's raw scoreserver line (`record=`), as the
     * Legends Unchained ScoreServer signed it; null/absent when the cabinet
     * forwarded none. See `checkSignature`: a badge only, never a refusal.
     */
    forwardedRecord?: string | null;
    /**
     * W131.4 (ADR 0045) - this landing is an accepted MOVE of a play to the
     * player who really played it (`WitnessPlayMoveService.accept`): every trail
     * row it writes carries `moved_from_move_id`, and it posts nothing (no lobby
     * feed, toast or Discord post; the play was announced when it first landed).
     */
    move?: { id: number } | null;
    /**
     * W140 (ADR 0052) - the player is posting a play held on "Nowhere". Only
     * these `games` rows are boards for it, and only while `postable`; empty =
     * the Global Scoreboard alone. One that lands nowhere writes no trail or
     * activity row: the play is still private.
     */
    post?: { gameIds: readonly string[] } | null;
};

/** W140 - a board a private play can be posted to (`postOptions`). */
export interface PostBoard {
    gameId: string;
    gameName: string;
    tournamentName: string | null;
    roundNo: number | null;
    roomId: string | null;
    roomName: string | null;
}

/**
 * W72 — what the forwarded record said about this score, stored on every trail
 * row of the play: `ok` 1 = verified and it is this game (`signedBy` = the
 * key's source); 0 = forwarded but not this game's signature (`reason`) —
 * `signedBy` is still set when the signature itself was genuine but covers
 * another game of the sitting (`signed_record_other_game`).
 */
type SignatureOutcome = { ok: 1; signedBy: string; reason: null } | { ok: 0; signedBy: string | null; reason: string };

/** See `VpxScoreIngestService.provenanceFor`. */
export type WitnessProvenance = {
    platform: 'vpxs' | 'vpx';
    engine: 'vpx';
    device: 'atgames' | 'pc' | 'vr_headset';
};

/**
 * v2.166.0 — how a DESKTOP witness says the game was displayed: on the monitor
 * (`pc`) or in a headset (`vr_headset`). The Castcade companion measures it
 * (the VR build only turns VR on when a headset is present, so the companion
 * looks for the OpenVR runtime inside the VPX process plus the SteamVR
 * compositor beside it) and sends `play_device`. Same trust as the rest of
 * what the companion reports; a cabinet never sends it and it is ignored
 * from one.
 */
export type PlayDevice = 'pc' | 'vr_headset';
export function parsePlayDevice(value: unknown): PlayDevice | null {
    return value === 'pc' || value === 'vr_headset' ? value : null;
}

export type VpxIngestResult = {
    /**
     * `'global'` — recorded on the Global Scoreboard rather than a tournament
     * board. That is the DEFAULT destination for an undesignated cabinet, not a
     * failure: a player who has configured nothing can still fire up any table
     * and have it count towards their own record.
     */
    /**
     * `'suppressed'` (v2.156.0, ADR 0024) — the player deleted this exact play
     * and the cabinet is replaying it. Nothing is written anywhere, and the
     * wire answer to the device is `'duplicate'` (a status its contract
     * already knows), never a new value.
     */
    /**
     * `'not_sanctioned'` (v2.165.0, ADR 0027) — the score matched a tournament
     * in Sanctioned play and failed its rules, so it was NOT written to that
     * board. `reasons` says why; `fallback` is what happened to it instead
     * (the Global record, when the device allows it). W123.2 (ADR 0050): also
     * a midnight game in a tournament that keeps them off its board, in either
     * mode. Only `reasons` says which, so never read this as "Sanctioned".
     */
    /**
     * `'attempt_refused'` (v2.167.0, ADR 0029) — the score matched a tournament
     * that limits attempts and did not belong to a counted, on-time game
     * start. Wired exactly like `not_sanctioned`: `reasons` says why for the
     * player, `reason` is the machine reason, `fallback` what happened instead.
     */
    status: 'ingested' | 'duplicate' | 'global' | 'global_duplicate' | 'no_match' | 'invalid' | 'suppressed' | 'not_sanctioned' | 'attempt_refused';
    reason?: string;
    /**
     * W27 (ADR 0033 §5) — on a play that went to Global (or nowhere) after
     * matching an open tournament game it could not count in: why, in words a
     * player can act on ("you are not checked in to …"). Sent on the wire as
     * `notCounted`.
     */
    notCounted?: string;
    gameId?: string;
    gameName?: string;
    gameRoomId?: string | null;
    tournamentId?: string | null;
    /** The integrity verdict when a tournament matched (both modes). */
    verdict?: 'pass' | 'flagged' | null;
    reasons?: string[];
    fallback?: 'global' | 'global_duplicate' | 'no_match' | 'suppressed' | null;
    /** The Global Scoreboard row this play landed on (fallback or fan-out), when known. */
    globalScoreId?: string | null;
    /**
     * W107 — a `global` / `global_duplicate` whose row is private: the player
     * shares nothing to Global, so only they see it (Account Settings) until
     * they post it. The status words stay the same; devices parse them.
     */
    globalPrivate?: boolean;
    /** On `global_duplicate`: the row that already held the score (not a landing of this play). */
    duplicateOfId?: string;
    /** v2.167.0 — on an accepted score in a limited tournament: which attempt it was. */
    attempt?: { n: number; of: number; remaining: number };
    /**
     * v2.175.0 (W37, ADR 0033): one play counts in EVERY tournament it matches
     * (one per tournament). Present when more than one was tried; the top-level
     * fields describe the first landing (or the first outcome when none landed),
     * which is all a pre-1.0.6 cabinet or older companion reads.
     */
    landed?: Array<{
        status: VpxIngestResult['status'];
        gameId?: string; gameName?: string; gameRoomId?: string | null; tournamentId?: string | null;
        attempt?: { n: number; of: number; remaining: number };
        reasons?: string[];
    }>;
};

/** What `openLimitedGames` / `openGamesForDevice` take: the device's routing, kind and the moment. */
export type OpenGamesInput = {
    canonicalUserId: string;
    target: { roomId: string | null; tournamentId: string | null; globalOnly?: boolean; nowhere?: boolean };
    deviceType: WitnessDeviceType | null | undefined;
    // v2.191.0 (W51): same device axis as `match`, so a VR play is not promised a table that excludes vr_headset.
    playDevice?: PlayDevice | null;
    nowTs: number;
};

/** W105 - one open card a play from this device would count on now (`openGamesForDevice`). */
export type OpenDeviceGame = {
    gameId: string;
    gameName: string;
    tournamentId: string | null;
    tournamentName: string | null;
    /** NULL for a Throwdown round (room-less). */
    roomId: string | null;
    roomName: string | null;
    roundNo: number | null;
    /** An event round's scheduled end, epoch seconds, no grace; null for a rotation game. */
    endsTs: number | null;
    /** v2.250.0 - a rotation game's next scheduled rotation (`nextRotationIso`), epoch seconds; null when paused / unscheduled / a round. */
    nextRotationTs: number | null;
    /** The tournament's attempt limit; null = unlimited. */
    limit: number | null;
    requireStart: boolean;
};

type CandidateRow = {
    id: string;
    name: string;
    status: string;
    round_no: number | null;
    scheduled_start_at: string | null;
    scheduled_end_at: string | null;
    start_date: string | null;
    tournament_id: string | null;
    game_room_id: string | null;
    format: string | null;
    end_grace_sec: number | null;
    platform_rules: string | null;
    is_participant: number;
    /** v2.165.0 — set on pinned games only; rotation/event rows leave it NULL. */
    global_game_id: string | null;
    integrity_mode: string | null;
    sanctioned_rules: string | null;
    /** W123.2 (ADR 0050) — 1 = a midnight game is kept off this tournament's board, in either mode. */
    refuse_midnight: number | null;
    required_vps_table_id: string | null;
    required_rom: string | null;
    required_fingerprint: string | null;
    /** v2.167.0 (ADR 0029) — the tournament's attempt limit; null = unlimited. */
    max_attempts: number | null;
    /** v2.175.0 (W37) — the player is a member of the game's room. */
    is_member: number;
    /** v2.175.0 (W37/W36) — the event requires check-in (`entryAllowed`). */
    checkin_required: number | null;
    /** v2.178.0 (W38) — players press Start attempts before plays count. */
    require_attempt_start: number | null;
    /** W126 — the tournament's practice allowance (null = not offered, 0 = unlimited). Read by the device line and the room read only; the rule itself reads the column inside `AttemptService.insertAtomic`. */
    practice_games: number | null;
    /** v2.179.0 (W39) — `members` | `invited` (ADR 0033 §6). */
    entry_mode: string | null;
    /** v2.179.0 (W39) — the player is on the tournament's roster. */
    on_roster: number;
    /** W27 — names for the "why it didn't count" reason. */
    tournament_name: string | null;
    room_name: string | null;
    /** v2.250.0 (W105 D2) — the rotation schedule (JSON) and the pause switch, read only by `openGamesForDevice`. */
    cadence: string | null;
    is_active: number | null;
};

/**
 * W106 — a board's refusal whose Global fall-through is not decided yet.
 * `onABoard` says whether another board of the same play took it (or already
 * holds it); finishing writes the refusal's trail row and builds its answer.
 */
type HeldRefusal = { finishRefusal: (onABoard: boolean) => Promise<VpxIngestResult> };

/**
 * B1 (ADR 0054) - how one play's landings are linked. `link`: every board it
 * matched is Open play (not Sanctioned, no attempt limit) and there are two or
 * more, so the rows of each room form one family; `roots` holds each room's
 * first row. `note`: why a play on several boards was NOT linked.
 */
type PlayFamily = { link: boolean; note: string | null; roots: Map<string, number> };

/** What `VpxScoreIngestService.match` decided. Shared by the score and the attempt calls. */
export type VpxMatchResult = {
    needles: Set<string>;
    routing: { roomId: string | null; tournamentId: string | null; globalOnly?: boolean; globalFallback: boolean; nowhere?: boolean };
    provenance: WitnessProvenance;
    catalogue: { id: string; keys: Set<string>; via?: 'vps_game' | 'wizard_slug' | 'rom'; unique?: boolean } | null;
} & (
    | {
        kind: 'target';
        /** The first of `targets` — what a single-answer caller uses. */
        target: CandidateRow;
        where: { gameId: string; gameName: string; gameRoomId: string | null; tournamentId: string | null };
        /** v2.175.0 (W37): every tournament this play counts in, one game each, rounds first. */
        targets: CandidateRow[];
    }
    | {
        kind: 'none';
        /**
         * W27 (ADR 0033 §5) — why the play counts nowhere, when an open game of
         * that name exists for this player ("not checked in to …", "played after
         * … closed", "your device sends to …"); null when nothing of that name
         * is open to them at all.
         */
        reason: string | null;
    }
    | { kind: 'ambiguous'; count: number }
);

/**
 * Match keys for one or more names: the catalogue normal form, plus a
 * SQUASHED form with the spaces taken out.
 *
 * The squashed form exists for the launcher's folder slugs, which are the
 * table name with every separator removed — `vpx-badcats` for "Bad Cats",
 * `vpx-aaronspelling` for "Aaron Spelling". Normalising alone would never
 * match those, and the slug is sometimes the only name a record has that
 * resembles what the room called the game.
 */
function nameKeys(names: string[]): Set<string> {
    const keys = new Set<string>();
    for (const name of names) {
        const normal = normalizeGameName(name || '');
        if (!normal) continue;
        keys.add(normal);
        const squashed = normal.replace(/[\s-]+/g, '');
        if (squashed) keys.add(squashed);
    }
    return keys;
}

/**
 * W137 (Castcade F42) — the EXTRA match keys of a table name that has `_` in
 * it, with each `_` read as a space: a desktop whose table file is
 * `pulp_fiction.vpx` and sent no ROM has no other name for the table, and
 * `normalizeGameName` keeps `_` (it is a word character) so `pulp_fiction`
 * never met "Pulp Fiction". Empty for a name with no `_`, and never built from
 * the ROM (or a table name that IS the ROM id): a PinMAME id such as `mm_le` or `taf_l7` is not a title, and
 * reading it as one (the edition-word rule would turn `mm_le` into `mm`) could
 * match a game it never named. `normalizeGameName` itself is untouched:
 * catalogue dedup, stored `normalized_name` and tombstones depend on its output.
 *
 * These keys are only ever tried when the names as sent matched NOTHING (see
 * `foldedKeys` users), so a play that lands today lands where it did.
 */
function underscoreKeys(name: string | null | undefined): Set<string> {
    return nameKeys(name ? [name] : []);
}

/**
 * W137 - the ONE rule for reading a table name's `_` as spaces: the name with
 * each `_` a space, or null when it has none, or when it is the ROM id itself
 * (Castcade falls back to the ROM id as the table name when it has no better
 * one, and `mm_le` read as words becomes `mm`). Every use goes through here.
 */
function foldedTableName(tableName: string | null | undefined, rom: string | null | undefined): string | null {
    const name = (tableName ?? '').trim();
    if (!name.includes('_')) return null;
    if (rom && name.toLowerCase() === rom.trim().toLowerCase()) return null;
    return name.replace(/_/g, ' ');
}

/**
 * W114 — the match key of the launcher's DISPLAY name turned from library sort
 * form to the front ("Spider-Man, JP's (Original 2018)" → "jps spider-man",
 * "Champion Pub, The (Bally 1998)" → "champion pub"), or '' when the name is
 * not in sort form. See `frontFormOf`.
 *
 * The NORMAL form only, never the squashed one: the squashed form exists for
 * folder slugs, and squashing the display name's front form made "Amazing
 * Spider-Man Sinister Six Edition, The" meet a second catalogue row ("Amazing
 * Spiderman - Sinister Six Edition") and tie a play that lands today.
 */
function displayFrontKey(displayName: string | null | undefined): string {
    const front = frontFormOf(displayName);
    return front ? normalizeGameName(front) : '';
}

/** W140 - the outcomes of a posted private play that put it somewhere (see `trail`). */
const POST_LANDED: ReadonlySet<string> = new Set(['ingested', 'duplicate', 'global', 'global_duplicate']);

/** How many catalogue rows an ambiguous-match reason names before "and N more". */
const TIE_NAMES_MAX = 3;

/**
 * The catalogue rows a play tied between, named the way the launcher names a
 * table ("TRON Classic (Original 2018)"), so the reason says WHICH games — the
 * quoted device name alone hides a tie the folder slug or the rom caused.
 */
function describeTie(rows: Array<{ name: string; manufacturer: string | null; year: number | null }>): string {
    const labels = rows.map(row => {
        // A name that already carries its year parenthetical is its own label.
        if (/\([^)]*\d{4}[^)]*\)/.test(row.name)) return row.name;
        const tag = [row.manufacturer, row.year].filter(part => part != null && part !== '').join(' ');
        return tag ? `${row.name} (${tag})` : row.name;
    }).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)); // code-point order: the same on every host
    const shown = labels.slice(0, TIE_NAMES_MAX).join(', ');
    return labels.length > TIE_NAMES_MAX ? `${shown} and ${labels.length - TIE_NAMES_MAX} more` : shown;
}

function epochOf(value: string | null | undefined): number | null {
    if (!value) return null;
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

/** SQLite's own datetime shape (`YYYY-MM-DD HH:MM:SS`, UTC, no zone). */
function toSqliteUtc(epochSec: number): string {
    return new Date(epochSec * 1000).toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
}

export class VpxScoreIngestService {
    /**
     * The three names the device sends for one table — journal display name,
     * `rom`, and the folder slug turned back into words. `nameKeys` (matching)
     * and the suppression check both start from this ONE list.
     */
    private static deviceNames(input: VpxScoreInput): string[] {
        return [
            input.tableName,
            input.rom ?? '',
            (input.slug ?? '').replace(/^vpx-/, '').replace(/[-_]+/g, ' '),
        ];
    }

    /**
     * The match keys of those names (`nameKeys`), plus (W114) the display
     * name's key in front form when the launcher wrote it in library sort form
     * ("Spider-Man, JP's" for the catalogue's "JP's Spider-Man"). `match` and
     * `missReason` both build their needles here, so they cannot disagree.
     */
    private static deviceKeys(input: VpxScoreInput): Set<string> {
        const keys = nameKeys(VpxScoreIngestService.deviceNames(input));
        const front = displayFrontKey(input.tableName);
        if (front) keys.add(front);
        return keys;
    }

    /**
     * W137 (Castcade F42) - the second-chance keys of the display name with its
     * underscores read as spaces. A fallback tier: every caller tries
     * `deviceKeys` first and these only when that found no game.
     */
    private static foldedKeys(input: VpxScoreInput): Set<string> {
        return underscoreKeys(foldedTableName(input.tableName, input.rom));
    }

    /**
     * C23.6 - the approved catalogue rows any of these plays could land on by
     * name, by the ingest's own keys. Wider than a landing on purpose: a tie is
     * every row in it. Its one caller must not delete a game a play still needs.
     */
    static async catalogueIdsNamedBy(inputs: ReadonlyArray<Pick<VpxScoreInput, 'tableName' | 'rom' | 'slug'>>): Promise<string[]> {
        const keys = new Set<string>();
        for (const input of inputs) {
            const play = input as VpxScoreInput;
            for (const key of VpxScoreIngestService.deviceKeys(play)) keys.add(key);
            for (const key of VpxScoreIngestService.foldedKeys(play)) keys.add(key);
        }
        if (keys.size === 0) return [];
        const db = await getDatabase();
        const rows = await db.all<Array<{ id: string; name: string }>>(`SELECT id, name FROM global_games WHERE status = 'approved'`);
        return rows.filter(row => [...nameKeys([row.name])].some(key => keys.has(key))).map(row => row.id);
    }

    /** Was this exact play deleted by its owner? (ADR 0024 — the ONE predicate.) */
    private static async isSuppressedPlay(
        input: VpxScoreInput, score: number, names: string[], playedAt: string,
    ): Promise<boolean> {
        const { AutoScoreSuppressionService } = await import('./AutoScoreSuppressionService.js');
        const suppressed = await AutoScoreSuppressionService.isSuppressed({
            source: 'vpx',
            ownerKey: input.canonicalUserId,
            gameNames: names,
            score,
            playedAt,
        });
        if (suppressed) {
            logInfo(
                `VPX ingest: suppressed ${input.canonicalUserId} ${score} on "${input.tableName}" ` +
                `(ended ${playedAt}) — the player deleted this play`,
            );
        }
        return suppressed;
    }

    static async ingest(input: VpxScoreInput): Promise<VpxIngestResult> {
        // v2.167.1 — one device's reports run one at a time. The dedup in
        // `ScoreHistoryService.log` is a SELECT then an INSERT with no unique
        // index behind it, so four copies of one score arriving in the same
        // tick all pass the check and all write (the prod copies of
        // 2026-10-22 were 1–2 s apart and three were caught — luck, not
        // design). Chained per device, the second copy runs after the first
        // has written and is answered as the repeat it is. Different devices
        // never wait on each other; a failure releases the chain.
        const key = input.deviceId ?? `user:${input.canonicalUserId}`;
        const previous = VpxScoreIngestService.inflight.get(key) ?? Promise.resolve();
        const run = previous.then(async () => {
            // D28 - whoever the caller named: the score is the linked account's.
            const play = { ...input, canonicalUserId: await IdentityLinkService.resolveCanonical(input.canonicalUserId) };
            return VpxScoreIngestService.trailBackstop(play, await VpxScoreIngestService.ingestNow(play));
        });
        const link: Promise<void> = run.then(() => undefined, () => undefined).finally(() => {
            if (VpxScoreIngestService.inflight.get(key) === link) VpxScoreIngestService.inflight.delete(key);
        });
        VpxScoreIngestService.inflight.set(key, link);
        return run;
    }

    /** v2.167.1 — the tail of each device's in-flight chain (see `ingest`). */
    private static readonly inflight = new Map<string, Promise<void>>();

    /** W29 — the inputs this process has already written a trail row for (see `trailBackstop`). */
    private static readonly trailed = new WeakSet<VpxScoreInput>();

    /** W72 — each input's signature outcome, decided once by `checkSignature` and read by `trail`. */
    private static readonly signatures = new WeakMap<VpxScoreInput, SignatureOutcome>();

    /**
     * W72 (v2.205.0) — verify the forwarded launcher record, once per report.
     * Null when none was forwarded. Otherwise:
     * - `ok: 1`, `signedBy` = the key's source: the signature verifies against
     *   an ACTIVE `lu-scoreserver` key AND the record is this game (player 1's
     *   score exact, end within 2 s — `crossCheckLuRecord`);
     * - `ok: 0`, `signedBy` set, reason `signed_record_other_game`: a genuine
     *   signature over a DIFFERENT game of the same sitting (the cabinet
     *   forwards one sitting record with every game it splits out of it);
     * - `ok: 0`, `signedBy` null: the signature did not verify (or no key).
     * The score is never refused on any of these; the caller does not branch.
     */
    private static async checkSignature(input: VpxScoreInput, score: number): Promise<SignatureOutcome | null> {
        const line = input.forwardedRecord;
        if (!line) return null;
        let outcome: SignatureOutcome;
        try {
            const { SigningKeyService } = await import('./SigningKeyService.js');
            const keys = await SigningKeyService.activeKeys(LU_SCORESERVER_SOURCE);
            const verified = verifyLuRecord(line, keys);
            if (verified.status !== 'verified') {
                outcome = { ok: 0, signedBy: null, reason: verified.reason };
            } else {
                const agrees = crossCheckLuRecord(verified.record, { score, endedTs: input.endedTs });
                outcome = agrees.ok
                    ? { ok: 1, signedBy: verified.source, reason: null }
                    : { ok: 0, signedBy: verified.source, reason: SIGNED_RECORD_OTHER_GAME };
                if (!agrees.ok) {
                    // Expected for every game but the last of a multi-game sitting; logged for diagnosis.
                    logInfo(`VPX ingest: signed record for ${input.canonicalUserId} covers another game of the sitting — ${agrees.reason}`);
                }
            }
        } catch (err) {
            outcome = { ok: 0, signedBy: null, reason: `signature not checked (${err instanceof Error ? err.message : String(err)})` };
        }
        if (outcome.ok === 0 && outcome.signedBy == null) {
            logWarn(`VPX ingest: forwarded record for ${input.canonicalUserId} not signed-verified — ${outcome.reason}`);
        }
        VpxScoreIngestService.signatures.set(input, outcome);
        return outcome;
    }

    /**
     * W29 (v2.181.0) — every witness score leaves a trail row, whatever happened
     * to it. The per-board paths write their own rows (with the game, the
     * verdict, the score row); this catches every outcome that returned before
     * reaching one — an invalid score, no usable name, a deleted play, an
     * ambiguous match with no Global fallback, and any return added later — and
     * stores the server's reason with it, so "why didn't my score land?" is
     * answered from the database instead of the device's own log. Best-effort,
     * like `trail`: it never changes the answer.
     */
    private static async trailBackstop(input: VpxScoreInput, result: VpxIngestResult): Promise<VpxIngestResult> {
        if (VpxScoreIngestService.trailed.has(input)) return result;
        const raw = Math.floor(Number(input.score));
        const score = Number.isFinite(raw) ? raw : 0;
        const playedAt = Number.isFinite(input.endedTs) && input.endedTs > 0
            ? toSqliteUtc(Math.floor(input.endedTs))
            : toSqliteUtc(Math.floor(Date.now() / 1000));
        await VpxScoreIngestService.trail(input, score, playedAt, {
            outcome: result.status,
            gameId: result.gameId ?? null,
            tournamentId: result.tournamentId ?? null,
            gameRoomId: result.gameRoomId ?? null,
            globalScoreId: result.globalScoreId ?? null,
            reasons: result.reason ? [result.reason] : (result.reasons ?? []),
        });
        return result;
    }

    private static async ingestNow(input: VpxScoreInput): Promise<VpxIngestResult> {
        const score = Math.floor(Number(input.score));
        if (!Number.isFinite(score) || score <= 0) {
            return { status: 'invalid', reason: 'score is not a positive number' };
        }
        if (!Number.isFinite(input.endedTs) || input.endedTs <= 0) {
            return { status: 'invalid', reason: 'game end timestamp missing' };
        }

        // W72 — a forwarded launcher record is verified once, here. Whatever it
        // says, the path below is exactly the unsigned one: a signature only
        // ever adds a badge (on the trail rows), it never refuses a score.
        await VpxScoreIngestService.checkSignature(input, score);

        // The device sends up to three names for the same table and any of them
        // may be the one the room used: the session journal's catalogue-grade
        // display name ("Bad Cats (Williams 1989)"), the record's `rom` (a
        // PinMAME id for real machines, free text for originals, occasionally
        // simply wrong — FINDINGS-0s), and the folder slug. Normalising all
        // three and accepting a hit on any is what makes the match survive
        // that heterogeneity.
        const deviceNames = VpxScoreIngestService.deviceNames(input);
        if (nameKeys(deviceNames).size === 0) {
            return { status: 'no_match', reason: 'no usable table name on the record' };
        }

        // v2.156.0 (ADR 0024) — a play the player DELETED stays deleted. The
        // cabinet replays up to seven days of score files whenever it restarts
        // or is re-paired, so this check runs before ANY destination is chosen:
        // a play deleted from a room board must not reappear on the Global
        // Scoreboard once the table has rotated off the card. Checked with the
        // three names the device sent (the same list `needles` is built from);
        // the room path adds the matched game's name and `recordGlobal` the
        // catalogue name, since either is what a delete there would have keyed.
        const playedAt = toSqliteUtc(Math.floor(input.endedTs));
        if (await VpxScoreIngestService.isSuppressedPlay(input, score, deviceNames, playedAt)) {
            return { status: 'suppressed', reason: 'the player deleted this score' };
        }

        const matched = await VpxScoreIngestService.match(input);
        const { needles: matchNeedles, routing } = matched;

        if (matched.kind === 'none') {
            // Nothing this cabinet is pointed at wanted the score — so it goes
            // to the player's own Global Scoreboard record instead of nowhere.
            if (routing.globalFallback) {
                return VpxScoreIngestService.recordGlobal(input, score, matchNeedles, { notCounted: matched.reason });
            }
            const reason = matched.reason ?? `no open game matched "${input.tableName}"`;
            await VpxScoreIngestService.trail(input, score, playedAt, { outcome: 'no_match', reasons: [reason] });
            return { status: 'no_match', reason };
        }
        if (matched.kind === 'ambiguous') {
            // Still ambiguous even inside the designated scope. The designation
            // exists to make this vanishingly rare; when it happens anyway the
            // score is not thrown away, it goes to the global record.
            if (routing.globalFallback) {
                logWarn(
                    `VPX ingest: "${input.tableName}" matched ${matched.count} open games for ` +
                    `${input.canonicalUserId} — sending to the Global Scoreboard instead of guessing`,
                );
                return VpxScoreIngestService.recordGlobal(input, score, matchNeedles);
            }
            return {
                status: 'no_match',
                reason: `"${input.tableName}" matches ${matched.count} open games — not guessing which`,
            };
        }
        // v2.175.0 (W37, ADR 0033): every tournament the play matches gets it,
        // each through the full per-board path below (repeat, attempts,
        // suppression, Sanctioned gate, write, fan-out, trail).
        //
        // W106 — a board that REFUSES the play (attempts used up, not
        // sanctioned) does not decide on the Global fall-through there and
        // then: it waits until every other board has had its turn. On
        // 2026-11-16 one table was open in a Limited-attempts round and in a
        // rotation; the round refused first and wrote a Global-origin row,
        // then the rotation landed the same play and fanned out a second
        // `global_scores` row for it (the fan-out dedups per origin room, so it
        // could not see the first). A play that is on a board is on Global
        // through that board's fan-out, or not at all.
        const outcomes: Array<VpxIngestResult | HeldRefusal> = [];
        // W115 — the (room, table) pairs this play has already been announced
        // for, so two tournaments of one room running the table post once.
        const announced = new Set<string>();
        // B1 (ADR 0054; owner 2026-12-19) - a play that lands on two or more
        // Open-play tournaments of one room is ONE play: the later rows join the
        // first's family (`same_play_of`) and send no second Global copy.
        const family = VpxScoreIngestService.playFamily(matched.targets);
        for (const target of matched.targets) {
            outcomes.push(await VpxScoreIngestService.landOn(input, score, playedAt, deviceNames, matched, target, announced, family));
        }
        const onABoard = outcomes.some(o => !('finishRefusal' in o) && (o.status === 'ingested' || o.status === 'duplicate'));
        const results: VpxIngestResult[] = [];
        for (const outcome of outcomes) {
            results.push('finishRefusal' in outcome ? await outcome.finishRefusal(onABoard) : outcome);
        }
        return VpxScoreIngestService.combine(results);
    }

    /**
     * W106 — what a refused play falls through to. Nothing when another board
     * took it (or already holds it): that board's fan-out is the play's one
     * Global row, and it honours the player's and the room's sharing choices.
     * Otherwise the Global Scoreboard, when the device allows it.
     */
    private static async refusalFallback(
        input: VpxScoreInput, score: number, needles: Set<string>,
        routing: VpxMatchResult['routing'], onABoard: boolean,
    ): Promise<VpxIngestResult | null> {
        if (onABoard || !routing.globalFallback) return null;
        return VpxScoreIngestService.recordGlobal(input, score, needles, { trail: false });
    }

    /**
     * v2.175.0 (W37) — one answer for a play that may have counted in several
     * tournaments. The top-level fields are the first LANDING (else the first
     * outcome), which is all an older device reads; `landed` lists every one.
     */
    private static combine(results: VpxIngestResult[]): VpxIngestResult {
        if (results.length === 1) return results[0]!;
        const primary = results.find(r => r.status === 'ingested') ?? results[0]!;
        return {
            ...primary,
            landed: results.map(r => ({
                status: r.status,
                gameId: r.gameId, gameName: r.gameName, gameRoomId: r.gameRoomId, tournamentId: r.tournamentId,
                ...(r.attempt ? { attempt: r.attempt } : {}),
                ...(r.reasons && r.reasons.length > 0 ? { reasons: r.reasons } : {}),
            })),
        };
    }

    /**
     * B1 (ADR 0054; owner 2026-12-19) - is this play, landing on `targets`, one
     * play linked across them? Only when there are two or more and EVERY one is
     * Open play. When any is Limited attempts or Sanctioned play, each board
     * keeps landing it under its own rules, unlinked, exactly as before (which
     * of them "is" the play is never guessed), and the activity row says so.
     * Families never cross rooms: a room-less board (a Throwdown) is not linked.
     */
    private static playFamily(targets: CandidateRow[]): PlayFamily {
        const roots = new Map<string, number>();
        if (targets.length < 2) return { link: false, note: null, roots };
        const kept = targets.filter(t =>
            normalizeIntegrityMode(t.integrity_mode) !== 'open' || (t.max_attempts != null && t.max_attempts >= 1));
        if (kept.length === 0) return { link: true, note: null, roots };
        const names = kept.map(t => `${t.tournament_name ?? 'a tournament'} (${
            t.max_attempts != null && t.max_attempts >= 1 ? 'Limited attempts' : 'Sanctioned play'})`);
        return {
            link: false, roots,
            note: `not linked as one play: ${names.join(', ')} keep${kept.length === 1 ? 's' : ''} ${kept.length === 1 ? 'its' : 'their'} own rules`,
        };
    }

    /**
     * Land one play on ONE matched tournament game (the pre-v2.175.0
     * single-target path). A refusal comes back HELD (W106): `ingestNow`
     * finishes it once it knows whether another board took the play.
     */
    private static async landOn(
        input: VpxScoreInput, score: number, playedAt: string, deviceNames: string[],
        matched: VpxMatchResult & { kind: 'target' }, target: CandidateRow,
        announced: Set<string>,
        family: PlayFamily = VpxScoreIngestService.playFamily([target]),
    ): Promise<VpxIngestResult | HeldRefusal> {
        const { needles: matchNeedles, routing, provenance } = matched;
        const where = {
            gameId: target.id, gameName: target.name,
            gameRoomId: target.game_room_id, tournamentId: target.tournament_id,
        };

        // v2.167.1 — a REPEAT of a play that already landed on this board
        // answers like the first time. On 2026-10-22 prod saw the same desktop
        // score arrive four times inside two seconds; one landed, three were
        // answered `duplicate`, and the companion showed whichever answer
        // finished first — "duplicate" for a score that was on the board.
        // Nothing is written here (the dedup below would refuse it anyway);
        // the trail records the repeat against the row it repeats. Decided
        // BEFORE the attempt binding, the suppression check and the gate, so a
        // repeat on a limited tournament is not refused as `reused` either.
        const repeat = await VpxScoreIngestService.landedRepeat(input, target, score, playedAt);
        if (repeat && family.link && target.game_room_id && !family.roots.has(target.game_room_id)) {
            family.roots.set(target.game_room_id, repeat.root);
        }
        if (repeat) {
            await VpxScoreIngestService.trail(input, score, playedAt, {
                outcome: 'duplicate', ...where,
                integrityMode: normalizeIntegrityMode(target.integrity_mode),
                scoreHistoryId: repeat.id,
            });
            return { status: 'ingested', ...where, verdict: null, reasons: [] };
        }

        // v2.167.0 (ADR 0029) — Limited attempts. On a limited tournament a
        // score lands only when it belongs to a counted, on-time game START the
        // Castcade companion reported over `/witness/attempt`. A refusal is
        // wired exactly like a Sanctioned one (below): held off this board,
        // Global fall-through when the device allows it, trail row.
        let attemptAccepted: { attemptId: number; attempt: { n: number; of: number; remaining: number } } | null = null;
        if (target.max_attempts != null && target.max_attempts >= 1 && target.tournament_id) {
            const { AttemptService, ATTEMPT_REFUSAL_TEXT, playIsStarted } = await import('./AttemptService.js');
            const refusal = (reason: 'device' | 'exit_sample' | 'not_started') =>
                ({ ok: false as const, reason, text: ATTEMPT_REFUSAL_TEXT[reason] });
            // W38 (ADR 0033 §4) — with "Start attempts" required, a play that
            // began before the player pressed it goes to Global and uses NO
            // attempt (checked before any attempt row is written).
            const notStarted = target.require_attempt_start === 1 && input.deviceId
                ? !playIsStarted(
                    (await AttemptService.startsFor(input.canonicalUserId, [target.id]))[target.id],
                    input.startedTs,
                )
                : false;
            const bound = !input.deviceId
                ? refusal('device')
                : notStarted
                ? refusal('not_started')
                : input.deviceType !== 'desktop'
                // A CABINET has no live start call: each game report IS the
                // attempt, counted at report time (owner ruling 2026-10-22).
                // A no-ROM table's exit sample is one reading per SITTING, so
                // its games cannot be counted at all.
                ? (input.reason === 'exit_sample'
                    ? refusal('exit_sample')
                    : await AttemptService.recordStartAndBind({
                        tournamentId: target.tournament_id, gameId: target.id, gameRoomId: target.game_room_id,
                        canonicalUserId: input.canonicalUserId, deviceId: input.deviceId,
                        limit: target.max_attempts,
                        score, startedTs: input.startedTs, endedTs: input.endedTs,
                        tableName: input.tableName, rom: input.rom ?? null,
                        restarts: input.restarts ?? null,
                        // W64 — a game abandoned by a hold-Start restart is posted as its own score.
                        note: input.reason === 'restart' ? 'restart' : null,
                    }))
                : await AttemptService.bindScore({
                    tournamentId: target.tournament_id, gameId: target.id, gameRoomId: target.game_room_id,
                    canonicalUserId: input.canonicalUserId, deviceId: input.deviceId,
                    attemptKey: input.attemptKey ?? null, limit: target.max_attempts,
                    score, startedTs: input.startedTs, endedTs: input.endedTs,
                    tableName: input.tableName, rom: input.rom ?? null,
                    // W38 (ADR 0033 §3) — a play that started before the window
                    // and ended inside it counts.
                    windowStartTs: target.round_no != null
                        ? epochOf(target.scheduled_start_at)
                        : epochOf(target.start_date),
                });
            if (!bound.ok) {
                logInfo(
                    `VPX ingest: attempt refused (${bound.reason}) — ${input.canonicalUserId} ${score} on ` +
                    `"${target.name}" (tournament ${target.tournament_id}, ${target.max_attempts} attempts)`,
                );
                const refusal = { reason: bound.reason, text: bound.text };
                return {
                    finishRefusal: async onABoard => {
                        const fallback = await VpxScoreIngestService.refusalFallback(input, score, matchNeedles, routing, onABoard);
                        await VpxScoreIngestService.trail(input, score, playedAt, {
                            outcome: 'attempt_refused', ...where,
                            integrityMode: normalizeIntegrityMode(target.integrity_mode),
                            reasons: [refusal.reason],
                            globalScoreId: fallback?.globalScoreId ?? null,
                        });
                        return {
                            status: 'attempt_refused', reason: refusal.reason, ...where,
                            reasons: [refusal.text],
                            fallback: fallback ? (fallback.status as VpxIngestResult['fallback']) : null,
                            globalScoreId: fallback?.globalScoreId ?? null,
                            ...(fallback?.globalPrivate ? { globalPrivate: true } : {}),
                        };
                    },
                };
            }
            attemptAccepted = { attemptId: bound.attemptId, attempt: bound.attempt };
        }
        const needles = matchNeedles;

        if (await VpxScoreIngestService.isSuppressedPlay(input, score, [...deviceNames, target.name], playedAt)) {
            // W29 — its own row: in a multi-tournament play another board's row
            // would otherwise stand in for this one and the backstop would skip it.
            const reason = 'the player deleted this score';
            await VpxScoreIngestService.trail(input, score, playedAt, {
                outcome: 'suppressed', ...where,
                integrityMode: normalizeIntegrityMode(target.integrity_mode),
                reasons: [reason],
            });
            return { status: 'suppressed', reason, ...where };
        }

        // v2.165.0 (ADR 0027) — the rules are evaluated for EVERY tournament
        // match. Open play: the verdict is stored as a badge and the write goes
        // ahead. Sanctioned play: a flagged score is held out of this board.
        const mode: IntegrityMode = normalizeIntegrityMode(target.integrity_mode);
        const verdict: Verdict = evaluateSanctioned({
            rules: normalizeSanctionedRules(target.sanctioned_rules),
            requirements: {
                requiredVpsTableId: target.required_vps_table_id,
                requiredRom: target.required_rom,
                requiredFingerprint: target.required_fingerprint,
            },
            evidence: input.evidence ?? null,
            rom: input.rom ?? null,
        });
        // W123.2 (ADR 0050) — the midnight box is its own switch: either mode,
        // whatever the verdict. A midnight game is refused down the same path.
        // The attempt was bound above and nothing here gives it back.
        const unsanctioned = mode === 'sanctioned' && verdict.verdict === 'flagged';
        const midnightRefusal = await VpxScoreIngestService.midnightRefusal(input, target);
        if (unsanctioned || midnightRefusal) {
            const reasons = [...(unsanctioned ? verdict.reasons : []), ...(midnightRefusal ? [midnightRefusal] : [])];
            // A verdict that refused nothing is stored as it is for a score that landed.
            const stored = unsanctioned ? verdict : VpxScoreIngestService.badgeVerdict(input, verdict, mode);
            logInfo(
                `VPX ingest: ${unsanctioned ? 'not sanctioned' : 'midnight game kept off the board'} — ` +
                `${input.canonicalUserId} ${score} on "${target.name}" ` +
                `(tournament ${target.tournament_id}): ${reasons.join('; ')}`,
            );
            // Held out of THIS board only. The play still counts for the
            // player's own record when the device allows it — the same path an
            // unmatched score takes — and the refusal is recorded against the
            // tournament so the runner sees what was held out and why.
            return {
                finishRefusal: async onABoard => {
                    const fallback = await VpxScoreIngestService.refusalFallback(input, score, needles, routing, onABoard);
                    await VpxScoreIngestService.trail(input, score, playedAt, {
                        outcome: 'not_sanctioned', ...where, integrityMode: mode, verdict: stored, reasons,
                        midnightOnly: !unsanctioned,
                        globalScoreId: fallback?.globalScoreId ?? null,
                    });
                    return {
                        status: 'not_sanctioned', reason: reasons.join('; '), ...where,
                        verdict: stored?.verdict ?? null, reasons,
                        fallback: fallback ? (fallback.status as VpxIngestResult['fallback']) : null,
                        globalScoreId: fallback?.globalScoreId ?? null,
                        ...(fallback?.globalPrivate ? { globalPrivate: true } : {}),
                    };
                },
            };
        }

        // The board write (name, `score_history` row, cache flush) is shared
        // with a host's reinstate of an over-the-limit play (W68).
        const samePlayOf = family.link && target.game_room_id ? family.roots.get(target.game_room_id) ?? null : null;
        const { id, username } = await VpxScoreIngestService.writeBoardRow({
            canonicalUserId: input.canonicalUserId, target, score, playedAt, provenance, samePlayOf,
        });
        if (id != null && family.link && target.game_room_id && samePlayOf == null) {
            family.roots.set(target.game_room_id, id);
        }

        // v2.166.2 — what the trail STORES (and the board shows) for a score
        // that LANDED. The gate above has already acted on the raw verdict.
        const badge = VpxScoreIngestService.badgeVerdict(input, verdict, mode);

        if (id == null) {
            await VpxScoreIngestService.trail(input, score, playedAt, { outcome: 'duplicate', ...where, integrityMode: mode, verdict: badge });
            return { status: 'duplicate', ...where, verdict: badge?.verdict ?? null, reasons: badge?.reasons ?? [] };
        }

        // v2.153.0 (ADR 0023): landing in a tournament does not keep a score off
        // the Global Scoreboard. Where you played is not supposed to decide
        // whether the world sees it — the opt-out is the player's, not the
        // format's.
        // B1 (ADR 0054): a later row of one play skips the fan-out when the
        // play already has its Global copy (not when the first row made none).
        const { GlobalScoreService } = await import('./GlobalScoreService.js');
        const globalAlready = samePlayOf != null && await ScoreHistoryService.playHasGlobalCopy(id);
        const fanned = globalAlready ? null : await GlobalScoreService.fanOutAutomatedScore({
            gameRoomId: target.game_room_id,
            gameName: target.name,
            gameId: target.id,
            canonicalUserId: input.canonicalUserId,
            username,
            score,
            tournamentId: target.tournament_id,
            ...provenance,
            source: 'vpx',
        });

        if (attemptAccepted) {
            const { AttemptService } = await import('./AttemptService.js');
            await AttemptService.markScored(attemptAccepted.attemptId, {
                scoreHistoryId: id, score, endedTs: input.endedTs,
            });
        }

        await VpxScoreIngestService.trail(input, score, playedAt, {
            outcome: 'ingested', ...where, integrityMode: mode, verdict: badge,
            scoreHistoryId: id, globalScoreId: fanned?.globalScoreId ?? null,
            familyNote: family.note,
        });

        // W115 — the ONE score hook every typed path calls: live toast, lobby
        // feed, dethrone DM, the top-N Discord post (E13), milestones, friends.
        // This path never called it, so a Witness score was on the board but
        // silent everywhere else (GamerDad89, Mox 2026-11-20). Only a NEW row
        // reaches here (a repeat or replay returned above), and the hook ranks
        // room-wide by table name, so one play announces once per (room,
        // table) however many of that room's tournaments it landed in. A
        // Throwdown has no room and no feed. A host's reinstate
        // (`landReinstated`) is a correction, not a new play, and stays quiet.
        const roomId = target.game_room_id;
        const announceKey = roomId ? `${roomId}|${target.name.toLowerCase()}` : null;
        if (roomId && announceKey && !announced.has(announceKey) && !input.move) {
            announced.add(announceKey);
            trackBackground(
                import('./LobbyFeedGenerator.js')
                    .then(({ LobbyFeedGenerator }) => LobbyFeedGenerator.onScoreSubmitted({
                        gameRoomId: roomId,
                        gameName: target.name,
                        username,
                        score,
                        discordUserId: input.canonicalUserId,
                        source: 'vpx',
                        historyId: id,
                        tournamentId: target.tournament_id ?? null,
                    }))
                    .catch(() => {}),
            );
        }

        logInfo(
            `VPX ingest: ${username} ${score} on "${target.name}" ` +
            `(${target.round_no != null ? `round ${target.round_no}` : 'rotation'}, ` +
            `tournament ${target.tournament_id ?? 'none'}, reason=${input.reason ?? 'unknown'}, ` +
            (attemptAccepted
                ? `attempt ${attemptAccepted.attempt.n} of ${attemptAccepted.attempt.of}, `
                : '') +
            `${mode} play, ` +
            (badge
                ? `verdict ${badge.verdict}${badge.reasons.length ? `: ${badge.reasons.join('; ')}` : ''}`
                : `no verdict stored (${input.deviceType === 'desktop' ? 'no evidence' : 'cabinet'})`) +
            ')',
        );
        return {
            status: 'ingested', ...where,
            verdict: badge?.verdict ?? null, reasons: badge?.reasons ?? [],
            globalScoreId: fanned?.globalScoreId ?? null,
            ...(attemptAccepted ? { attempt: attemptAccepted.attempt } : {}),
        };
    }

    /**
     * The board write every landing shares (extracted v2.203.0, W68, so a
     * host's REINSTATE of an over-the-limit play writes exactly the row the
     * ingest would have): the player's board name, the `score_history` row,
     * and the cache flush. `id` is null when the `log` dedup swallowed it
     * (nothing written, nothing flushed).
     */
    static async writeBoardRow(args: {
        canonicalUserId: string;
        target: Pick<CandidateRow, 'id' | 'name' | 'game_room_id' | 'tournament_id'>;
        score: number;
        playedAt: string;
        provenance: WitnessProvenance;
        /** B1 (ADR 0054) - the family this row joins (one play on several Open-play boards); null = none. */
        samePlayOf?: number | null;
    }): Promise<{ id: number | null; username: string }> {
        const { canonicalUserId, target, score, playedAt, provenance } = args;
        const username = await VpxScoreIngestService.resolvePlayerName(canonicalUserId, target.game_room_id);

        const id = await ScoreHistoryService.log({
            gameName: target.name,
            gameRoomId: target.game_room_id,
            gameId: target.id,
            username,
            discordUserId: canonicalUserId,
            score,
            source: 'vpx',
            tournamentId: target.tournament_id ?? null,
            // Provenance is KNOWN here, unlike an iScored sync: the engine is
            // VPX by construction (the record came out of VPX) and the device
            // is whatever kind of machine the Witness that posted it is paired
            // on — the cabinet, or a Windows rig running the Castcade companion
            // (v2.163.0). `provenanceFor` is the ONE mapping for the room
            // write, both Global writes and the exclusion check.
            ...provenance,
            // The launcher's timestamp, not ours — the same discipline the
            // AtGames path follows, and what makes the witness join possible.
            createdAt: playedAt,
            samePlayOf: args.samePlayOf ?? null,
        });
        if (id == null) return { id, username };

        // v2.220.0 (W93) — the best-per-player summary row. `submissions` is
        // what the rotation close reads to crown its winner ("Top scorer
        // (local DB)" in `processSlotMaintenance`), and every manual path
        // writes it; this path never did, so a witness score that topped a
        // rotation board was invisible to the close and the best TYPED score
        // won instead (Krobs 31,269,280 vs Blegger 29,653,970, Weekly Grind -
        // VPXS, 2026-11-04). Same key and columns as the web route's upsert;
        // an existing higher row is kept (the delete path's recompute in
        // `ScoreHistoryService` is the inverse of this write).
        await VpxScoreIngestService.upsertSubmission({
            gameId: target.id, gameRoomId: target.game_room_id, tournamentId: target.tournament_id ?? null,
            canonicalUserId, username, score, playedAt, provenance,
        });

        // The room board is served from `leaderboard_cache`, which has no
        // expiry: the manual submit routes, the per-row delete and the player
        // merge clear it, and until v2.165.0 this path never did. A witness
        // score was therefore on the tournament's scores page at once but off
        // the room page until someone ELSE'S manual submission to the same game
        // flushed the cache (the owner's Tales from the Crypt game, 2026-10-20).
        // The score route already pushes `leaderboard:updated` on `ingested`;
        // the refetch that push triggers re-read the stale cache. Cleared here,
        // before the fan-out and the trail, so no return path after it can skip it.
        const { LeaderboardService } = await import('./LeaderboardService.js');
        await LeaderboardService.invalidate(target.id);
        return { id, username };
    }

    /**
     * v2.220.0 (W93) — write or raise the player's `submissions` row for this
     * game: `<game id>-<board name lower>`, the key every manual submit path
     * uses, so a witness score and a typed score for the same player collapse
     * into one summary row. Only a HIGHER score replaces the stored one.
     * `discord_user_id` is the canonical account (a paired device always has
     * one); `submitted_by_user_id` goes through `normalizeSubmitterUserId`
     * like every other writer. The migration-time backfill
     * (`backfillWitnessSubmissions`) is this same rule in one SQL statement.
     */
    private static async upsertSubmission(args: {
        gameId: string;
        gameRoomId: string | null;
        tournamentId: string | null;
        canonicalUserId: string;
        username: string;
        score: number;
        playedAt: string;
        provenance: WitnessProvenance;
    }): Promise<void> {
        const { normalizeSubmitterUserId } = await import('./SubmissionContextService.js');
        const db = await getDatabase();
        const submissionId = `${args.gameId}-${args.username.toLowerCase()}`;
        await db.run(
            `INSERT INTO submissions (
                id, game_id, discord_user_id, iscored_username, score, photo_url, timestamp,
                submitted_from_room_id, submitted_during_tournament_id, submitted_by_user_id,
                submitted_by_anonymous_name, merged_from_anonymous_identity_id, platform,
                engine, device
             ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
                score = excluded.score,
                timestamp = excluded.timestamp,
                discord_user_id = excluded.discord_user_id,
                iscored_username = excluded.iscored_username,
                submitted_by_user_id = COALESCE(excluded.submitted_by_user_id, submissions.submitted_by_user_id),
                submitted_during_tournament_id = COALESCE(excluded.submitted_during_tournament_id, submissions.submitted_during_tournament_id),
                platform = COALESCE(excluded.platform, submissions.platform),
                engine = COALESCE(NULLIF(excluded.engine, 'unknown'), submissions.engine, 'unknown'),
                device = COALESCE(NULLIF(excluded.device, 'unknown'), submissions.device, 'unknown')
             WHERE excluded.score > submissions.score`,
            submissionId, args.gameId, args.canonicalUserId, args.username, args.score, args.playedAt,
            args.gameRoomId, args.tournamentId, normalizeSubmitterUserId(args.canonicalUserId),
            args.provenance.platform, args.provenance.engine, args.provenance.device,
        );
    }

    /**
     * W68 (v2.203.0) — a host REINSTATES an over-the-limit play
     * (`AttemptService.reinstateAttempt`, which has already decided there is
     * room and flipped the attempt). Lands it on the board the way `landOn`
     * would have had the attempt been within the limit: the suppression check
     * (a play somebody deleted stays deleted), the shared `writeBoardRow`, and
     * the trail row amended so "Where your plays went" reads it as counted.
     * NO Global fan-out — the over-limit play already went to Global; that row
     * is given this room instead (W135.3, `GlobalScoreService.adoptIntoRoom`).
     *
     * `'suppressed'` and `'duplicate'` write nothing; the caller undoes its
     * flip on either.
     */
    static async landReinstated(input: {
        canonicalUserId: string;
        game: { id: string; name: string; gameRoomId: string | null; tournamentId: string };
        score: number;
        endedTs: number;
        tableName: string | null;
        rom: string | null;
        provenance: WitnessProvenance;
        /** The over-limit play's trail row, when found; a fresh one is written otherwise. */
        trailId: number | null;
        /** The Global row the refusal wrote, when it wrote one. */
        globalScoreId: string | null;
        deviceId: string;
    }): Promise<{ status: 'ingested'; scoreHistoryId: number } | { status: 'suppressed' | 'duplicate' }> {
        const score = Math.floor(input.score);
        const playedAt = toSqliteUtc(Math.floor(input.endedTs));
        const canonicalUserId = await IdentityLinkService.resolveCanonical(input.canonicalUserId);
        if (await VpxScoreIngestService.isReinstateSuppressed(canonicalUserId, input.game.name, input.tableName, input.rom, score, playedAt)) {
            return { status: 'suppressed' };
        }
        const { id, username } = await VpxScoreIngestService.writeBoardRow({
            canonicalUserId,
            target: {
                id: input.game.id, name: input.game.name,
                game_room_id: input.game.gameRoomId, tournament_id: input.game.tournamentId,
            },
            score, playedAt, provenance: input.provenance,
        });
        if (id == null) return { status: 'duplicate' };
        if (input.globalScoreId && input.game.gameRoomId) {
            const { GlobalScoreService } = await import('./GlobalScoreService.js');
            await GlobalScoreService.adoptIntoRoom({
                scoreId: input.globalScoreId, gameRoomId: input.game.gameRoomId,
                gameId: input.game.id, tournamentId: input.game.tournamentId, username,
            });
        }

        const reasons = ['reinstated by a host (it was over the attempt limit)'];
        try {
            const db = await getDatabase();
            if (input.trailId != null) {
                await db.run(
                    `UPDATE witness_evidence SET outcome = 'ingested', score_history_id = ?, reasons = ? WHERE id = ?`,
                    id, JSON.stringify(reasons), input.trailId,
                );
            } else {
                const { WitnessEvidenceService } = await import('./WitnessEvidenceService.js');
                const { MidnightService } = await import('./MidnightService.js');
                await WitnessEvidenceService.record({
                    // W123 — nothing of the play is left to check, which is itself the answer on its titles.
                    midnightResult: await MidnightService.resultFor(
                        { rom: input.rom, evidence: null, startedTs: null, endedTs: input.endedTs },
                        { gameId: input.game.id, gameName: input.game.name },
                    ),
                    deviceId: input.deviceId, canonicalUserId, outcome: 'ingested',
                    gameId: input.game.id, tournamentId: input.game.tournamentId, gameRoomId: input.game.gameRoomId,
                    scoreHistoryId: id, reasons,
                    tableName: input.tableName || input.game.name, rom: input.rom, score, playedAt, evidence: null,
                });
            }
        } catch (err) {
            // Best-effort, like `trail`: the score is already on the board.
            logWarn(`VPX reinstate: evidence trail not updated (${err instanceof Error ? err.message : String(err)})`);
        }
        logInfo(
            `VPX reinstate: ${input.canonicalUserId} ${score} on "${input.game.name}" ` +
            `(tournament ${input.game.tournamentId}) → score_history#${id}`,
        );
        return { status: 'ingested', scoreHistoryId: id };
    }

    /**
     * W68 — was this over-the-limit play deleted by somebody (ADR 0024)? The
     * same one predicate the ingest asks, with the names a reinstate still has
     * (the room game's, the launcher's display name, the rom).
     */
    static async isReinstateSuppressed(
        canonicalUserId: string, gameName: string, tableName: string | null, rom: string | null,
        score: number, playedAt: string,
    ): Promise<boolean> {
        const { AutoScoreSuppressionService } = await import('./AutoScoreSuppressionService.js');
        return AutoScoreSuppressionService.isSuppressed({
            source: 'vpx', ownerKey: canonicalUserId,
            gameNames: [gameName, tableName ?? '', rom ?? ''].filter(Boolean),
            score: Math.floor(score), playedAt,
        });
    }

    /** W68 — SQLite UTC shape of a launcher epoch, as the ingest stamps `created_at`/`played_at`. */
    static playedAtOf(endedTs: number): string {
        return toSqliteUtc(Math.floor(endedTs));
    }

    /**
     * Which open game a witness play belongs to (extracted v2.167.0 so the
     * score call AND the attempt call of ADR 0029 share one answer — an
     * attempt and its score can never land on different games).
     *
     * Routing by designation or participation, the VPS game id first then the
     * device's names, the window (the play's END for a score; the START for an
     * attempt, passed in as `endedTs`), the device-exclusion rule, the
     * round-beats-rotation tie-break, and ambiguity is never a guess.
     *
     * `needles` comes back with the catalogue game's names folded in, which is
     * what the Global fall-through and the suppression check key on.
     */
    static async match(input: VpxScoreInput): Promise<VpxMatchResult> {
        const needles = VpxScoreIngestService.deviceKeys(input);
        const routing = input.target ?? { roomId: null, tournamentId: null, globalFallback: true };
        const provenance = VpxScoreIngestService.provenanceFor(input.deviceType, input.playDevice);
        const loaded = await VpxScoreIngestService.loadCandidates(input.canonicalUserId);
        const inScope = loaded.filter(row => VpxScoreIngestService.inScope(row, routing));

        // v2.165.0 — the VPS game id first (the companion resolved the table to
        // a catalogue game; the room's spelling of the name no longer matters),
        // then the device's names exactly as before.
        // v2.193.0 (W12) - no usable VPS id (none sent, or one the catalogue
        // does not know)? A `rom` the ROM map gives to exactly ONE catalogue
        // game stands in for it, the same way: that game's names are tried
        // before the device's. An ambiguous or unknown ROM changes nothing.
        // W110 - between the two, a cabinet's Wizard install folder the
        // manifest maps to a VPS game (`identityFor`).
        const catalogue = await VpxScoreIngestService.identityFor(input);
        // v2.339.0 - a card linked to ANOTHER game of the same name is not this play's.
        const otherTables = await VpxScoreIngestService.otherTables(inScope, catalogue);
        const candidates = inScope.filter(row => !otherTables.has(row.id));
        const byVps = catalogue
            ? candidates.filter(row =>
                (row.global_game_id != null && row.global_game_id === catalogue.id)
                || [...nameKeys([row.name])].some(key => catalogue.keys.has(key)))
            : [];
        let byName = candidates.filter(row => [...nameKeys([row.name])].some(key => needles.has(key)));
        // W137 - a table file's underscores read as spaces, only when the names
        // as sent matched no open game (so nothing that lands today moves).
        if (byName.length === 0 && byVps.length === 0) {
            const folded = VpxScoreIngestService.foldedKeys(input);
            if (folded.size > 0) byName = candidates.filter(row => [...nameKeys([row.name])].some(key => folded.has(key)));
        }
        const matches = (byVps.length > 0 ? byVps : byName)
            .filter(row => VpxScoreIngestService.inWindow(row, input.endedTs))
            .filter(row => !VpxScoreIngestService.engineExcluded(row, provenance.device));
        if (catalogue) {
            // The catalogue's own names join the suppression and Global keys:
            // a delete there was keyed on them.
            for (const key of catalogue.keys) needles.add(key);
        }

        // v2.175.0 (W37, closes W36): only tournaments the player is ALLOWED IN.
        // W140: and, for a private play being posted, only the boards its player
        // chose, while they can still take it.
        const post = input.post;
        const allowed = matches.filter(row => VpxScoreIngestService.allowedIn(row))
            .filter(row => !post || (post.gameIds.includes(row.id) && VpxScoreIngestService.postable(row)));
        if (allowed.length === 0) {
            return {
                kind: 'none', needles, routing, provenance, catalogue,
                // A player posting to Global chose it; there is no miss to explain.
                reason: post ? null : VpxScoreIngestService.missReason(input, loaded, routing, provenance, catalogue, otherTables),
            };
        }
        // v2.175.0 (W37, ADR 0033): the play counts in EVERY tournament it
        // matches — two tournaments running the same table in member rooms each
        // get it. This replaces P9b's "two matches is no_match" and the
        // round-beats-rotation tie-break (which only ever chose ONE of them).
        // Ambiguity survives only INSIDE one tournament (two of its open games
        // match the same play): that tournament is skipped, never guessed at.
        const byTournament = new Map<string, CandidateRow[]>();
        for (const row of allowed) {
            const key = row.tournament_id ?? `game:${row.id}`;
            byTournament.set(key, [...(byTournament.get(key) ?? []), row]);
        }
        const targets: CandidateRow[] = [];
        let ambiguousCount = 0;
        for (const [key, rows] of byTournament) {
            const linked = rows.length > 1 ? VpxScoreIngestService.linkedTo(rows, catalogue) : null;
            if (rows.length === 1) {
                targets.push(rows[0]!);
            } else if (linked) {
                // W137 (Castcade F22) - two open games of one tournament match
                // by name, and exactly one is linked to the catalogue game the
                // desktop's own `vps_game` names (a game only one approved row
                // holds): that one is the table.
                targets.push(linked);
            } else {
                ambiguousCount += rows.length;
                logWarn(
                    `VPX ingest: "${input.tableName}" matched ${rows.length} open games in tournament ${key} ` +
                    `for ${input.canonicalUserId} — skipping that tournament instead of guessing`,
                );
            }
        }
        if (targets.length === 0) {
            return { kind: 'ambiguous', count: ambiguousCount, needles, routing, provenance, catalogue };
        }
        // Event rounds first (their window is the more specific claim), then
        // rotation games; the first is what a single-answer caller reports.
        targets.sort((a, b) => Number(b.round_no != null) - Number(a.round_no != null));
        const target = targets[0]!;
        const where = {
            gameId: target.id, gameName: target.name,
            gameRoomId: target.game_room_id, tournamentId: target.tournament_id,
        };
        return { kind: 'target', target, where, targets, needles, routing, provenance, catalogue };
    }

    /**
     * v2.339.0 (owner 2026-12-26) - the cards that share the play's NAME but are
     * linked to a different machine: "Batman" linked to Stern 2008 while the
     * cabinet played Data East 1991. Keyed by `games.id`, with that machine's
     * label for `missReason`. Such a card is not a match for the play, which
     * goes on to the player's other tournaments or Global and uses no attempt.
     *
     * Only when both sides are certain; anything less lands by name as before:
     *  - the play: a `vps_game` one approved row holds, a Wizard folder, or a
     *    ROM the map gives to one game (`identityFor`);
     *  - the card: linked by a person or the one chain. An unlinked card is
     *    never refused;
     *  - the two rows are different VPS games (ADR 0053), and not the same
     *    maker and year (a Pro and an LE are one machine to a tournament);
     *  - the card's name IS one of the play's game's names. A device name that
     *    matches while the identity's names do not (a retheme on another
     *    game's ROM) is left alone.
     */
    private static async otherTables(
        rows: CandidateRow[], catalogue: VpxMatchResult['catalogue'],
    ): Promise<Map<string, string>> {
        const out = new Map<string, string>();
        if (!catalogue || (catalogue.via === 'vps_game' && !catalogue.unique)) return out;
        const suspects = rows.filter(row => row.global_game_id != null && row.global_game_id !== catalogue.id
            && [...nameKeys([row.name])].some(key => catalogue.keys.has(key)));
        if (suspects.length === 0) return out;
        const ids = [...new Set([catalogue.id, ...suspects.map(row => row.global_game_id!)])];
        const db = await getDatabase();
        const facts = new Map((await db.all<Array<{ id: string; name: string; vps_id: string | null; manufacturer: string | null; year: number | null }>>(
            `SELECT id, name, vps_id, manufacturer, year FROM global_games
              WHERE status = 'approved' AND id IN (${ids.map(() => '?').join(',')})`,
            ...ids,
        )).map(row => [row.id, row]));
        const played = facts.get(catalogue.id);
        if (!played?.vps_id) return out;
        const maker = (m: string | null) => (m ?? '').trim().toLowerCase();
        for (const row of suspects) {
            const card = facts.get(row.global_game_id!);
            if (!card?.vps_id || card.vps_id === played.vps_id) continue;
            if (maker(card.manufacturer) === maker(played.manufacturer) && card.year === played.year) continue;
            const label = formatDisambiguation({ manufacturer: card.manufacturer, year: card.year });
            out.set(row.id, label && !card.name.includes(label) ? `${card.name} (${label})` : card.name);
        }
        return out;
    }

    /**
     * W137 - the ONE of `rows` whose `global_game_id` is the catalogue game a
     * desktop's `vps_game` names, when that id is held by exactly one approved
     * row and exactly one of `rows` is linked to it; else null (the tie stays).
     */
    private static linkedTo(
        rows: CandidateRow[], catalogue: VpxMatchResult['catalogue'],
    ): CandidateRow | null {
        if (!catalogue || catalogue.via !== 'vps_game' || !catalogue.unique) return null;
        const linked = rows.filter(row => row.global_game_id != null && row.global_game_id === catalogue.id);
        return linked.length === 1 ? linked[0]! : null;
    }

    /**
     * W140 (ADR 0052) - can this board take a private play NOW? The other
     * filters ask about when the game was PLAYED; posting also needs the table
     * still up: an event's earlier round matches a game played in it until the
     * whole event ends. And never Limited attempts (a Nowhere game used no
     * attempt, so the best of any number could be posted) or Sanctioned: the
     * tournaments closed to every other after-the-fact choice by a player
     * (`isSelfCorrectionLocked`: corrections, moved plays).
     */
    private static postable(row: CandidateRow, atSec: number = Math.floor(Date.now() / 1000)): boolean {
        return VpxScoreIngestService.openNow(row, atSec) && !isSelfCorrectionLocked(row);
    }

    private static openNow(row: CandidateRow, atSec: number): boolean {
        return row.status === 'ACTIVE' && VpxScoreIngestService.inWindow(row, atSec);
    }

    /** W140 - where a private play could be posted now, by the ingest's own matching. Writes nothing. */
    static async postOptions(input: Omit<VpxScoreInput, 'target' | 'post'>): Promise<{ boards: PostBoard[]; locked: string[] }> {
        const matched = await VpxScoreIngestService.match({
            ...input, post: null,
            target: { roomId: null, tournamentId: null, globalOnly: false, globalFallback: true },
        });
        if (matched.kind !== 'target') return { boards: [], locked: [] };
        const now = Math.floor(Date.now() / 1000);
        const open = matched.targets.filter(row => VpxScoreIngestService.openNow(row, now));
        return {
            boards: open.filter(row => VpxScoreIngestService.postable(row, now)).map(row => ({
                gameId: row.id, gameName: row.name, tournamentName: row.tournament_name ?? null,
                roundNo: row.round_no ?? null, roomId: row.game_room_id, roomName: row.room_name ?? null,
            })),
            locked: open.filter(row => !VpxScoreIngestService.postable(row, now))
                .map(row => row.tournament_name ?? row.name),
        };
    }

    /**
     * W27 (ADR 0033 §5) — why a play counts in NO tournament, in words a player
     * can act on. Walks the same filters as `match`, in the same order (the
     * device target, the linked table, the window, the tournament's device rules, entry), over the
     * open games whose NAME matched, and names the furthest one any of them
     * reached: that is the step the player missed. Null when no open game of
     * that name is open to the player at all — ordinary play at home, where
     * "no open game matched" is the whole story.
     */
    private static missReason(
        input: VpxScoreInput, loaded: CandidateRow[],
        routing: VpxMatchResult['routing'], provenance: WitnessProvenance,
        catalogue: VpxMatchResult['catalogue'], otherTables: Map<string, string>,
    ): string | null {
        const needles = VpxScoreIngestService.deviceKeys(input);
        const byVps = catalogue
            ? loaded.filter(row =>
                (row.global_game_id != null && row.global_game_id === catalogue.id)
                || [...nameKeys([row.name])].some(key => catalogue.keys.has(key)))
            : [];
        let named = byVps.length > 0
            ? byVps
            : loaded.filter(row => [...nameKeys([row.name])].some(key => needles.has(key)));
        if (named.length === 0) {
            const folded = VpxScoreIngestService.foldedKeys(input);
            if (folded.size > 0) named = loaded.filter(row => [...nameKeys([row.name])].some(key => folded.has(key)));
        }
        if (named.length === 0) return null;

        const label = (row: CandidateRow): string => {
            const t = `"${row.tournament_name ?? row.name}"${row.round_no != null ? ` round ${row.round_no}` : ''}`;
            return row.room_name ? `${t} in ${row.room_name}` : t;
        };

        const scoped = named.filter(row => VpxScoreIngestService.inScope(row, routing));
        if (scoped.length === 0) {
            const to = routing.nowhere ? 'nowhere'
                : routing.tournamentId ? 'one other tournament'
                : routing.roomId ? 'one other room'
                : routing.globalOnly ? 'the Global Scoreboard only'
                : 'All my rooms';
            return `your device is set to send to ${to}, so it did not count in ${label(named[0]!)}`;
        }

        const same = scoped.filter(row => !otherTables.has(row.id));
        if (same.length === 0) {
            const row = scoped[0]!;
            return `${label(row)} is playing ${otherTables.get(row.id)}, a different table with the same name`;
        }

        const timed = same.filter(row => VpxScoreIngestService.inWindow(row, input.endedTs));
        if (timed.length === 0) {
            const row = same[0]!;
            if (row.round_no != null) {
                const start = epochOf(row.scheduled_start_at);
                return start != null && input.endedTs < start
                    ? `played before ${label(row)} opened`
                    : `played after ${label(row)} closed`;
            }
            return `played before "${row.name}" went up in ${label(row)}`;
        }

        const devices = timed.filter(row => !VpxScoreIngestService.engineExcluded(row, provenance.device));
        if (devices.length === 0) {
            const device = provenance.device === 'atgames' ? 'AtGames cabinet'
                : provenance.device === 'vr_headset' ? 'VR headset' : 'PC';
            return `${label(timed[0]!)} does not accept ${device} scores`;
        }

        const row = devices[0]!;
        switch (entryRefusal({
            format: row.format === 'event' ? 'event' : 'rotation',
            roomless: row.game_room_id == null,
            checkinRequired: row.checkin_required === 1,
            isMember: row.is_member === 1,
            isParticipant: row.is_participant === 1,
            entryMode: normalizeEntryMode(row.entry_mode),
            onRoster: row.on_roster === 1,
        })) {
            case 'not_checked_in': return `you are not checked in to ${label(row)}`;
            case 'not_on_roster': return `${label(row)} is invite-only and you are not on its roster`;
            case 'not_joined': return `you have not joined ${label(row)}`;
            case 'not_member': return `you are not a member of ${row.room_name ?? 'that room'}`;
            default: return null;
        }
    }

    /**
     * v2.166.2 — the verdict the trail stores for a score that LANDED (Open
     * play, or a Sanctioned pass). `evaluateSanctioned` judged the score and
     * the Sanctioned gate has already acted on that judgement; this decides
     * whether it is also a BADGE anyone should see on the board.
     *
     * - **A cabinet never gets one.** It sends no evidence today, and whatever
     *   a later cabinet build sends (table / script / ROM / engine hashes, the
     *   VPS ids) is for a cabinet evidence profile that does not exist yet.
     *   Running a cabinet's partial evidence through the DESKTOP rules would
     *   fail "settings were not reported" and "builds were not reported" and
     *   paint every cabinet score Flagged. Owner ruling 2026-10-21: store what
     *   it sent, verdict NULL, no chip. (In Sanctioned play the gate still
     *   refuses it as `no_match`, and THAT trail row keeps its flagged verdict
     *   so the runner's review says what was held out and why.)
     * - **A desktop with no evidence** (a Castcade older than 0.2.5) gets none
     *   either. "No evidence" is an absence of badge, never a badge of absence
     *   — `admin-ui/src/lib/integrityBadge.ts` said so from the start; until
     *   v2.166.2 the ingest stored `flagged: no evidence` and the board drew it.
     * - **Open play with no rule left to judge** (W124: the runner unticked them
     *   all) gets none: "Conditions verified" would claim a check nobody made.
     * - A desktop WITH evidence keeps the verdict as before: `pass` is the
     *   Sanctioned / Conditions-verified badge, `flagged` in Open play is the
     *   badge that says what was measured.
     */
    private static badgeVerdict(input: VpxScoreInput, verdict: Verdict, mode: IntegrityMode): Verdict | null {
        if (input.deviceType !== 'desktop') return null;
        if (!integrityEvidenceOf(input.evidence)) return null;
        if (mode === 'open' && !anyRuleJudged(verdict)) return null;
        return verdict;
    }

    /**
     * v2.167.1 — how recent a play (or a Global write) must be for a repeat of
     * it to be answered as the original was. Two minutes covers the companion
     * re-sending a live score and the cabinet's 60 s send retry (1.0.4); a
     * cabinet replaying days of score files on restart or re-pair stays
     * `duplicate`, which its contract treats the same way.
     */
    static readonly REPEAT_WINDOW_SEC = 120;

    /**
     * The `score_history` row this exact play already wrote to this board, if
     * the play ended inside `REPEAT_WINDOW_SEC`: same game row, same room,
     * same tournament stamp, same player, same score, witness source, and the
     * launcher's own end time as `created_at` (which is what makes it the
     * SAME play rather than the same score again later). Keyed on the row the
     * dedup saw, not on the trail, because in the concurrent case the first
     * run's trail is written after its row — the row is the only thing the
     * repeat can be sure already exists.
     */
    private static async landedRepeat(
        input: VpxScoreInput, target: CandidateRow, score: number, playedAt: string,
    ): Promise<{ id: number; root: number } | null> {
        if (Date.now() / 1000 - input.endedTs > VpxScoreIngestService.REPEAT_WINDOW_SEC) return null;
        const db = await getDatabase();
        const row = await db.get<{ id: number; root: number }>(
            `SELECT id, COALESCE(same_play_of, id) AS root FROM score_history
              WHERE game_id = ? AND game_room_id IS ? AND submitted_during_tournament_id IS ?
                AND discord_user_id = ? AND score = ? AND source = 'vpx' AND created_at = ?
              LIMIT 1`,
            target.id, target.game_room_id, target.tournament_id ?? null,
            input.canonicalUserId, score, playedAt,
        );
        return row ?? null;
    }

    /** v2.167.1 — true when an ISO / SQLite UTC stamp is inside `REPEAT_WINDOW_SEC` of now. */
    private static withinRepeatWindow(stamp: string | null | undefined): boolean {
        if (!stamp) return false;
        const iso = /[zZ]$|[+-]\d\d:?\d\d$/.test(stamp) ? stamp : stamp.replace(' ', 'T') + 'Z';
        const ms = Date.parse(iso);
        if (!Number.isFinite(ms)) return false;
        return Date.now() - ms <= VpxScoreIngestService.REPEAT_WINDOW_SEC * 1000;
    }

    /** W123 — the start time the device itself sent, or null when it sent none. */
    private static deviceStart(input: VpxScoreInput): number | null {
        return input.deviceStartedTs !== undefined ? input.deviceStartedTs : input.startedTs;
    }

    /**
     * W123 — the midnight rule's answer for this play on one destination
     * (`MidnightService`, `src/utils/midnightRule.ts`); null = not one of its
     * titles. Reads the device's own times and the identity `match` uses. A
     * failed lookup is null too: it must never cost the score or its trail row.
     */
    private static async midnightResult(
        input: VpxScoreInput, where: { gameId?: string | null; gameName?: string | null },
    ): Promise<MidnightResult | null> {
        try {
            const { MidnightService } = await import('./MidnightService.js');
            return await MidnightService.resultFor({
                rom: input.rom ?? null, evidence: input.evidence ?? null,
                startedTs: VpxScoreIngestService.deviceStart(input), endedTs: input.endedTs,
            }, {
                gameId: where.gameId ?? null, gameName: where.gameName ?? null,
                identity: async () => (await VpxScoreIngestService.identityFor(input))?.keys ?? [],
            });
        } catch (err) {
            logWarn(`VPX ingest: midnight rule not evaluated (${err instanceof Error ? err.message : String(err)})`);
            return null;
        }
    }

    /**
     * W123.2 (ADR 0050) — why this tournament's board refuses this play as a
     * midnight game, or null when it does not (the box is off, or the game is
     * not one, or it could not be checked). Shared with a move's preview, so
     * the preview can never promise a board the landing would refuse.
     */
    static async midnightRefusal(
        input: VpxScoreInput, target: Pick<CandidateRow, 'id' | 'name' | 'refuse_midnight'>,
    ): Promise<string | null> {
        if (target.refuse_midnight !== 1) return null;
        const result = await VpxScoreIngestService.midnightResult(input, { gameId: target.id, gameName: target.name });
        return isMidnightGame(result) ? MIDNIGHT_REFUSAL_TEXT[result] : null;
    }

    /**
     * G14 (ADR 0037) - the activity row for one ingest outcome, written beside
     * its evidence trail row (every outcome passes through `trail`). A play
     * inside a room's tournament is that room's row; one that went to Global
     * or matched nothing is room-less (super-admin only, ADR 0037 §5).
     * Refusals and unmatched plays are problems. Never throws.
     */
    private static activity(
        input: VpxScoreInput, score: number, playedAt: string,
        extra: {
            outcome: string; gameId?: string | null; tournamentId?: string | null; gameRoomId?: string | null;
            gameName?: string; verdict?: Verdict | null; reasons?: string[]; midnightOnly?: boolean; globalPrivate?: boolean;
            familyNote?: string | null;
        },
    ): void {
        // Owner ruling 2026-11-07: a repeat writes no row (its landing row already exists).
        if (extra.outcome === 'duplicate' || extra.outcome === 'global_duplicate') return;
        const reasons = extra.reasons && extra.reasons.length > 0 ? extra.reasons : (extra.verdict?.reasons ?? []);
        const where = extra.gameName ?? input.tableName;
        const fmt = Math.floor(score).toLocaleString('en-US');
        const why = reasons.length > 0 ? `: ${reasons.join('; ')}` : '';
        const SUMMARY: Record<string, string> = {
            ingested: `Score ${fmt} landed on ${where}`,
            attempt_refused: `Score ${fmt} on ${where} refused by Limited attempts${why}`,
            not_sanctioned: `Score ${fmt} on ${where} refused by Sanctioned play${why}`,
            suppressed: `Score ${fmt} on ${where} ignored - the player deleted this play`,
            global: extra.globalPrivate
                ? `Score ${fmt} on ${input.tableName} saved privately (its player shares no scores to the Global Scoreboard)${why}`
                : `Score ${fmt} on ${input.tableName} went to the Global Scoreboard${why}`,
            no_match: `Score ${fmt} on ${input.tableName} matched no open game${why}`,
            invalid: `Score on ${input.tableName} was invalid${why}`,
        };
        // W126 — a practice game is what the player asked for, not a refusal:
        // its own sentence, and never a problem row.
        const isPractice = extra.outcome === 'attempt_refused' && reasons.includes('practice');
        if (isPractice) SUMMARY.attempt_refused = `Practice game on ${where}: score ${fmt} used no attempt and did not count`;
        // W123.2 — refused by the midnight box alone: Sanctioned play had no part in it.
        const isMidnight = extra.outcome === 'not_sanctioned' && extra.midnightOnly === true;
        if (isMidnight) SUMMARY.not_sanctioned = `Score ${fmt} on ${where} kept off the board${why}`;
        const problem = !isPractice && (['attempt_refused', 'not_sanctioned', 'no_match', 'invalid'].includes(extra.outcome)
            || (extra.outcome === 'global' && reasons.length > 0));
        const roomId = extra.gameRoomId ?? null;
        const isRoomRow = !!roomId && ['ingested', 'attempt_refused', 'not_sanctioned', 'suppressed'].includes(extra.outcome);
        void ActivityLogService.record({
            roomId: isRoomRow ? roomId : null,
            category: 'score',
            eventType: isPractice ? 'witness_practice' : isMidnight ? 'witness_midnight_refused' : `witness_${extra.outcome}`,
            severity: problem ? 'problem' : 'info',
            userId: input.canonicalUserId,
            deviceId: input.deviceId ?? null,
            tournamentId: isRoomRow ? extra.tournamentId ?? null : null,
            gameId: isRoomRow ? extra.gameId ?? null : null,
            gameName: extra.gameName ?? null,
            tableName: input.tableName,
            source: 'vpx',
            score,
            summary: (SUMMARY[extra.outcome] ?? `Score ${fmt} on ${input.tableName}: ${extra.outcome}${why}`)
                + (extra.familyNote ? ` (${extra.familyNote})` : ''),
            details: {
                ...(extra.familyNote ? { familyNote: extra.familyNote } : {}),
                reasons, playedAt, rom: input.rom ?? null,
                deviceType: input.deviceType === 'desktop' ? 'desktop' : 'atgames',
                verdict: extra.verdict?.verdict ?? null,
            },
        });
    }

    /**
     * The evidence trail (v2.165.0, ADR 0027): one row per witness score the
     * ingest saw, every outcome, both modes. Best-effort by construction — a
     * failure here must never cost the score, which is already decided.
     */
    private static async trail(
        input: VpxScoreInput, score: number, playedAt: string,
        extra: {
            outcome: import('./WitnessEvidenceService.js').IngestOutcome;
            gameId?: string | null; tournamentId?: string | null; gameRoomId?: string | null;
            gameName?: string;
            integrityMode?: IntegrityMode | null; verdict?: Verdict | null;
            scoreHistoryId?: number | null; globalScoreId?: string | null;
            /** v2.167.0 — stored reasons when there is no verdict (an attempt refusal's machine reason). */
            reasons?: string[];
            /** W123.2 — a `not_sanctioned` row the midnight box alone refused (for the activity row's words). */
            midnightOnly?: boolean;
            /** W107 — the Global row is private (for the activity row's words). */
            globalPrivate?: boolean;
            /** B1 - why a play on several boards was not linked as one play (for the activity row). */
            familyNote?: string | null;
        },
    ): Promise<void> {
        // W140 - the trail is read by others (a shared device's players, a
        // runner): a private play reaches it only by being posted. The one place
        // every outcome passes through, so no path can forget.
        if (input.post && !POST_LANDED.has(extra.outcome)) return;
        VpxScoreIngestService.activity(input, score, playedAt, extra);
        if (!input.deviceId) return;
        VpxScoreIngestService.trailed.add(input);
        try {
            const { WitnessEvidenceService } = await import('./WitnessEvidenceService.js');
            await WitnessEvidenceService.record({
                deviceId: input.deviceId,
                canonicalUserId: input.canonicalUserId,
                outcome: extra.outcome,
                gameId: extra.gameId ?? null,
                tournamentId: extra.tournamentId ?? null,
                gameRoomId: extra.gameRoomId ?? null,
                scoreHistoryId: extra.scoreHistoryId ?? null,
                globalScoreId: extra.globalScoreId ?? null,
                integrityMode: extra.integrityMode ?? null,
                verdict: extra.verdict ?? null,
                ...(extra.reasons ? { reasons: extra.reasons } : {}),
                tableName: input.tableName,
                rom: input.rom ?? null,
                score,
                playedAt,
                evidence: input.evidence ?? null,
                deviceStartedTs: VpxScoreIngestService.deviceStart(input),
                midnightResult: await VpxScoreIngestService.midnightResult(input, extra),
                ballPoints: input.ballPoints ?? null,
                quit: input.quit ?? null,
                signature: VpxScoreIngestService.signatures.get(input) ?? null,
                attribution: input.attribution ?? null,
                movedFromMoveId: input.move?.id ?? null,
            });
        } catch (err) {
            logWarn(`VPX ingest: evidence trail not written (${err instanceof Error ? err.message : String(err)})`);
        }
        // B32.3 - a score this report has just put on the Global Scoreboard, now
        // that its evidence is written: its player hears, once, if it fails the
        // Arcaid standard. A repeat of an older score is not an arrival.
        if (extra.globalScoreId && !extra.outcome.endsWith('duplicate')) {
            const scoreId = extra.globalScoreId;
            trackBackground(import('./StandingsAppealService.js')
                .then(({ StandingsAppealService }) => StandingsAppealService.onScoreArrived(scoreId)).catch(() => {}));
        }
    }

    /**
     * The catalogue game a VPS id names, with the match keys of its names
     * (`name` and `display_name`), or null when the catalogue has no such
     * game. One indexed lookup (`idx_global_games_vps`).
     */
    private static async catalogueGame(vpsGameId: string): Promise<{ id: string; keys: Set<string>; unique: boolean } | null> {
        const db = await getDatabase();
        // W137: up to two rows, so `unique` says whether the id names ONE game.
        const found = await db.all<Array<{ id: string; name: string; display_name: string | null }>>(
            `SELECT id, name, display_name FROM global_games WHERE vps_id = ? AND status = 'approved' ORDER BY id LIMIT 2`,
            vpsGameId,
        );
        const row = found[0];
        if (!row) return null;
        return { id: row.id, keys: nameKeys([row.name, row.display_name ?? '']), unique: found.length === 1 };
    }

    /**
     * v2.193.0 (W12) - the catalogue game a PinMAME ROM id names through
     * `global_game_roms` (VPS `romFiles`), in the SAME shape as
     * `catalogueGame`, or null when the map does not know the ROM or lists it
     * under more than one game (never a guess). It only ADDS that game's own
     * names; a room game whose name is not that game's still does not match.
     */
    private static async catalogueGameForRom(rom: string | null | undefined): Promise<{ id: string; keys: Set<string> } | null> {
        const { GlobalGameRomService } = await import('./GlobalGameRomService.js');
        const row = await GlobalGameRomService.gameForRom(rom);
        if (!row) return null;
        return { id: row.id, keys: nameKeys([row.name, row.display_name ?? '']) };
    }

    /**
     * W110 (v2.255.0) - the catalogue game a CABINET's install folder names
     * through the Wizard manifest (`wizard_table_slugs`: `vpx-jamesbond007` ->
     * VPS game `bwggWE8UrF` -> its approved row), in the SAME shape as
     * `catalogueGame`. Null for a desktop (Castcade sends the ROM's catalogue
     * name as its `slug`, never a Wizard folder), for a folder the manifest
     * never listed (a hand-installed table), before the first Wizard sync
     * fills the map, and when two approved rows share the VPS id.
     */
    private static async catalogueGameForSlug(input: VpxScoreInput): Promise<{ id: string; keys: Set<string> } | null> {
        if (input.deviceType === 'desktop') return null;
        const { GlobalGameSlugService } = await import('./GlobalGameSlugService.js');
        const row = await GlobalGameSlugService.gameForSlug(input.slug);
        if (!row) return null;
        return { id: row.id, keys: nameKeys([row.name, row.display_name ?? '']) };
    }

    /**
     * The catalogue game a play IS, before any name is read, strongest
     * evidence first: a desktop's `vps_game` (the companion resolved the
     * table), then (W110) a cabinet's Wizard install folder (LU's manifest
     * names its VPS game), then a `rom` the ROM map gives to exactly one game.
     * Null when none of them resolves, and the names decide as before.
     *
     * `match` / `missReason` try this game's names (and any
     * `games.global_game_id` pointing at it) before the device's. On the
     * Global path a folder's game is the landing itself (`recordGlobalInner`),
     * and so is a desktop's `vps_game` when exactly one approved row holds that
     * id (W137, `unique`); with two rows or none the names decide as before.
     * In `match`, a unique `vps_game` row also breaks a tie between two open
     * games of one tournament, when exactly one of them is linked to it.
     * It is MATCHING only: none of it is evidence, so `evaluateSanctioned`,
     * the Sanctioned gate and `badgeVerdict` never see it.
     */
    private static async identityFor(input: VpxScoreInput): Promise<{ id: string; keys: Set<string>; via: 'vps_game' | 'wizard_slug' | 'rom'; unique?: boolean } | null> {
        const vps = input.evidence?.vpsGame ? await VpxScoreIngestService.catalogueGame(input.evidence.vpsGame) : null;
        if (vps) return { ...vps, via: 'vps_game' };
        const folder = await VpxScoreIngestService.catalogueGameForSlug(input);
        if (folder) return { ...folder, via: 'wizard_slug' };
        const rom = await VpxScoreIngestService.catalogueGameForRom(input.rom);
        return rom ? { ...rom, via: 'rom' } : null;
    }

    /**
     * The fallback destination: the player's own Global Scoreboard record.
     *
     * ## Why this is allowed to exist at all
     *
     * ADR 0016 P2 bars iScored-SYNCED scores from the Global Scoreboard, and
     * that rule is untouched — it exists because a synced score's provenance is
     * unknowable, so it would pollute engine-comparable boards. A witness score
     * is the opposite case: engine and device are known exactly (it came out of
     * the VPX launcher on a cabinet paired to this account), the identity is a
     * real linked account, and the evidence behind it is stronger than the photo
     * a manual global submit requires. So it qualifies on the merits the ADR
     * actually names.
     *
     * ## The one hard constraint
     *
     * `global_scores.global_game_id` is NOT NULL and references the catalogue.
     * A table that is not in `global_games` therefore CANNOT be recorded
     * globally — there is nothing to attach it to. That is reported honestly
     * (`no_match` with a reason) rather than papered over by inventing a
     * catalogue row from a launcher's free-text name.
     */
    private static async recordGlobal(
        input: VpxScoreInput, score: number, needles: Set<string>,
        opts: { trail?: boolean; notCounted?: string | null } = {},
    ): Promise<VpxIngestResult> {
        const inner = await VpxScoreIngestService.recordGlobalInner(input, score, needles);
        // W27 (ADR 0033 §5) — a play that matched an open tournament game but
        // could not count there says why, beside wherever it went instead.
        const result: VpxIngestResult = opts.notCounted ? { ...inner, notCounted: opts.notCounted } : inner;
        if (opts.trail !== false) {
            await VpxScoreIngestService.trail(input, score, toSqliteUtc(Math.floor(input.endedTs)), {
                outcome: result.status === 'global' || result.status === 'global_duplicate' || result.status === 'suppressed'
                    ? result.status : 'no_match',
                gameName: result.gameName,
                // A repeat names the row that already held the score, so the
                // player's list can say whether that row is private (W107).
                globalScoreId: result.globalScoreId ?? result.duplicateOfId ?? null,
                globalPrivate: result.globalPrivate,
                // W29 — why it did not land ("not in the Arcaid catalogue", "matches 2 catalogue games: A, B", …);
                // W27 — why it did not count in the tournament it matched, first.
                ...((result.notCounted || result.reason)
                    ? { reasons: [result.notCounted, result.reason].filter((r): r is string => !!r) }
                    : {}),
            });
        }
        return result;
    }

    private static async recordGlobalInner(
        input: VpxScoreInput, score: number, needles: Set<string>,
    ): Promise<VpxIngestResult> {
        const db = await getDatabase();
        const rows = await db.all<Array<{ id: string; name: string; manufacturer: string | null; year: number | null }>>(
            `SELECT id, name, manufacturer, year FROM global_games WHERE status = 'approved'`,
        );
        // W110 - a cabinet's Wizard install folder that LU's manifest maps to
        // a VPS game the catalogue holds IS the table: that row is the one
        // candidate, whatever the names would tie with or land on ("James
        // Bond 007 (Original 2022)" against the 1980 Gottlieb, "Ali" against
        // "Ali (JP's)"). Only when it outranks every other identity, exactly
        // as in `match`.
        // W137 (Castcade F22) - a desktop's own `vps_game` is the landing too,
        // but only when EXACTLY ONE approved row holds that id: with two the
        // catalogue itself does not say which, and the names decide as before.
        const identity = await VpxScoreIngestService.identityFor(input);
        const folder = identity?.via === 'wizard_slug'
            || (identity?.via === 'vps_game' && identity.unique === true) ? identity : null;
        let candidates = folder
            ? rows.filter(row => row.id === folder.id)
            : rows.filter(row => [...nameKeys([row.name])].some(key => needles.has(key)));
        // W137 (Castcade F42) - nothing under the names as sent: the table
        // file's underscores read as spaces ("pulp_fiction" -> "Pulp Fiction").
        if (!folder && candidates.length === 0) {
            const folded = VpxScoreIngestService.foldedKeys(input);
            if (folded.size > 0) candidates = rows.filter(row => [...nameKeys([row.name])].some(key => folded.has(key)));
        }

        // The session journal's name carries the manufacturer and year in a
        // parenthetical ("Bad Cats (Williams 1989)") — exactly what tells
        // two same-named machines apart. Use it when it is there.
        const hint = /\(([^)]*?)(\d{4})\)/.exec(input.tableName || '');
        if (candidates.length > 1) {
            if (hint) {
                const maker = hint[1]!.trim().toLowerCase();
                const year = Number(hint[2]);
                const narrowed = candidates.filter(row =>
                    (!maker || (row.manufacturer ?? '').toLowerCase().includes(maker))
                    && (!year || row.year === year));
                if (narrowed.length > 0) candidates = narrowed;
            }
        }
        if (candidates.length > 1) {
            // v2.158.0 — the launcher's DISPLAY name is the authority; `rom`
            // and the folder slug are fallbacks for when it is not what the
            // catalogue calls the game, not peers of it. Two 09-30 losses
            // (SPRINT_STATUS #150): "Scooby-Doo! (Original 2022)" matched both
            // "Scooby-Doo!" and "Scooby Doo" because the SLUG squashes to
            // either, and "Halloween (Original 2023)" matched "Halloween
            // (Original, 2023)" AND "Halloween MM Edition" through the rom.
            // Prefer the one row whose normalised name equals the display
            // name's — the NORMAL form only, never the squashed one, which is
            // exactly what blurred the two Scooby rows together. Still two
            // (true duplicates)? Give up as before: a merge is the fix, not a
            // guess here.
            const journal = normalizeGameName(input.tableName || '');
            // W137 - the same name with its underscores read as spaces equals
            // a row too ("pulp_fiction" ties exactly as "pulp fiction" does).
            const foldedName = foldedTableName(input.tableName, input.rom);
            const journals = new Set([journal, ...(foldedName ? [normalizeGameName(foldedName)] : [])].filter(Boolean));
            if (journal) {
                let exact = candidates.filter(row => journals.has(normalizeGameName(row.name)));
                // W114 — a display name in library sort form ("Spider-Man,
                // JP's") names no row as written; its front form ("JP's
                // Spider-Man") is the same name. Tried only when the name as
                // written equals no row, so every tie this tier broke before
                // breaks the same way.
                const front = displayFrontKey(input.tableName);
                if (exact.length === 0 && front) {
                    exact = candidates.filter(row => normalizeGameName(row.name) === front);
                }
                if (exact.length === 1) candidates = exact;
            }
        }
        const hintYear = hint ? Number(hint[2]) : 0;
        if (candidates.length > 1 && hintYear) {
            // A tie the display name had no part in is not a tie. "TRON Classic
            // Neon (Original 2024)" lives in a folder called `vpx-tronclassic`,
            // so the SLUG matched "TRON Classic" (2018) and "Tron Classic"
            // (2022) and the play was refused as "matches 2 catalogue games" —
            // neither of them the table, which the catalogue held under another
            // name (2026-11-17). When EVERY row still standing was reached only
            // through a fallback name (slug, rom, the ROM map) and carries a
            // year other than the one the launcher printed, none of them is
            // this table: say it is not in the catalogue.
            //
            // Deliberately narrow. It only relabels a refusal, never turns a
            // landing into a miss or a tie into a landing: a single candidate
            // never reaches here, a row with no year is not contradicted, and
            // the row a desktop's `vps_game` named is never contradicted (its
            // identity did not come from a name at all).
            const displayKeys = nameKeys([input.tableName]);
            for (const key of VpxScoreIngestService.foldedKeys(input)) displayKeys.add(key);
            // W114 — a row the display name reached through its front form
            // was reached by the display name, not a fallback.
            const front = displayFrontKey(input.tableName);
            if (front) displayKeys.add(front);
            const named = input.evidence?.vpsGame
                ? await VpxScoreIngestService.catalogueGame(input.evidence.vpsGame)
                : null;
            const contradicted = (row: { id: string; name: string; year: number | null }) =>
                row.id !== named?.id
                && row.year != null && row.year !== hintYear
                && ![...nameKeys([row.name])].some(key => displayKeys.has(key));
            if (candidates.every(contradicted)) candidates = [];
        }
        if (candidates.length !== 1) {
            return {
                status: 'no_match',
                reason: candidates.length === 0
                    ? `"${input.tableName}" is not in the Arcaid catalogue`
                    : `"${input.tableName}" matches ${candidates.length} catalogue games: ${describeTie(candidates)}`,
            };
        }
        const game = candidates[0]!;

        // The catalogue name is what a Global Scoreboard delete keyed its
        // tombstone on, and what a room delete keyed it on when the room used
        // the catalogue's name — the device's own names may not normalise to it
        // (a launcher slug has no spaces).
        if (await VpxScoreIngestService.isSuppressedPlay(
            input, score, [...VpxScoreIngestService.deviceNames(input), game.name],
            toSqliteUtc(Math.floor(input.endedTs)),
        )) {
            return { status: 'suppressed', reason: 'the player deleted this score', gameName: game.name };
        }

        const username = await VpxScoreIngestService.resolvePlayerName(input.canonicalUserId, null);

        // v2.156.0 (ADR 0024) — a SOFT-DELETED row for this player, game and
        // score is itself the record that this score was removed, whatever
        // wrote it, so the cabinet must not re-post it. This covers the
        // cabinet rows written with a NULL source before v2.156.0 (which get
        // no tombstone on delete) without guessing at a backfill. An admin
        // restore clears `deleted_at`, after which the duplicate check below
        // applies as normal.
        const removed = await db.get<{ id: string }>(
            `SELECT id FROM global_scores
              WHERE global_game_id = ? AND player_id IN ${LOGINS_OF_SQL} AND score = ? AND deleted_at IS NOT NULL
              LIMIT 1`,
            game.id, input.canonicalUserId, input.canonicalUserId, score,
        );
        if (removed) {
            logInfo(
                `VPX ingest: suppressed ${input.canonicalUserId} ${score} on "${game.name}" ` +
                `— a deleted Global Scoreboard row already records this score as removed`,
            );
            return { status: 'suppressed', reason: 'the player deleted this score', gameName: game.name };
        }

        // Idempotency: the device retries a report whose answer it never saw,
        // and a re-pull re-reads the same jsonl lines. Global has no
        // ScoreHistoryService.isDuplicate of its own, so the same predicate is
        // spelled out here — (player, game, score) already present is a no-op.
        const existing = await db.get<{ id: string; submitted_at: string | null; exclude_from_global: number }>(
            `SELECT id, submitted_at, exclude_from_global FROM global_scores
              WHERE global_game_id = ? AND player_id IN ${LOGINS_OF_SQL} AND score = ? AND deleted_at IS NULL
              LIMIT 1`,
            game.id, input.canonicalUserId, input.canonicalUserId, score,
        );
        const { GlobalScoreService } = await import('./GlobalScoreService.js');
        if (existing) {
            const isPrivate = existing.exclude_from_global === 1;
            // W107 — the player posts this game to Global by hand (W140) and the
            // same score is already kept privately: that row is what they post.
            if (input.post && isPrivate) {
                const shared = await GlobalScoreService.setShareToGlobal({
                    scoreId: existing.id, viewerId: input.canonicalUserId, share: true,
                });
                return shared.ok
                    ? { status: 'global', gameName: game.name, globalScoreId: existing.id }
                    : {
                        status: 'no_match',
                        reason: shared.code === 'ROOM_GLOBAL_OFF'
                            ? 'this score is in a room that keeps its scores off the Global Scoreboard'
                            : 'this score could not be posted to the Global Scoreboard',
                    };
            }
            const privacy = isPrivate ? { globalPrivate: true } : {};
            // v2.167.1 — a repeat inside the window is told what the first
            // send was told: it landed. `submitted_at` is the INGEST time of
            // the row, so this is literally "answered within two minutes".
            if (VpxScoreIngestService.withinRepeatWindow(existing.submitted_at)) {
                return { status: 'global', gameName: game.name, globalScoreId: existing.id, ...privacy };
            }
            return { status: 'global_duplicate', gameName: game.name, duplicateOfId: existing.id, ...privacy };
        }

        // W107 (owner 2026-12-13) — nobody pressed submit, so the player's
        // account setting speaks: with sharing off the row is written privately
        // and they can post it later. Posting a Nowhere game to Global by hand
        // (W140) is the player's own choice for this score and wins.
        const { PreferencesService } = await import('./PreferencesService.js');
        const excludeFromGlobal = await PreferencesService.resolveExcludeFromGlobal(
            input.canonicalUserId, input.post ? false : undefined,
        );
        let globalScoreId: string | null = null;
        try {
            const written = await GlobalScoreService.submit({
                globalGameId: game.id,
                playerId: input.canonicalUserId,
                iscoredUsername: username,
                score,
                originType: 'global',
                excludeFromGlobal,
                ...VpxScoreIngestService.provenanceFor(input.deviceType, input.playDevice),
                // v2.156.0 — these rows used to be written with a NULL source,
                // which left them indistinguishable from a typed global entry
                // and gave a delete nothing to tombstone on (ADR 0024).
                source: 'vpx',
            });
            globalScoreId = written?.id ?? null;
        } catch (err) {
            // `submit` throws BANNED for a banned identity (it ban-checks every
            // non-room origin). A banned player's cabinet must fail quietly:
            // the device is told the request was handled, and nothing lands.
            const message = err instanceof Error ? err.message : String(err);
            if (message === 'BANNED') {
                return { status: 'no_match', reason: 'account is not eligible' };
            }
            throw err;
        }

        logInfo(
            `VPX ingest -> Global Scoreboard${excludeFromGlobal ? ' (private)' : ''}: ${username} ${score} on "${game.name}" ` +
            `(undesignated cabinet, reason=${input.reason ?? 'unknown'}` +
            `${folder ? `, by Wizard folder ${input.slug}` : ''})`,
        );
        return { status: 'global', gameName: game.name, globalScoreId, ...(excludeFromGlobal ? { globalPrivate: true } : {}) };
    }

    /**
     * The LIMITED-ATTEMPTS games a play from this device would count on right
     * now (2026-10-25, for the cabinet's "Sending to" line). Built from the
     * same filters `match` applies — candidates, routing, entry, the window
     * at `nowTs`, the device-exclusion rule — minus the table-name match, so
     * the line can never name a game a score would not land on. W105: those
     * filters are `openCandidates`, shared with `openGamesForDevice`.
     */
    static async openLimitedGames(input: OpenGamesInput): Promise<Array<{ gameId: string; gameName: string; tournamentId: string; limit: number; requireStart: boolean; practiceGames: number | null }>> {
        return (await VpxScoreIngestService.openCandidates(input))
            .filter(row => VpxScoreIngestService.isLimited(row))
            .map(row => ({
                gameId: row.id, gameName: row.name, tournamentId: row.tournament_id!, limit: row.max_attempts!,
                requireStart: row.require_attempt_start === 1,
                practiceGames: row.practice_games ?? null,
            }));
    }

    /**
     * W105 (v2.249.0) - EVERY open card a play from this device would count
     * on right now, limited or not: the cabinet tile's "OPEN NOW" block. The
     * same `openCandidates` as `openLimitedGames` (so the two lists cannot
     * disagree), with what the tile prints. `endsTs` is an event round's
     * scheduled end in epoch seconds, WITHOUT the end grace (a round inside
     * its grace is still listed, ending in the past); null for a rotation
     * game, which stores no end.
     *
     * v2.250.0 (W105 D2): `nextRotationTs` is a rotation game's tournament's
     * next scheduled rotation, from `nextRotationIso` (the room page's
     * "rotates <when>", `src/utils/cronUtils.ts`) on the one timezone chain
     * (cadence zone -> ROOM_TIMEZONE -> server). Null for a round, a PAUSED
     * rotation (`is_active = 0`: a pause runs no maintenance cron), a cadence
     * with no cron, or a next instant that cannot be computed.
     */
    static async openGamesForDevice(input: OpenGamesInput): Promise<OpenDeviceGame[]> {
        const rows = await VpxScoreIngestService.openCandidates(input);
        const rotates = (row: CandidateRow) => row.round_no == null && row.is_active === 1;
        const roomTz = await roomTimezonesFor(
            rows.filter(rotates).map(r => r.game_room_id).filter((id): id is string => !!id),
        );
        const from = new Date(input.nowTs * 1000);
        return rows.map(row => {
            const next = rotates(row)
                ? nextRotationIso(row.cadence, from, row.game_room_id ? roomTz.get(row.game_room_id) : null)
                : null;
            return {
                gameId: row.id,
                gameName: row.name,
                tournamentId: row.tournament_id,
                tournamentName: row.tournament_name ?? null,
                roomId: row.game_room_id,
                roomName: row.room_name ?? null,
                roundNo: row.round_no ?? null,
                endsTs: row.round_no != null ? epochOf(row.scheduled_end_at) : null,
                nextRotationTs: epochOf(next),
                limit: VpxScoreIngestService.isLimited(row) ? row.max_attempts : null,
                requireStart: row.require_attempt_start === 1,
            };
        });
    }

    /**
     * The open-card filters for a device, minus any table name: the
     * candidates the player is ALLOWED IN (`entryAllowed`), inside the
     * device's routing (`deviceRoutesTo`), open at `nowTs` (the ingest's own
     * window, end grace included) and not excluding this device. The shared
     * base of `openLimitedGames` and `openGamesForDevice` (W105).
     */
    private static async openCandidates(input: OpenGamesInput): Promise<CandidateRow[]> {
        const provenance = VpxScoreIngestService.provenanceFor(input.deviceType ?? 'atgames', input.playDevice);
        return (await VpxScoreIngestService.loadCandidates(input.canonicalUserId))
            .filter(row => VpxScoreIngestService.allowedIn(row))
            .filter(row => VpxScoreIngestService.inScope(row, input.target))
            .filter(row => VpxScoreIngestService.inWindow(row, input.nowTs))
            .filter(row => !VpxScoreIngestService.engineExcluded(row, provenance.device));
    }

    /** The candidate's tournament limits attempts (ADR 0029). */
    private static isLimited(row: CandidateRow): boolean {
        return row.max_attempts != null && row.max_attempts >= 1 && row.tournament_id != null;
    }

    /**
     * W56 — the LIMITED-ATTEMPTS games of ONE room that are open right now
     * (the open-card rule: ACTIVE, tournament not finished) and that this
     * player is allowed in, for the room's top-level "Start attempts"
     * controls. Same candidate set and entry rule as `openLimitedGames`
     * (`enteredLimitedCandidates`); what it leaves out is device-shaped —
     * routing, the play's end time, the device-exclusion rule — because a web
     * press has no device (`AttemptService.startForPlayer` applies none of
     * those either).
     */
    static async roomLimitedGames(input: { canonicalUserId: string; roomId: string }): Promise<Array<{
        gameId: string; gameName: string; tournamentId: string; tournamentName: string | null;
        roundNo: number | null; limit: number; requireStart: boolean;
        /** W126 — the tournament's practice allowance (null = not offered, 0 = unlimited). */
        practiceGames: number | null;
    }>> {
        return (await VpxScoreIngestService.enteredLimitedCandidates(input.canonicalUserId))
            .filter(row => row.game_room_id === input.roomId && row.status === 'ACTIVE')
            .map(row => ({
                gameId: row.id, gameName: row.name, tournamentId: row.tournament_id!,
                tournamentName: row.tournament_name ?? null, roundNo: row.round_no ?? null,
                limit: row.max_attempts!, requireStart: row.require_attempt_start === 1,
                practiceGames: row.practice_games ?? null,
            }));
    }

    /**
     * The candidates in a tournament with an attempt limit that the player is
     * ALLOWED IN (`entryAllowed`) — a room page's view (`roomLimitedGames`).
     * A device's view (`openLimitedGames`) applies the same two tests
     * (`isLimited`, `allowedIn`) inside `openCandidates`, so the two can never
     * disagree about which limited tables a player is in.
     */
    private static async enteredLimitedCandidates(canonicalUserId: string): Promise<CandidateRow[]> {
        return (await VpxScoreIngestService.loadCandidates(canonicalUserId))
            .filter(row => VpxScoreIngestService.isLimited(row))
            .filter(row => VpxScoreIngestService.allowedIn(row));
    }

    /**
     * Everything this player could plausibly be scoring on right now: event
     * rounds of events they are in, and ACTIVE rotation games in their rooms.
     *
     * Pinned (tournament-less) boards are deliberately NOT candidates — they
     * have no window and no tournament, so an auto-ingest into one would be a
     * permanent, unbounded write triggered by ordinary play at home.
     */
    private static async loadCandidates(canonicalUserId: string): Promise<CandidateRow[]> {
        const db = await getDatabase();
        return db.all<CandidateRow[]>(
            `SELECT g.id, g.name, g.status, g.round_no, g.scheduled_start_at, g.scheduled_end_at,
                    g.start_date, g.tournament_id, g.game_room_id, g.global_game_id,
                    g.required_vps_table_id, g.required_rom, g.required_fingerprint,
                    t.format, t.end_grace_sec, t.platform_rules, t.integrity_mode, t.sanctioned_rules,
                    t.refuse_midnight,
                    t.max_attempts, t.checkin_required, t.require_attempt_start, t.entry_mode,
                    t.practice_games,
                    t.name AS tournament_name, gr.name AS room_name,
                    t.cadence, t.is_active,
                    EXISTS (
                        SELECT 1 FROM tournament_participants tp
                         WHERE tp.tournament_id = g.tournament_id AND tp.user_id = ?
                    ) AS is_participant,
                    (g.game_room_id IS NOT NULL AND EXISTS (
                        SELECT 1 FROM room_members rm2
                         WHERE rm2.room_id = g.game_room_id AND rm2.user_id = ?
                    )) AS is_member,
                    EXISTS (
                        SELECT 1 FROM tournament_roster tr
                         WHERE tr.tournament_id = g.tournament_id AND tr.user_id = ?
                    ) AS on_roster
               FROM games g
               JOIN tournaments t ON t.id = g.tournament_id
               LEFT JOIN game_rooms gr ON gr.id = g.game_room_id
              -- W33 open-card rule: a FINISHED event is out; a PAUSED rotation
              -- (is_active = 0) is not — pause only stops the rotation.
              WHERE NOT ${tournamentFinishedSql('t')}
                AND (
                        (t.format = 'event' AND g.round_no IS NOT NULL)
                     OR (g.status = 'ACTIVE' AND (t.format IS NULL OR t.format = 'rotation'))
                    )
                AND (
                        (g.game_room_id IS NOT NULL AND EXISTS (
                            SELECT 1 FROM room_members rm
                             WHERE rm.room_id = g.game_room_id AND rm.user_id = ?
                        ))
                     OR EXISTS (
                            SELECT 1 FROM tournament_participants tp
                             WHERE tp.tournament_id = g.tournament_id AND tp.user_id = ?
                        )
                     -- W39: a roster spot is a direct entry, like a participant row.
                     OR EXISTS (
                            SELECT 1 FROM tournament_roster tr2
                             WHERE tr2.tournament_id = g.tournament_id AND tr2.user_id = ?
                        )
                    )`,
            canonicalUserId, canonicalUserId, canonicalUserId, canonicalUserId, canonicalUserId, canonicalUserId,
        );
    }

    /**
     * Does this candidate lie inside what the device is pointed at?
     *
     * The routing model lives in ONE place, `utils/witnessRouting.ts`
     * (`deviceRoutesTo`), shared with the event check-in lobby. In short: a
     * pinned tournament → that tournament; a room → that room's games;
     * "Global Scoreboard only" → no tournament at all (W26, ADR 0032 — the
     * pre-v2.174.0 fallback to events the player had joined is gone), except a
     * Throwdown the player has joined, which no device can be pointed at.
     * A designated TOURNAMENT is still what makes two tournaments running the
     * same table in one room resolvable at all.
     *
     * Everything that falls outside goes to the Global Scoreboard.
     */
    private static inScope(row: CandidateRow, target: {
        roomId: string | null; tournamentId: string | null; globalOnly?: boolean; nowhere?: boolean;
    }): boolean {
        return deviceRoutesTo(target, {
            roomId: row.game_room_id,
            tournamentId: row.tournament_id,
            isRound: row.round_no != null,
            // W39 — a roster spot routes like a participant row: entered directly.
            isParticipant: row.is_participant === 1 || row.on_roster === 1,
            isMember: row.is_member === 1,
        });
    }

    /**
     * v2.175.0 (W37, closes W36): is the player ALLOWED IN this candidate's
     * tournament? The same `entryAllowed` the typed-score gate uses — before
     * this a device score skipped "check-in required" entirely.
     */
    private static allowedIn(row: CandidateRow): boolean {
        return entryAllowed({
            format: row.format === 'event' ? 'event' : 'rotation',
            roomless: row.game_room_id == null,
            checkinRequired: row.checkin_required === 1,
            isMember: row.is_member === 1,
            isParticipant: row.is_participant === 1,
            entryMode: normalizeEntryMode(row.entry_mode),
            onRoster: row.on_roster === 1,
        });
    }

    /** Did this game END inside the target's window? */
    private static inWindow(row: CandidateRow, endedTs: number): boolean {
        if (row.round_no != null) {
            const start = epochOf(row.scheduled_start_at);
            const end = epochOf(row.scheduled_end_at);
            if (start == null || end == null) return false;
            return endedTs >= start && endedTs <= end + eventEndGraceSec(row);
        }
        // A rotation game is open-ended; the only bound that means anything is
        // that the score cannot predate the game going up on the board.
        const activated = epochOf(row.start_date);
        return activated == null || endedTs >= activated;
    }

    /**
     * Tournament rules are two-axis (ADR 0016 P2 / ADR 0009). Only the EXCLUDED
     * axis applies to a submission — `required` decides which games are
     * eligible for the tournament, never which platforms may score on them —
     * so a VPX score is refused exactly when the tournament excludes VPX.
     */
    private static engineExcluded(row: CandidateRow, device: WitnessProvenance['device']): boolean {
        const rules = parseTournamentRules(row.platform_rules, row.tournament_id ?? undefined);
        const excludedEngines = rules.engines?.excluded ?? [];
        const excludedDevices = rules.devices?.excluded ?? [];
        return excludedEngines.includes('vpx') || excludedDevices.includes(device);
    }

    /**
     * The (platform, engine, device) a witness score carries, decided by the
     * KIND of machine that posted it and nothing else (v2.163.0, ADR 0016: never
     * inferred). The engine is always VPX. The cabinet Witness is the AtGames
     * device on the legacy `vpxs` platform; the Castcade companion runs on a
     * Windows PC, so its scores are `pc` on the legacy `vpx` platform — a VR
     * headset on that PC is a display, not a different machine, and the
     * companion cannot tell the two apart, so `pc` is the honest value.
     * Used by the room write, the Global fan-out, the Global-fallback write
     * AND the tournament exclusion check, so a tournament that excludes
     * AtGames does not refuse a desktop score and one that excludes PC does.
     */
    static provenanceFor(deviceType: WitnessDeviceType | undefined, playDevice?: PlayDevice | null): WitnessProvenance {
        // v2.166.0: a desktop may say the game was played in a headset. The
        // device axis is what the badge and the tournament device rules read,
        // so `vr_headset` lands there; the legacy platform stays `vpx`.
        return deviceType === 'desktop'
            ? { platform: 'vpx', engine: 'vpx', device: playDevice === 'vr_headset' ? 'vr_headset' : 'pc' }
            : { platform: 'vpxs', engine: 'vpx', device: 'atgames' };
    }

    /**
     * The name this score should carry on the board: the player's claimed name
     * in that room first (first-claim-wins is what every other score of theirs
     * in this room already uses), then the label their id has everywhere else.
     */
    private static async resolvePlayerName(
        canonicalUserId: string, gameRoomId: string | null,
    ): Promise<string> {
        const db = await getDatabase();
        if (gameRoomId) {
            const member = await db.get<{ display_name: string | null }>(
                `SELECT display_name FROM room_members WHERE room_id = ? AND user_id = ?`,
                gameRoomId, canonicalUserId,
            ).catch(() => undefined);
            if (member?.display_name) return member.display_name;
        }
        const label = (await resolveUserLabels([canonicalUserId]))[canonicalUserId];
        if (label) return label;
        // Never invent a friendly-looking name: the id is at least true, and a
        // linked account renders through the profile resolver anyway.
        logWarn(`VPX ingest: no display name for ${canonicalUserId} — falling back to the id`);
        return canonicalUserId;
    }
}
